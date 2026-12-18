//! Deterministic, serializable 4-player and 3-player (Sanma) Riichi Mahjong game & match state machine.
//!
//! Responsibilities & invariants:
//! - Conserves all physical tiles strictly (`136` in 4P, `108` in 3P Sanma) across `Wall136`,
//!   all active seats' closed hands, called melds, extracted Kita North tiles, and uncalled discard
//!   rivers at every step.
//! - Conserves total table points strictly (`sum(seat.score) + riichi_sticks * 1000 == N * starting_score`)
//!   across Tsumo (including 3P exact Tsumo-loss), single/double Ron, Pao, noten bappu (3,000 in 4P;
//!   configurable 2,000 default in 3P), Nagashi Mangan, and Riichi declarations.
//! - Enforces exact Mahjong Soul / Tenhou 4P & 3P rules: `Ron > Pon/Daiminkan > Chii` call priority
//!   (with Chii disabled in 3P), Kita North extraction (with configurable Chankan Ron), double Ron
//!   vs. head-bump (`atamahane`), temporary & permanent Riichi furiten, `kuikae` swap-calling
//!   restrictions, Kan dora timing (Ankan immediate, Daiminkan/Kakan after discard), Chankan
//!   (robbing Kakan/Kita, plus Kokushi robbing Ankan), Pao for Daisangen & Daisuushii, standard
//!   abortive draws, Nagashi Mangan, dealer `renchan`, `tobi`, `Shaa-nyuu`, and All-Last
//!   `agari-yame` / `tenpai-yame`.

use crate::ev::{enumerate_legal_calls, is_tenpai_furiten_with_melds, EvModel, EvOptions};
use crate::meld::{CallFrom, CalledMeld};
use crate::rules::{Rules, Wind};
use crate::safety::{OpponentPublicState, RiverDiscard, TableSafetyContext};
use crate::scoring::{
    count_dora_for_with_melds, is_valid_riichi_ankan, score_hand_counts_with_melds, ScoreResult,
    WinContext, Yaku,
};
use crate::shanten::shanten_with_melds;
use crate::tile::{
    indicator_to_dora_for, is_dragon, is_honor, is_terminal_or_honor, is_wind, kind_akadora_bit,
    tile_rank, HandCounts, Tile, NUM_TILES, TILE_5M, TILE_5P, TILE_5S, TILE_EAST, TILE_NORTH,
    TILE_SOUTH, TILE_WEST,
};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};

/// Total tiles in a standard 4-player Riichi Mahjong wall.
pub const WALL_SIZE_4P: usize = 136;
/// Total tiles in a 3-player Sanma wall (`2m..=8m` removed: `136 - 28 = 108`).
pub const WALL_SIZE_3P: usize = 108;
/// Dead wall always reserves 14 tiles (4 Rinshan + 5 Dora indicators + 5 Uradora indicators).
pub const DEAD_WALL_SIZE: usize = 14;
/// Standard 4-player starting score per seat (100,000 total across 4 seats).
pub const STARTING_SCORE_4P: i32 = 25_000;
/// Target return score for ending a 4P match without sudden death (`Shaa-nyuu`).
pub const TARGET_RETURN_SCORE_4P: i32 = 30_000;
/// Standard 3-player Sanma starting score per seat (105,000 total across 3 seats).
pub const STARTING_SCORE_3P: i32 = 35_000;
/// Target return score for ending a 3P Sanma match without sudden death (`Shaa-nyuu`).
pub const TARGET_RETURN_SCORE_3P: i32 = 40_000;

/// Full deterministic wall supporting both 4P (`136` tiles: `52` dealt + `70` live + `14` dead)
/// and 3P Sanma (`108` tiles: `39` dealt + `55` live + `14` dead).
///
/// Layout (`N = tiles.len()`, `base_dead = N - 14`):
/// - `tiles[0..dealt]`: initial 13-tile hands (`52` in 4P, `39` in 3P).
/// - `tiles[dealt..base_dead - dead_wall_draws]`: live wall draws (`live_cursor` advances forward).
/// - `tiles[base_dead..base_dead + 4]`: first 4 Rinshan/Kita replacement draws (`0..4`).
/// - `tiles[base_dead - 4..base_dead]`: 3P overflow replacement draws (`4..8`, drawn only after
///   those tail tiles have already shifted into the dead wall).
/// - `tiles[N - 10..N - 5]`: up to 5 Dora indicators (`dora_count` in `1..=5`).
/// - `tiles[N - 5..N]`: up to 5 Uradora indicators (`dora_count` in `1..=5`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wall136 {
    pub tiles: Vec<Tile>,
    pub live_cursor: usize,
    pub dead_wall_draws: u8,
    pub dora_count: u8,
    pub seed: u64,
}

impl Wall136 {
    /// Builds and deterministically shuffles a 136-tile 4P wall from `seed`.
    pub fn from_seed(seed: u64, akadora: bool) -> Self {
        Self::from_seed_with_mode(seed, akadora, false)
    }

    /// Builds and deterministically shuffles a 4P (`136`-tile) or 3P Sanma (`108`-tile) wall
    /// matching `rules`.
    pub fn from_seed_for(seed: u64, rules: &Rules) -> Self {
        Self::from_seed_with_mode(seed, rules.akadora, rules.sanma)
    }

    /// Builds and deterministically shuffles either a 4P (`136`) or 3P Sanma (`108`) wall.
    pub fn from_seed_with_mode(seed: u64, akadora: bool, sanma: bool) -> Self {
        let cap = if sanma { WALL_SIZE_3P } else { WALL_SIZE_4P };
        let mut tiles = Vec::with_capacity(cap);
        for k in 0..NUM_TILES {
            if sanma && (1..=7).contains(&k) {
                continue;
            }
            let is_red_kind = akadora && matches!(k, TILE_5M | TILE_5P | TILE_5S);
            for copy in 0..4u8 {
                let is_red = is_red_kind && copy == 0;
                tiles.push(Tile::new(k as u8, is_red));
            }
        }
        let mut rng = SmallRng::seed_from_u64(seed);
        tiles.shuffle(&mut rng);
        Self {
            tiles,
            live_cursor: if sanma { 39 } else { 52 },
            dead_wall_draws: 0,
            dora_count: 1,
            seed,
        }
    }

    /// Constructs a wall from an explicit 136-tile (4P) or 108-tile (3P Sanma) sequence
    /// (used for exact log replay / branching).
    pub fn from_tiles(tiles: Vec<Tile>, seed: u64) -> Result<Self, String> {
        let sanma = tiles.len() == WALL_SIZE_3P;
        Self::from_tiles_for(tiles, seed, sanma)
    }

    /// Constructs a wall from an explicit 136-tile (4P) or 108-tile (3P) sequence, validating
    /// tile multiplicity strictly for the requested mode.
    pub fn from_tiles_for(tiles: Vec<Tile>, seed: u64, sanma: bool) -> Result<Self, String> {
        let expected_len = if sanma { WALL_SIZE_3P } else { WALL_SIZE_4P };
        if tiles.len() != expected_len {
            return Err(format!(
                "Wall136 ({}) requires exactly {} tiles, got {}",
                if sanma { "3P" } else { "4P" },
                expected_len,
                tiles.len()
            ));
        }
        let mut counts = [0u8; NUM_TILES];
        for t in &tiles {
            if (t.kind as usize) >= NUM_TILES {
                return Err(format!("Invalid tile kind {} in wall", t.kind));
            }
            counts[t.kind as usize] = counts[t.kind as usize].saturating_add(1);
        }
        for (k, &c) in counts.iter().enumerate() {
            let expected_c = if sanma && (1..=7).contains(&k) { 0 } else { 4 };
            if c != expected_c {
                return Err(format!(
                    "Wall136 tile kind {} expected {} copies, got {}",
                    k, expected_c, c
                ));
            }
        }
        Ok(Self {
            tiles,
            live_cursor: if sanma { 39 } else { 52 },
            dead_wall_draws: 0,
            dora_count: 1,
            seed,
        })
    }

    /// Returns `true` when this wall is a 108-tile 3-player Sanma wall.
    #[inline]
    pub fn is_sanma(&self) -> bool {
        self.tiles.len() == WALL_SIZE_3P
    }

    /// Index of the exclusive end of the live wall (shifts left by 1 for each replacement draw).
    #[inline]
    pub fn live_end(&self) -> usize {
        self.tiles
            .len()
            .saturating_sub(DEAD_WALL_SIZE)
            .saturating_sub(self.dead_wall_draws as usize)
    }

    /// Number of remaining live-wall draws before exhaustive draw.
    #[inline]
    pub fn live_tiles_remaining(&self) -> usize {
        self.live_end().saturating_sub(self.live_cursor)
    }

    /// Draws the next tile from the live wall, or `None` if exhausted.
    pub fn draw_live(&mut self) -> Option<Tile> {
        if self.live_cursor >= self.live_end() {
            return None;
        }
        let t = self.tiles.get(self.live_cursor).copied()?;
        self.live_cursor += 1;
        Some(t)
    }

    /// Draws the next Rinshan/Kita replacement tile from the dead wall (up to 4 in 4P, up to 8
    /// in 3P Sanma for combined Kita + Kan replacement draws), replenishing the 14-tile dead wall
    /// from the tail of the live wall.
    pub fn draw_rinshan(&mut self) -> Option<Tile> {
        let max_draws: u8 = if self.is_sanma() { 8 } else { 4 };
        if self.dead_wall_draws >= max_draws || self.live_tiles_remaining() == 0 {
            return None;
        }
        let base_dead = self.tiles.len().saturating_sub(DEAD_WALL_SIZE);
        let idx = if self.dead_wall_draws < 4 {
            base_dead + (self.dead_wall_draws as usize)
        } else {
            // Draws 4..8 read tail tiles that shifted into the dead wall during draws 0..4,
            // guaranteed disjoint from `draw_live` (`live_cursor < base_dead - dead_wall_draws`).
            base_dead.checked_sub((self.dead_wall_draws as usize) - 3)?
        };
        let t = self.tiles.get(idx).copied()?;
        self.dead_wall_draws += 1;
        Some(t)
    }

    /// Reveals one additional Kandora indicator (capped at 5).
    #[inline]
    pub fn flip_kandora(&mut self) {
        if self.dora_count < 5 {
            self.dora_count += 1;
        }
    }

    /// Currently revealed Dora indicator tile kinds (`1..=5`).
    pub fn dora_indicators(&self) -> Vec<u8> {
        let start = self.tiles.len().saturating_sub(10);
        let n = (self.dora_count as usize).min(5);
        self.tiles
            .get(start..start + n)
            .unwrap_or(&[])
            .iter()
            .map(|t| t.kind)
            .collect()
    }

    /// Currently revealed Dora indicator `Tile`s (preserving red-five visibility).
    pub fn dora_indicator_tiles(&self) -> &[Tile] {
        let start = self.tiles.len().saturating_sub(10);
        let n = (self.dora_count as usize).min(5);
        self.tiles.get(start..start + n).unwrap_or(&[])
    }

    /// Uradora indicator tile kinds matching `dora_count` (`1..=5`).
    pub fn uradora_indicators(&self) -> Vec<u8> {
        let start = self.tiles.len().saturating_sub(5);
        let n = (self.dora_count as usize).min(5);
        self.tiles
            .get(start..start + n)
            .unwrap_or(&[])
            .iter()
            .map(|t| t.kind)
            .collect()
    }
}

/// A discard recorded in a seat's river.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RiverTile {
    pub tile: Tile,
    pub is_tedashi: bool,
    pub is_riichi: bool,
    pub was_called: bool,
}

/// Complete state of a single seat (`0..4`) during a round.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeatState {
    pub seat: u8,
    pub hand: HandCounts,
    pub last_draw: Option<Tile>,
    pub melds: Vec<CalledMeld>,
    /// Extracted 3P Sanma Kita (North) dora tiles (does NOT open the hand).
    #[serde(default)]
    pub kita_tiles: Vec<Tile>,
    pub river: Vec<RiverTile>,
    pub riichi_turn: Option<u8>,
    pub is_double_riichi: bool,
    pub ippatsu_active: bool,
    pub temporary_furiten: bool,
    pub riichi_furiten: bool,
    pub kuikae_forbidden_mask: u64,
    pub post_riichi_passed_mask: u64,
    /// Seat index that fed the 3rd dragon open meld (Pao for Daisangen).
    pub pao_daisangen: Option<u8>,
    /// Seat index that fed the 4th wind open meld (Pao for Daisuushii).
    pub pao_daisuushii: Option<u8>,
    /// True while all discards from this seat are terminals/honors and none have been called.
    pub nagashi_eligible: bool,
    pub score: i32,
}

impl SeatState {
    fn new(seat: u8, score: i32) -> Self {
        Self {
            seat,
            hand: HandCounts::empty(),
            last_draw: None,
            melds: Vec::new(),
            kita_tiles: Vec::new(),
            river: Vec::new(),
            riichi_turn: None,
            is_double_riichi: false,
            ippatsu_active: false,
            temporary_furiten: false,
            riichi_furiten: false,
            kuikae_forbidden_mask: 0,
            post_riichi_passed_mask: 0,
            pao_daisangen: None,
            pao_daisuushii: None,
            nagashi_eligible: true,
            score,
        }
    }

    #[inline]
    pub fn is_open(&self) -> bool {
        self.melds.iter().any(|m| m.is_open())
    }

    /// Number of extracted 3P Sanma Kita (North) tiles (`0..=4`).
    #[inline]
    pub fn kita_dora(&self) -> u8 {
        self.kita_tiles.len().min(4) as u8
    }

    #[inline]
    pub fn is_riichi(&self) -> bool {
        self.riichi_turn.is_some()
    }

    /// 34-bit mask of all tile kinds discarded by this seat (river furiten check).
    #[inline]
    pub fn discarded_mask(&self) -> u64 {
        let mut mask = 0u64;
        for rt in &self.river {
            if (rt.tile.kind as usize) < NUM_TILES {
                mask |= 1u64 << rt.tile.kind;
            }
        }
        mask
    }

    /// Converts this seat's public information into [`OpponentPublicState`] for `safety.rs`.
    pub fn to_public_state(&self, is_dealer: bool) -> OpponentPublicState {
        OpponentPublicState {
            seat: self.seat,
            is_dealer,
            is_riichi: self.is_riichi(),
            riichi_turn: self.riichi_turn,
            river: self
                .river
                .iter()
                .map(|rt| RiverDiscard {
                    kind: rt.tile.kind,
                    is_red: rt.tile.is_red,
                    is_tedashi: rt.is_tedashi,
                    is_riichi_decl: rt.is_riichi,
                })
                .collect(),
            post_riichi_passed_mask: self.post_riichi_passed_mask,
            melds: self.melds.clone(),
        }
    }
}

/// Abortive draw types under standard 4-player Mahjong Soul / Tenhou rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortiveDrawKind {
    /// 9+ distinct terminals/honors on uninterrupted Turn 1 (`九種九牌`).
    KyuushuKyuuhai,
    /// Same wind discarded by all 4 players on uninterrupted Turn 1 (`四風連打`).
    SuufonRenda,
    /// 4 Kans declared by 2+ distinct players (`四槓散了`).
    Suukaikan,
    /// All 4 players successfully declare Riichi (`四家立直`).
    SuuchaRiichi,
    /// 3 players declare Ron on the same discard (`三家和了`).
    Sanchahou,
}

/// One winning player's record inside a `RoundOutcome::Ron` (supports Single and Double Ron).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RonWinner {
    pub seat: u8,
    pub score: ScoreResult,
    pub pao_seat: Option<u8>,
}

/// Terminal outcome of a single kyoku (hand).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RoundOutcome {
    Tsumo {
        winner: u8,
        score: ScoreResult,
        point_deltas: [i32; 4],
        pao_seat: Option<u8>,
    },
    Ron {
        loser: u8,
        winners: Vec<RonWinner>,
        point_deltas: [i32; 4],
    },
    ExhaustiveDraw {
        tenpai_seats: [bool; 4],
        nagashi_seats: [bool; 4],
        point_deltas: [i32; 4],
    },
    AbortiveDraw {
        kind: AbortiveDrawKind,
    },
}

/// Current phase of [`RoundState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum RoundPhase {
    /// Active seat must choose a [`TurnAction`].
    AwaitingTurnAction {
        seat: u8,
        after_rinshan: bool,
        after_call: bool,
    },
    /// Non-discarding seats respond to `tile` from `discarder` with a [`CallAction`].
    AwaitingCalls {
        discarder: u8,
        tile: Tile,
        pending_riichi: bool,
        is_chankan: bool,
        chankan_is_ankan: bool,
        #[serde(default)]
        chankan_is_kita: bool,
    },
    /// Round has ended with `RoundOutcome`.
    RoundOver { outcome: RoundOutcome },
}

/// Legal action taken by the active seat during `AwaitingTurnAction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TurnAction {
    Discard {
        tile: Tile,
        declare_riichi: bool,
    },
    Tsumo,
    Ankan {
        kind: u8,
    },
    Kakan {
        kind: u8,
    },
    /// Extract North (4z) as Kita dora in 3-player Sanma and draw a replacement tile.
    Kita,
    KyuushuKyuuhai,
}

/// Legal reaction taken by a non-active seat during `AwaitingCalls`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum CallAction {
    Pass,
    Ron,
    Chi { meld: CalledMeld },
    Pon { meld: CalledMeld },
    Daiminkan { meld: CalledMeld },
}

/// Specification of a single seat when constructing a custom 4P/3P table position
/// (used by the Table Position Editor and `#t4=...` shared position/quiz links).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomSeatSpec {
    /// Optional explicit closed hand tiles. When `None`, the engine deterministically deals
    /// legal closed tiles from the remaining unseen wall.
    #[serde(default)]
    pub hand: Option<Vec<Tile>>,
    #[serde(default)]
    pub melds: Vec<CalledMeld>,
    #[serde(default)]
    pub river: Vec<RiverTile>,
    /// Number of extracted 3P Sanma Kita (North) tiles (`0..=4`).
    #[serde(default)]
    pub kita_count: u8,
    pub score: i32,
}

/// Complete specification for constructing a strictly tile-conserving `RoundState` from
/// a manually edited or URL-shared 4P/3P table position.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomTableSpec {
    pub rules: Rules,
    pub round_wind: Wind,
    pub kyoku: u8,
    #[serde(default)]
    pub honba: u8,
    #[serde(default)]
    pub riichi_sticks: u8,
    /// Active seat (`0..player_count`), typically the human player's seat.
    #[serde(default)]
    pub active_seat: u8,
    /// Revealed Dora indicator tiles (`1..=5`).
    pub dora_indicators: Vec<Tile>,
    /// Per-seat table data (`seats[0..player_count]` are active; seat 3 ignored in 3P).
    pub seats: Vec<CustomSeatSpec>,
    /// When `Some(discarder)`, constructs an `AwaitingCalls` window on the latest discard
    /// in `discarder`'s river (requiring `13 - 3*melds` tiles in every seat's hand).
    #[serde(default)]
    pub call_window_discarder: Option<u8>,
}

/// Extracts exact physical `Tile`s (preserving red-five flags) belonging to a `CalledMeld`.
fn called_meld_physical_tiles(meld: &CalledMeld) -> Vec<Tile> {
    match *meld {
        CalledMeld::Chi {
            start, red_mask, ..
        } => (0..3u8)
            .map(|i| Tile::new(start + i, (red_mask & (1u8 << i)) != 0))
            .collect(),
        CalledMeld::Pon {
            tile, red_count, ..
        } => (0..3u8).map(|i| Tile::new(tile, i < red_count)).collect(),
        CalledMeld::Daiminkan {
            tile, red_count, ..
        }
        | CalledMeld::Ankan { tile, red_count }
        | CalledMeld::Kakan {
            tile, red_count, ..
        } => (0..4u8).map(|i| Tile::new(tile, i < red_count)).collect(),
    }
}

/// Removes one matching physical `Tile` from `pool` (preferring exact red match, and rejecting
/// over-used kinds or duplicate red fives).
fn take_tile_from_pool(pool: &mut Vec<Tile>, target: Tile, akadora: bool) -> Result<Tile, String> {
    if (target.kind as usize) >= NUM_TILES {
        return Err(format!("Tile kind {} out of range", target.kind));
    }
    let want_red = target.is_red && akadora;
    if let Some(pos) = pool
        .iter()
        .position(|t| t.kind == target.kind && t.is_red == want_red)
    {
        return Ok(pool.swap_remove(pos));
    }
    if target.is_red && !akadora {
        if let Some(pos) = pool.iter().position(|t| t.kind == target.kind) {
            return Ok(pool.swap_remove(pos));
        }
    }
    if want_red {
        Err(format!(
            "Duplicate or unavailable red-5 tile (kind {})",
            target.kind
        ))
    } else {
        Err(format!(
            "Tile kind {} exceeds available 4 copies (or is disallowed in 3P Sanma)",
            target.kind
        ))
    }
}

/// Result of fast Houou-calibrated preceding-round score simulation for `Random` / `Fixed` starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SimulatedTableSituation {
    pub scores: [i32; 4],
    pub honba: u8,
    pub riichi_sticks: u8,
    pub rounds_simulated: u8,
}

/// Optional starting-round and score configuration for [`MatchState::new_with_config`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchStartConfig {
    pub round_wind: Wind,
    pub kyoku: u8,
    #[serde(default)]
    pub honba: u8,
    #[serde(default)]
    pub riichi_sticks: u8,
    #[serde(default)]
    pub scores: Option<[i32; 4]>,
    #[serde(default)]
    pub simulate_scores: bool,
}

/// Picks an index from a non-empty slice of positive integer weights using `rng`.
fn pick_weighted(rng: &mut SmallRng, weights: &[u32]) -> usize {
    let total: u32 = weights.iter().copied().sum();
    if total == 0 {
        return 0;
    }
    let mut r = rng.gen_range(0..total);
    for (i, &w) in weights.iter().enumerate() {
        if r < w {
            return i;
        }
        r -= w;
    }
    weights.len().saturating_sub(1)
}

/// Rapidly simulates plausible preceding-round score outcomes from East 1 up to
/// `(target_round_wind, target_kyoku)` using published Tenhou Houou 4P / 3P outcome shares,
/// Oya 1.25× win-rate & 1.5× payout weighting, exact 3P Tsumo-loss, `honba`, and `riichi_sticks`
/// carryover, strictly preserving `sum(scores[..n]) + riichi_sticks * 1000 == N * starting_score`.
pub fn simulate_preceding_rounds(
    target_round_wind: Wind,
    target_kyoku: u8,
    rules: Rules,
    seed: u64,
) -> SimulatedTableSituation {
    let n = rules.player_count() as usize;
    let sanma = n == 3;
    let start_pts = rules.starting_score();
    let mut default_scores = [0i32; 4];
    for sc in default_scores.iter_mut().take(n) {
        *sc = start_pts;
    }
    let wind_block = match target_round_wind {
        Wind::East => 0usize,
        Wind::South => n,
        Wind::West => 2 * n,
        Wind::North => 3 * n,
    };
    let target_idx = wind_block + (target_kyoku as usize % n);
    if target_idx == 0 {
        return SimulatedTableSituation {
            scores: default_scores,
            honba: 0,
            riichi_sticks: 0,
            rounds_simulated: 0,
        };
    }

    // Houou empirical winning hand base-point brackets:
    // 1k/1.5k (240), 2k/2.9k (480), 3.9k/5.8k (960), 5.2k/7.7k (1280),
    // Mangan 8k/12k (2000), Haneman 12k/18k (3000), Baiman 16k/24k (4000).
    const BASE_PTS: [u32; 7] = [240, 480, 960, 1280, 2000, 3000, 4000];
    const WEIGHTS_4P: [u32; 7] = [16, 22, 20, 12, 20, 7, 3];
    const WEIGHTS_3P: [u32; 7] = [6, 12, 16, 14, 28, 16, 8];
    const TENPAI_W_4P: [u32; 5] = [10, 38, 36, 14, 2];
    const TENPAI_W_3P: [u32; 4] = [14, 46, 34, 6];
    const RIICHI_COUNT_W: [u32; 3] = [45, 40, 15];

    let honba_total = if sanma { 200i32 } else { 300i32 };
    let bappu_total = if sanma {
        rules.sanma_noten_bappu
    } else {
        3_000i32
    };

    for attempt in 0..16u64 {
        let mut rng = SmallRng::seed_from_u64(
            seed.wrapping_add(attempt.wrapping_mul(0x9E37_79B9_7F4A_7C15))
                .wrapping_add(0xD1B5_4A32_D192_ED03),
        );
        let mut scores = default_scores;
        let mut cur_idx = 0usize;
        let mut dealer = 0usize;
        let mut honba = 0u8;
        let mut riichi_sticks = 0u8;
        let mut renchan_streak = 0u8;
        let mut rounds_simulated = 0u8;
        let mut busted = false;

        while cur_idx < target_idx {
            rounds_simulated = rounds_simulated.saturating_add(1);

            // 1. Optional Riichi stick deposits (~18% per seat -> 0/1/2 sticks)
            let r_cnt = pick_weighted(&mut rng, &RIICHI_COUNT_W).min(n);
            let mut seat_order: Vec<usize> = (0..n).collect();
            seat_order.shuffle(&mut rng);
            for &s in seat_order.iter().take(r_cnt) {
                if scores[s] >= 1_000 {
                    scores[s] -= 1_000;
                    riichi_sticks = riichi_sticks.saturating_add(1);
                }
            }

            // 2. Roll round outcome from published Houou 4P / 3P probabilities
            let roll = rng.gen_range(0..1000u32);
            let (ron_cutoff, win_cutoff, draw_cutoff) = if sanma {
                (410, 870, 995)
            } else {
                (504, 840, 990)
            };

            if roll < win_cutoff {
                // Oya wins ~1.25× per-seat Ko rate (Houou ~26.5% vs ~18.5%)
                let mut seat_w = [100u32; 4];
                seat_w[dealer] = 125;
                let winner = pick_weighted(&mut rng, &seat_w[..n]);
                let is_oya = winner == dealer;
                let bp_idx = pick_weighted(&mut rng, if sanma { &WEIGHTS_3P } else { &WEIGHTS_4P });
                let bp = BASE_PTS[bp_idx];

                let mut gained = (riichi_sticks as i32) * 1_000;
                riichi_sticks = 0;

                if roll < ron_cutoff {
                    // Ron: one random non-winner pays full Ron + honba
                    let mut others: Vec<usize> = (0..n).filter(|&s| s != winner).collect();
                    others.shuffle(&mut rng);
                    if let Some(&loser) = others.first() {
                        let pay = ceil_100(bp * if is_oya { 6 } else { 4 }) as i32
                            + (honba as i32) * honba_total;
                        scores[loser] -= pay;
                        gained += pay;
                    }
                } else {
                    // Tsumo: exact 4P or 3P Tsumo-loss payments + 100/honba per payer
                    for (s, sc) in scores.iter_mut().enumerate().take(n) {
                        if s == winner {
                            continue;
                        }
                        let pay = if is_oya || s == dealer {
                            ceil_100(bp * 2) as i32 + (honba as i32) * 100
                        } else {
                            ceil_100(bp) as i32 + (honba as i32) * 100
                        };
                        *sc -= pay;
                        gained += pay;
                    }
                }
                scores[winner] += gained;

                if is_oya && renchan_streak < 3 {
                    honba = honba.saturating_add(1);
                    renchan_streak += 1;
                } else {
                    honba = 0;
                    renchan_streak = 0;
                    cur_idx += 1;
                    dealer = cur_idx % n;
                }
            } else if roll < draw_cutoff {
                // Exhaustive draw: tenpai/noten bappu split, honba increments, Riichi sticks carry over
                let tp_cnt =
                    pick_weighted(&mut rng, if sanma { &TENPAI_W_3P } else { &TENPAI_W_4P });
                let mut order: Vec<usize> = (0..n).collect();
                order.shuffle(&mut rng);
                let mut is_tenpai = [false; 4];
                for &s in order.iter().take(tp_cnt) {
                    is_tenpai[s] = true;
                }
                if tp_cnt > 0 && tp_cnt < n {
                    let noten_cnt = (n - tp_cnt) as i32;
                    let tp_pay = bappu_total / (tp_cnt as i32);
                    let nt_pay = bappu_total / noten_cnt;
                    // Handle odd 3P bappu (e.g., 2,000 split) cleanly without losing conservation
                    if tp_pay * (tp_cnt as i32) == nt_pay * noten_cnt {
                        for (s, sc) in scores.iter_mut().enumerate().take(n) {
                            if is_tenpai[s] {
                                *sc += tp_pay;
                            } else {
                                *sc -= nt_pay;
                            }
                        }
                    }
                }
                honba = honba.saturating_add(1);
                if is_tenpai[dealer] && renchan_streak < 3 {
                    renchan_streak += 1;
                } else {
                    renchan_streak = 0;
                    cur_idx += 1;
                    dealer = cur_idx % n;
                }
            } else {
                // Abortive draw: honba increments, dealer repeats (capped at 3)
                honba = honba.saturating_add(1);
                if renchan_streak < 3 {
                    renchan_streak += 1;
                } else {
                    renchan_streak = 0;
                    cur_idx += 1;
                    dealer = cur_idx % n;
                }
            }

            if scores[..n].iter().any(|&sc| sc < 0) {
                busted = true;
                break;
            }
        }

        if !busted {
            return SimulatedTableSituation {
                scores,
                honba,
                riichi_sticks,
                rounds_simulated,
            };
        }
    }

    SimulatedTableSituation {
        scores: default_scores,
        honba: 0,
        riichi_sticks: 0,
        rounds_simulated: 0,
    }
}

/// Complete, deterministic state of a single 4-player Riichi hand (kyoku).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoundState {
    pub round_wind: Wind,
    /// `0..=3` (East 1..4 / South 1..4 / West 1..4).
    pub kyoku: u8,
    /// Current dealer seat (`0..=3`, matches `kyoku % 4`).
    pub dealer: u8,
    pub honba: u8,
    pub riichi_sticks: u8,
    pub rules: Rules,
    pub wall: Wall136,
    pub seats: [SeatState; 4],
    pub phase: RoundPhase,
    /// True once any seat makes a call (Chi, Pon, Daiminkan, Ankan, Kakan) — disables Double Riichi,
    /// Tenhou/Chiihou, Kyuushu Kyuuhai, and Suufon Renda.
    pub any_call_made: bool,
    /// Number of Kans declared by each seat (used for exact `Suukaikan` detection).
    pub kans_by_seat: [u8; 4],
    /// Pending Kandora flips for Daiminkan / Kakan (flipped immediately after next non-Ron discard).
    pub pending_kandora: u8,
}

#[inline]
const fn seat_wind_for(seat: u8, dealer: u8, player_count: u8) -> Wind {
    let n = if player_count == 3 { 3 } else { 4 };
    match (seat + n - (dealer % n)) % n {
        0 => Wind::East,
        1 => Wind::South,
        2 => Wind::West,
        _ => Wind::North,
    }
}

#[inline]
const fn wind_to_tile_kind(w: Wind) -> usize {
    match w {
        Wind::East => TILE_EAST,
        Wind::South => TILE_SOUTH,
        Wind::West => TILE_WEST,
        Wind::North => TILE_NORTH,
    }
}

#[inline]
const fn ceil_100(pts: u32) -> u32 {
    pts.div_ceil(100) * 100
}

/// Computes exact `(base_points)` from `(han, fu, yakuman_mult, rules)` matching `scoring.rs`.
fn base_points_from_score(sc: &ScoreResult, rules: &Rules) -> u32 {
    if sc.yakuman_mult > 0 {
        return 8000u32 * (sc.yakuman_mult as u32);
    }
    if sc.han >= 13 {
        return if rules.kazoe_yakuman { 8000 } else { 6000 };
    }
    if sc.han >= 11 {
        return 6000;
    }
    if sc.han >= 8 {
        return 4000;
    }
    if sc.han >= 6 {
        return 3000;
    }
    if sc.han == 5 {
        return 2000;
    }
    if rules.kiriage_mangan && ((sc.han == 4 && sc.fu == 30) || (sc.han == 3 && sc.fu == 60)) {
        return 2000;
    }
    let base = (sc.fu as u32) << (sc.han as u32 + 2);
    base.min(2000)
}

/// Returns the active Pao seat if `score` won with Daisangen or Daisuushii and a Pao feeder exists.
fn active_pao_seat(seat_state: &SeatState, score: &ScoreResult) -> Option<u8> {
    if score.yaku.iter().any(|y| y.yaku == Yaku::Daisangen) {
        if let Some(ps) = seat_state.pao_daisangen {
            return Some(ps);
        }
    }
    if score.yaku.iter().any(|y| y.yaku == Yaku::Daisuushii) {
        if let Some(ps) = seat_state.pao_daisuushii {
            return Some(ps);
        }
    }
    None
}

impl RoundState {
    /// Starts a new 4-player or 3-player (Sanma) round using `wall`, dealing 13 tiles to each
    /// active seat (`0..player_count`) plus the dealer's 14th starting draw.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        round_wind: Wind,
        kyoku: u8,
        dealer: u8,
        honba: u8,
        riichi_sticks: u8,
        scores: [i32; 4],
        rules: Rules,
        mut wall: Wall136,
    ) -> Self {
        let n = rules.player_count() as usize;
        let mut seats = [
            SeatState::new(0, scores[0]),
            SeatState::new(1, scores[1]),
            SeatState::new(2, scores[2]),
            SeatState::new(3, if n == 4 { scores[3] } else { 0 }),
        ];
        // Deal 13 tiles to each active seat from `wall.tiles[0..n * 13]`
        for (seat_idx, seat_state) in seats.iter_mut().take(n).enumerate() {
            let start = seat_idx * 13;
            for i in 0..13 {
                if let Some(&t) = wall.tiles.get(start + i) {
                    let _ = seat_state.hand.add_tile(t);
                }
            }
        }
        let d = (dealer % (n as u8)) as usize;
        if let Some(first_draw) = wall.draw_live() {
            let _ = seats[d].hand.add_tile(first_draw);
            seats[d].last_draw = Some(first_draw);
        }
        Self {
            round_wind,
            kyoku: kyoku % (n as u8),
            dealer: d as u8,
            honba,
            riichi_sticks,
            rules,
            wall,
            seats,
            phase: RoundPhase::AwaitingTurnAction {
                seat: d as u8,
                after_rinshan: false,
                after_call: false,
            },
            any_call_made: false,
            kans_by_seat: [0; 4],
            pending_kandora: 0,
        }
    }

    /// Constructs a validated, strictly tile-conserving `RoundState` from a user-edited or
    /// URL-shared [`CustomTableSpec`], deterministically dealing any omitted opponent closed hands
    /// and filling the live + 14-tile dead wall from the exact remaining unseen tile pool.
    pub fn from_custom_table(spec: CustomTableSpec, seed: u64) -> Result<Self, String> {
        let rules = spec.rules;
        let n = rules.player_count() as usize;
        let sanma = n == 3;
        if spec.seats.len() < n {
            return Err(format!(
                "Custom table requires at least {} seats, got {}",
                n,
                spec.seats.len()
            ));
        }
        if spec.dora_indicators.is_empty() || spec.dora_indicators.len() > 5 {
            return Err("Custom table requires between 1 and 5 Dora indicators".to_string());
        }
        let active_seat = spec.active_seat % (n as u8);
        let call_discarder = spec.call_window_discarder.map(|d| d % (n as u8));
        if let Some(disc) = call_discarder {
            if disc == active_seat {
                return Err("Call-window discarder cannot be the active seat".to_string());
            }
        }

        // Build full legal physical deck (`136` in 4P, `108` in 3P Sanma).
        let wall_cap = if sanma { WALL_SIZE_3P } else { WALL_SIZE_4P };
        let mut pool: Vec<Tile> = Vec::with_capacity(wall_cap);
        for k in 0..NUM_TILES {
            if sanma && (1..=7).contains(&k) {
                continue;
            }
            let is_red_kind = rules.akadora && matches!(k, TILE_5M | TILE_5P | TILE_5S);
            for copy in 0..4u8 {
                pool.push(Tile::new(k as u8, is_red_kind && copy == 0));
            }
        }

        // 1. Reserve explicit Dora indicators inside the dead wall.
        let mut dora_tiles: Vec<Tile> = Vec::with_capacity(spec.dora_indicators.len());
        for &dt in &spec.dora_indicators {
            dora_tiles.push(take_tile_from_pool(&mut pool, dt, rules.akadora)?);
        }

        // 2. Validate & reserve melds, Kita tiles, rivers, and explicit hands per active seat.
        let mut seats: [SeatState; 4] = [
            SeatState::new(0, 0),
            SeatState::new(1, 0),
            SeatState::new(2, 0),
            SeatState::new(3, 0),
        ];
        let mut kans_by_seat = [0u8; 4];
        let mut any_call_made = false;
        let mut total_kita = 0u8;
        let mut placed_outside: Vec<Tile> = Vec::new();
        let mut needs_deal: [usize; 4] = [0; 4];

        for s in 0..n {
            let src = &spec.seats[s];
            seats[s].score = src.score;

            if src.melds.len() > 4 {
                return Err(format!("Seat {} has more than 4 melds", s));
            }
            for meld in &src.melds {
                if !meld.is_valid() {
                    return Err(format!("Seat {} contains an invalid meld", s));
                }
                if sanma && meld.is_sequence() {
                    return Err("Chii melds are not allowed in 3P Sanma".to_string());
                }
                if !rules.akadora && meld.akadora_count() > 0 {
                    return Err(
                        "Red five inside meld is disallowed when Akadora is off".to_string()
                    );
                }
                for mt in called_meld_physical_tiles(meld) {
                    let taken = take_tile_from_pool(&mut pool, mt, rules.akadora)?;
                    placed_outside.push(taken);
                }
                if meld.is_kan() {
                    kans_by_seat[s] = kans_by_seat[s].saturating_add(1);
                }
                if meld.is_open() || meld.is_kan() {
                    any_call_made = true;
                }
                seats[s].melds.push(*meld);
            }

            let kita_n = if sanma && rules.kita_enabled() {
                src.kita_count.min(4)
            } else {
                0
            };
            for _ in 0..kita_n {
                let taken =
                    take_tile_from_pool(&mut pool, Tile::normal(TILE_NORTH as u8), rules.akadora)?;
                seats[s].kita_tiles.push(taken);
                placed_outside.push(taken);
                total_kita = total_kita.saturating_add(1);
            }

            let mut riichi_idx: Option<usize> = None;
            for (idx, rt) in src.river.iter().enumerate() {
                let actual_tile = if rt.was_called {
                    if (rt.tile.kind as usize) >= NUM_TILES {
                        return Err(format!("Invalid called river tile kind {}", rt.tile.kind));
                    }
                    rt.tile
                } else {
                    let taken = take_tile_from_pool(&mut pool, rt.tile, rules.akadora)?;
                    placed_outside.push(taken);
                    taken
                };
                if rt.is_riichi && riichi_idx.is_none() {
                    riichi_idx = Some(idx);
                }
                if !is_terminal_or_honor(actual_tile.kind as usize) || rt.was_called {
                    seats[s].nagashi_eligible = false;
                }
                seats[s].river.push(RiverTile {
                    tile: actual_tile,
                    is_tedashi: rt.is_tedashi,
                    is_riichi: rt.is_riichi && riichi_idx == Some(idx),
                    was_called: rt.was_called,
                });
            }
            if let Some(ridx) = riichi_idx {
                seats[s].riichi_turn = Some((ridx + 1).min(24) as u8);
                // Any tile discarded by this seat after its Riichi declaration is also genbutsu.
                for rt in seats[s].river.iter().skip(ridx + 1) {
                    if (rt.tile.kind as usize) < NUM_TILES {
                        seats[s].post_riichi_passed_mask |= 1u64 << rt.tile.kind;
                    }
                }
            }

            let expected_hand = if call_discarder.is_none() && (s as u8) == active_seat {
                14usize.saturating_sub(3 * seats[s].melds.len())
            } else {
                13usize.saturating_sub(3 * seats[s].melds.len())
            };
            if let Some(ref explicit_hand) = src.hand {
                if explicit_hand.len() != expected_hand {
                    return Err(format!(
                        "Seat {} hand must have {} tiles (for {} melds), got {}",
                        s,
                        expected_hand,
                        seats[s].melds.len(),
                        explicit_hand.len()
                    ));
                }
                for (hi, &ht) in explicit_hand.iter().enumerate() {
                    let taken = take_tile_from_pool(&mut pool, ht, rules.akadora)?;
                    let _ = seats[s].hand.add_tile(taken);
                    placed_outside.push(taken);
                    if hi + 1 == explicit_hand.len()
                        && call_discarder.is_none()
                        && (s as u8) == active_seat
                    {
                        seats[s].last_draw = Some(taken);
                    }
                }
            } else {
                needs_deal[s] = expected_hand;
            }
        }

        // 3. Deterministic shuffle of remaining unseen tiles & fill unspecified opponent hands.
        let mut rng = SmallRng::seed_from_u64(seed);
        pool.shuffle(&mut rng);
        for (s, &need) in needs_deal.iter().enumerate().take(n) {
            if need > pool.len() {
                return Err("Not enough tiles remaining in wall to deal opponent hands".to_string());
            }
            for i in 0..need {
                if let Some(t) = pool.pop() {
                    let _ = seats[s].hand.add_tile(t);
                    placed_outside.push(t);
                    if i + 1 == need && call_discarder.is_none() && (s as u8) == active_seat {
                        seats[s].last_draw = Some(t);
                    }
                }
            }
        }

        // Propagate post-Riichi passed tiles across other seats' rivers (approximate by river index).
        for s in 0..n {
            if let Some(r_turn) = seats[s].riichi_turn {
                let skip_n = r_turn as usize;
                let mut passed = seats[s].post_riichi_passed_mask;
                for (os, ost) in seats.iter().enumerate().take(n) {
                    if os == s {
                        continue;
                    }
                    for rt in ost.river.iter().skip(skip_n) {
                        if (rt.tile.kind as usize) < NUM_TILES {
                            passed |= 1u64 << rt.tile.kind;
                        }
                    }
                }
                seats[s].post_riichi_passed_mask = passed;
            }
        }

        // 4. Construct exact 136/108-tile Wall136 preserving strict tile conservation.
        let dora_count = dora_tiles.len() as u8;
        let dead_needed = DEAD_WALL_SIZE.saturating_sub(dora_tiles.len());
        if pool.len() < dead_needed {
            return Err(
                "Too many visible tiles entered: exceeds live + dead wall capacity".to_string(),
            );
        }
        let live_remaining = pool.len() - dead_needed;
        let total_kans: u8 = kans_by_seat.iter().copied().sum();
        if total_kans > 4 {
            return Err("Total Kans across all seats cannot exceed 4".to_string());
        }
        let max_dead_draws: u8 = if sanma { 8 } else { 4 };
        let dead_wall_draws = total_kans.saturating_add(total_kita).min(max_dead_draws);
        let base_dead = wall_cap - DEAD_WALL_SIZE;
        let live_end = base_dead.saturating_sub(dead_wall_draws as usize);
        if live_remaining > live_end {
            return Err(
                "Internal wall layout mismatch: live_remaining exceeds live_end".to_string(),
            );
        }
        let live_cursor = live_end - live_remaining;

        // Place every physical tile into its exact disjoint Wall136 slot.
        let mut wall_slots: Vec<Option<Tile>> = vec![None; wall_cap];
        // (a) Revealed Dora indicators at `[N - 10 .. N - 10 + dora_count]`.
        let dora_start = wall_cap - 10;
        for (i, &dt) in dora_tiles.iter().enumerate() {
            wall_slots[dora_start + i] = Some(dt);
        }
        // (b) Remaining unseen live wall at `[live_cursor .. live_end]`.
        for slot in wall_slots.iter_mut().take(live_end).skip(live_cursor) {
            if let Some(t) = pool.pop() {
                *slot = Some(t);
            }
        }
        // (c) Already-consumed slots: `[0..live_cursor]` + already-drawn rinshan/overflow indices.
        let mut consumed_indices: Vec<usize> = (0..live_cursor).collect();
        for d_idx in 0..(dead_wall_draws as usize) {
            let slot_idx = if d_idx < 4 {
                base_dead + d_idx
            } else {
                base_dead.saturating_sub(d_idx - 3)
            };
            consumed_indices.push(slot_idx);
        }
        if consumed_indices.len() != placed_outside.len() {
            return Err(format!(
                "Tile conservation mismatch: {} consumed slots vs {} placed tiles",
                consumed_indices.len(),
                placed_outside.len()
            ));
        }
        for (slot_idx, tile) in consumed_indices.into_iter().zip(placed_outside) {
            wall_slots[slot_idx] = Some(tile);
        }
        // (d) Remaining unrevealed dead-wall slots receive the remaining `dead_needed` tiles in `pool`.
        for slot in &mut wall_slots {
            if slot.is_none() {
                let t = pool
                    .pop()
                    .ok_or_else(|| "Wall assembly underflow while filling dead wall".to_string())?;
                *slot = Some(t);
            }
        }
        let wall_tiles: Vec<Tile> = wall_slots
            .into_iter()
            .collect::<Option<Vec<Tile>>>()
            .ok_or_else(|| "Unfilled slot in custom Wall136".to_string())?;

        let wall = Wall136 {
            tiles: wall_tiles,
            live_cursor,
            dead_wall_draws,
            dora_count,
            seed,
        };

        // 5. Set phase (normal turn vs. live call window on discarder's latest uncalled discard).
        let phase = if let Some(disc) = call_discarder {
            let last_rt = seats[disc as usize].river.last().ok_or_else(|| {
                format!(
                    "Call-window discarder (seat {}) must have at least one tile in river",
                    disc
                )
            })?;
            if last_rt.was_called {
                return Err(
                    "Call-window discarder's latest river tile cannot already be marked called"
                        .to_string(),
                );
            }
            RoundPhase::AwaitingCalls {
                discarder: disc,
                tile: last_rt.tile,
                pending_riichi: last_rt.is_riichi,
                is_chankan: false,
                chankan_is_ankan: false,
                chankan_is_kita: false,
            }
        } else {
            RoundPhase::AwaitingTurnAction {
                seat: active_seat,
                after_rinshan: false,
                after_call: false,
            }
        };

        let kyoku = spec.kyoku % (n as u8);
        Ok(Self {
            round_wind: spec.round_wind,
            kyoku,
            dealer: kyoku,
            honba: spec.honba,
            riichi_sticks: spec.riichi_sticks,
            rules,
            wall,
            seats,
            phase,
            any_call_made,
            kans_by_seat,
            pending_kandora: 0,
        })
    }

    /// Number of active seats (`3` in 3P Sanma, `4` in 4P).
    #[inline]
    pub const fn player_count(&self) -> u8 {
        self.rules.player_count()
    }

    /// Returns a seat-specific copy of `self.rules` with `round_wind` and `seat_wind` populated.
    #[inline]
    pub fn rules_for_seat(&self, seat: u8) -> Rules {
        let mut r = self.rules;
        r.round_wind = self.round_wind;
        r.seat_wind = seat_wind_for(seat, self.dealer, self.player_count());
        r
    }

    /// Total number of Kans declared across all seats so far (`0..=4`).
    #[inline]
    pub fn total_kans(&self) -> u8 {
        self.kans_by_seat.iter().copied().sum()
    }

    /// Current approximate table turn (`1..=18`) based on active rivers.
    #[inline]
    pub fn current_turn(&self) -> u8 {
        let n = self.player_count() as usize;
        let max_river = self.seats[..n]
            .iter()
            .map(|s| s.river.len())
            .max()
            .unwrap_or(0);
        ((max_river + 1).min(18)) as u8
    }

    /// Computes `(visible_counts_with_seat_hand, table_visible_counts_only, visible_akadora_outside)`
    /// from the perspective of `seat` (never leaking any opponent's hidden closed tiles!).
    pub fn visibility_for_seat(&self, seat: u8) -> ([u8; NUM_TILES], [u8; NUM_TILES], u8) {
        let mut table_vis = [0u8; NUM_TILES];
        let mut vis_aka = 0u8;
        let n = self.player_count() as usize;

        for &dt in self.wall.dora_indicator_tiles() {
            let k = dt.kind as usize;
            if k < NUM_TILES {
                table_vis[k] = table_vis[k].saturating_add(1);
                vis_aka |= dt.akadora_bit();
            }
        }
        for s in &self.seats[..n] {
            for rt in &s.river {
                // Tiles that were called are counted inside the caller's meld (do not double-count!)
                if rt.was_called {
                    continue;
                }
                let k = rt.tile.kind as usize;
                if k < NUM_TILES {
                    table_vis[k] = table_vis[k].saturating_add(1);
                    vis_aka |= rt.tile.akadora_bit();
                }
            }
            for m in &s.melds {
                m.add_tile_counts(&mut table_vis);
                vis_aka |= m.akadora_bitmask();
            }
            for &kt in &s.kita_tiles {
                let k = kt.kind as usize;
                if k < NUM_TILES {
                    table_vis[k] = table_vis[k].saturating_add(1);
                }
            }
        }

        let mut vis_with_hand = table_vis;
        let me = &self.seats[(seat % self.player_count()) as usize];
        for (k, &c) in me.hand.counts.iter().enumerate() {
            vis_with_hand[k] = vis_with_hand[k].saturating_add(c);
        }
        (vis_with_hand, table_vis, vis_aka)
    }

    /// Builds visible counts outside `seat`'s own closed hand AND outside `seat`'s own melds
    /// (the exact `visible_outside` convention expected by `EvSolver` and `OpenEvSolver`;
    /// note that extracted `kita_tiles` stay in `visible_outside` per `EvSolver::base_kita_dora`).
    pub fn visible_outside_own_hand_and_melds(&self, seat: u8) -> ([u8; NUM_TILES], u8) {
        let (_, mut table_vis, mut vis_aka) = self.visibility_for_seat(seat);
        let me = &self.seats[(seat % self.player_count()) as usize];
        for m in &me.melds {
            let mc = m.tile_counts();
            for (k, &c) in mc.iter().enumerate() {
                table_vis[k] = table_vis[k].saturating_sub(c);
            }
            vis_aka &= !m.akadora_bitmask();
        }
        (table_vis, vis_aka)
    }

    /// Builds opponent public states (all active opponents of `seat`) for `safety.rs`.
    pub fn opponent_public_states(&self, seat: u8) -> Vec<OpponentPublicState> {
        let n = self.player_count();
        let mut opps = Vec::with_capacity((n - 1) as usize);
        for offset in 1..n {
            let s = (seat + offset) % n;
            opps.push(self.seats[s as usize].to_public_state(s == self.dealer));
        }
        opps
    }

    /// Derives a table-aware [`EvOptions`] for `seat` from public table information only.
    ///
    /// Preserves Classic Solo isolation (`EvModel::Solo` is returned untouched) while adjusting
    /// Realistic-mode Ron wait weights and active-threat cutoff hazard for live 4P/3P play:
    /// - Unique seat wind (*jikaze* != *bakaze*): `1.18×` Ron weight when 0 opponents are in
    ///   Riichi (opponents treat it as a guest wind *otakaze* and discard it more freely); drops
    ///   to `0.80×` if an opponent is in Riichi and 0 copies are visible (folding players hold
    ///   live honors).
    /// - Shared yakuhai (`round_wind` & dragons): `0.88×` when 0-visible live; `1.08×` once 1+
    ///   copy is visible on the table (*1-kire* release).
    /// - Opponent's unique seat wind: `0.88×` while 0-visible live.
    /// - Genbutsu to an active opponent Riichi: `1.45×` in 4P (`1.25×` in 3P) because remaining
    ///   folding players dump safe genbutsu tiles first (*dema-agari* trap wait boost).
    /// - Non-genbutsu live dora or middle `4/5/6` against active Riichi: `0.78×` (folded).
    /// - Active threat cutoff bonus: `+0.045`/turn per active opponent Riichi and `+0.020`/turn
    ///   (`+0.035` for 3+ melds) per opponent with `>= 2` open melds, capped at `0.14`.
    pub fn build_table_ev_options(&self, seat: u8, mut base: EvOptions) -> EvOptions {
        if matches!(base.ev_model, EvModel::Solo) {
            return base;
        }
        let n = self.player_count();
        let (_, table_vis, _) = self.visibility_for_seat(seat);
        let my_wind_kind = wind_to_tile_kind(seat_wind_for(seat, self.dealer, n));
        let round_wind_kind = wind_to_tile_kind(self.round_wind);

        let mut dora_mask = 0u64;
        for ind in self.wall.dora_indicators() {
            let dk = indicator_to_dora_for(ind as usize, self.rules.sanma);
            if dk < NUM_TILES {
                dora_mask |= 1u64 << dk;
            }
        }

        let mut opp_riichi_count = 0usize;
        let mut opp_riichi_genbutsu_mask = 0u64;
        let mut opp_seat_winds_mask = 0u64;
        let mut cutoff_bonus = 0.0f64;

        for offset in 1..n {
            let s = (seat + offset) % n;
            let opp = &self.seats[s as usize];
            let opp_wind_k = wind_to_tile_kind(seat_wind_for(s, self.dealer, n));
            opp_seat_winds_mask |= 1u64 << opp_wind_k;

            if opp.is_riichi() {
                opp_riichi_count += 1;
                opp_riichi_genbutsu_mask |= opp.discarded_mask() | opp.post_riichi_passed_mask;
                cutoff_bonus += 0.045;
            } else {
                let open_melds = opp.melds.iter().filter(|m| m.is_open()).count();
                if open_melds >= 3 {
                    cutoff_bonus += 0.035;
                } else if open_melds >= 2 {
                    cutoff_bonus += 0.020;
                }
            }
        }

        let mut weights = [1.0f64; NUM_TILES];
        for (k, w) in weights.iter_mut().enumerate() {
            let mut mult = 1.0f64;
            let bit = 1u64 << k;
            let vis = table_vis[k];

            // 1. Honor yakuhai vs. unique jikaze / guest-wind dynamics
            let is_shared_yakuhai = k == round_wind_kind || is_dragon(k);
            let is_my_unique_jikaze = k == my_wind_kind && k != round_wind_kind;
            let is_opp_unique_wind = (opp_seat_winds_mask & bit) != 0 && k != round_wind_kind;

            if is_my_unique_jikaze {
                if opp_riichi_count == 0 {
                    // Opponents treat our unique seat wind as an otakaze (guest wind) -> cut more freely
                    mult *= if vis == 0 { 1.18 } else { 1.12 };
                } else if vis == 0 && (opp_riichi_genbutsu_mask & bit) == 0 {
                    // Live 0-visible honor against Riichi is held by folding players
                    mult *= 0.80;
                }
            } else if is_shared_yakuhai {
                if vis == 0 {
                    mult *= 0.88;
                } else {
                    mult *= 1.08;
                }
            } else if is_opp_unique_wind && vis == 0 {
                mult *= 0.88;
            }

            // 2. Active opponent Riichi genbutsu boost vs. live dora/middle fold discount
            if opp_riichi_count > 0 {
                if (opp_riichi_genbutsu_mask & bit) != 0 {
                    // Remaining non-Riichi opponents actively dump genbutsu tiles
                    mult *= if n == 4 { 1.45 } else { 1.25 };
                } else {
                    if (dora_mask & bit) != 0 {
                        mult *= 0.78;
                    }
                    if !is_honor(k) {
                        // 0-based ranks 3..=5 correspond to middle tiles 4, 5, 6
                        if (3..=5).contains(&tile_rank(k)) {
                            mult *= 0.82;
                        }
                    } else if vis == 0 && !is_my_unique_jikaze {
                        mult *= 0.84;
                    }
                }
            } else if (dora_mask & bit) != 0 && vis == 0 {
                // Unseen dora tile is kept slightly longer even without Riichi
                mult *= 0.86;
            }

            *w = mult.clamp(0.55, 1.65);
        }

        base.table_ron_weights = if base.realistic_ron {
            Some(weights)
        } else {
            None
        };
        base.table_cutoff_bonus = if base.realistic_cutoff {
            cutoff_bonus.clamp(0.0, 0.14)
        } else {
            0.0
        };
        // Match-aware Dealer renchan continuation equity (+1,000 pts/win in 4P, +1,200 in 3P).
        // Suppressed for non-dealers, when seat adjustments are disabled, or in All-Last / sudden-death
        // rounds when the dealer is already sole 1st at or above return_score (`agari-yame`).
        base.table_renchan_bonus = if base.realistic_seat_adjustments && seat == self.dealer {
            let last_kyoku = n.saturating_sub(1);
            let is_all_last_or_sudden_death = matches!(self.round_wind, Wind::West)
                || (matches!(self.round_wind, Wind::South) && self.kyoku == last_kyoku);
            let my_score = self.seats[seat as usize].score;
            let is_sole_first = (0..n as usize)
                .filter(|&s| s != seat as usize)
                .all(|s| my_score > self.seats[s].score);
            let agari_yame = is_all_last_or_sudden_death
                && is_sole_first
                && my_score >= self.rules.return_score();
            if agari_yame {
                0.0
            } else if n == 3 {
                1_200.0
            } else {
                1_000.0
            }
        } else {
            0.0
        };
        base
    }

    /// Evaluates whether `seat` can legally score a win (`Tsumo` or `Ron`) on `win_tile`.
    fn score_win_for_seat(
        &self,
        seat: u8,
        hand_with_win: &HandCounts,
        win_tile: Tile,
        is_tsumo: bool,
        is_rinshan: bool,
        is_chankan: bool,
    ) -> Option<ScoreResult> {
        let st = &self.seats[seat as usize];
        let locked = st.melds.len() as u8;
        if shanten_with_melds(&hand_with_win.counts, locked) != -1 {
            return None;
        }
        let rules = self.rules_for_seat(seat);
        let kita = if rules.kita_enabled() {
            st.kita_dora()
        } else {
            0
        };
        let dora_inds = self.wall.dora_indicators();
        let dora = count_dora_for_with_melds(
            &hand_with_win.counts,
            &st.melds,
            &dora_inds,
            rules.sanma,
            kita,
        );
        let uradora = if st.is_riichi() && rules.uradora {
            let ura_inds = self.wall.uradora_indicators();
            count_dora_for_with_melds(
                &hand_with_win.counts,
                &st.melds,
                &ura_inds,
                rules.sanma,
                kita,
            )
        } else {
            0
        };
        let is_first_uninterrupted = !self.any_call_made
            && st.river.is_empty()
            && st.melds.is_empty()
            && st.kita_tiles.is_empty();
        let is_tenhou = is_tsumo && is_first_uninterrupted && seat == self.dealer && !is_rinshan;
        let is_chiihou = is_tsumo && is_first_uninterrupted && seat != self.dealer && !is_rinshan;
        let is_haitei = !is_rinshan && !is_chankan && self.wall.live_tiles_remaining() == 0;

        let ctx = WinContext {
            win_tile: win_tile.kind,
            is_tsumo,
            is_riichi: st.is_riichi(),
            is_double_riichi: st.is_double_riichi,
            is_ippatsu: st.ippatsu_active && !is_rinshan,
            is_haitei,
            is_rinshan,
            is_chankan,
            is_tenhou,
            is_chiihou,
            dora,
            akadora: 0, // populated by score_hand_counts_with_melds
            uradora,
            kita_dora: kita,
            ankans: [0; 4],
            ankan_count: 0,
        };
        score_hand_counts_with_melds(hand_with_win, &st.melds, &ctx, &rules)
    }

    /// Returns all legal [`TurnAction`]s for `seat` when in `RoundPhase::AwaitingTurnAction`.
    pub fn legal_turn_actions(&self, seat: u8) -> Vec<TurnAction> {
        let (active_seat, after_rinshan, after_call) = match self.phase {
            RoundPhase::AwaitingTurnAction {
                seat: s,
                after_rinshan,
                after_call,
            } => (s, after_rinshan, after_call),
            _ => return Vec::new(),
        };
        if active_seat != seat {
            return Vec::new();
        }
        let st = &self.seats[seat as usize];
        let mut actions = Vec::new();

        // 1. Tsumo (only when holding a newly drawn tile, never after Chi/Pon)
        if !after_call {
            if let Some(drawn) = st.last_draw {
                if self
                    .score_win_for_seat(seat, &st.hand, drawn, true, after_rinshan, false)
                    .is_some()
                {
                    actions.push(TurnAction::Tsumo);
                }
            }
        }

        // 2. Kyuushu Kyuuhai (uninterrupted first turn, >= 9 distinct terminals/honors)
        if self.rules.abortive_draws
            && !self.any_call_made
            && st.river.is_empty()
            && st.melds.is_empty()
            && !after_call
        {
            let distinct_yaochuu = (0..NUM_TILES)
                .filter(|&k| is_terminal_or_honor(k) && st.hand.counts[k] > 0)
                .count();
            if distinct_yaochuu >= 9 {
                actions.push(TurnAction::KyuushuKyuuhai);
            }
        }

        // 2.5. 3P Sanma Kita (North extraction) — allowed before/after Riichi when >= 1 live tile remains
        let max_repl_draws: u8 = if self.rules.sanma { 8 } else { 4 };
        if self.rules.kita_enabled()
            && !after_call
            && self.wall.live_tiles_remaining() >= 1
            && self.wall.dead_wall_draws < max_repl_draws
        {
            if st.is_riichi() {
                if st.last_draw.is_some_and(|d| d.kind as usize == TILE_NORTH) {
                    actions.push(TurnAction::Kita);
                }
            } else if st.hand.counts[TILE_NORTH] >= 1 {
                actions.push(TurnAction::Kita);
            }
        }

        // 3. Ankan / Kakan (when < 4 total Kans and >= 1 live tile remains for Rinshan)
        if !after_call
            && self.total_kans() < 4
            && self.wall.live_tiles_remaining() >= 1
            && self.wall.dead_wall_draws < max_repl_draws
        {
            if st.is_riichi() {
                // Riichi Okuri-kan: only on `last_draw` and must satisfy strict decomposition invariance
                if let Some(drawn) = st.last_draw {
                    let mut closed13 = st.hand;
                    if closed13.remove_tile(drawn).is_ok() {
                        let locked_ankans: Vec<u8> = st
                            .melds
                            .iter()
                            .filter_map(|m| match *m {
                                CalledMeld::Ankan { tile, .. } => Some(tile),
                                _ => None,
                            })
                            .collect();
                        if is_valid_riichi_ankan(&closed13.counts, &locked_ankans, drawn.kind) {
                            actions.push(TurnAction::Ankan { kind: drawn.kind });
                        }
                    }
                }
            } else {
                // Normal Ankan: any 4-of-a-kind in hand
                for (k, &cnt) in st.hand.counts.iter().enumerate() {
                    if cnt == 4 {
                        actions.push(TurnAction::Ankan { kind: k as u8 });
                    }
                }
                // Kakan: upgrading any existing Pon with the 4th copy in hand
                for m in &st.melds {
                    if let CalledMeld::Pon { tile, .. } = *m {
                        if st.hand.counts[tile as usize] >= 1 {
                            actions.push(TurnAction::Kakan { kind: tile });
                        }
                    }
                }
            }
        }

        // 4. Discards (and optional Riichi declaration)
        if st.is_riichi() {
            // Under Riichi, only tsumogiri (`last_draw`) is legal
            if let Some(drawn) = st.last_draw {
                actions.push(TurnAction::Discard {
                    tile: drawn,
                    declare_riichi: false,
                });
            }
            return actions;
        }

        let can_riichi = !st.is_open()
            && !after_call
            && st.score >= 1_000
            && self.wall.live_tiles_remaining() >= (self.player_count() as usize);
        let locked_cnt = st.melds.len() as u8;

        for k in 0..NUM_TILES {
            let cnt = st.hand.counts[k];
            if cnt == 0 || (st.kuikae_forbidden_mask & (1u64 << k)) != 0 {
                continue;
            }
            let aka_bit = kind_akadora_bit(k);
            let has_red = aka_bit != 0 && (st.hand.akadora & aka_bit) != 0;
            let variants: [(bool, bool); 2] = if has_red {
                if cnt > 1 {
                    [(true, false), (true, true)]
                } else {
                    [(true, true), (false, false)]
                }
            } else {
                [(true, false), (false, false)]
            };

            for &(active, is_red) in &variants {
                if !active {
                    continue;
                }
                let tile = Tile::new(k as u8, is_red);
                actions.push(TurnAction::Discard {
                    tile,
                    declare_riichi: false,
                });
                if can_riichi {
                    let mut h13 = st.hand;
                    let _ = h13.remove_tile(tile);
                    if shanten_with_melds(&h13.counts, locked_cnt) == 0 {
                        actions.push(TurnAction::Discard {
                            tile,
                            declare_riichi: true,
                        });
                    }
                }
            }
        }

        actions
    }

    /// Returns all legal [`CallAction`]s for `seat` during `RoundPhase::AwaitingCalls`.
    pub fn legal_call_actions(&self, seat: u8) -> Vec<CallAction> {
        let (discarder, tile, is_chankan, chankan_is_ankan) = match self.phase {
            RoundPhase::AwaitingCalls {
                discarder,
                tile,
                is_chankan,
                chankan_is_ankan,
                ..
            } => (discarder, tile, is_chankan, chankan_is_ankan),
            _ => return Vec::new(),
        };
        let n = self.player_count();
        if seat >= n || seat == discarder {
            return vec![CallAction::Pass];
        }
        let st = &self.seats[seat as usize];
        let mut actions = vec![CallAction::Pass];

        // 1. Check Ron (subject to furiten & valid yaku)
        let locked_cnt = st.melds.len() as u8;
        let is_furiten = st.temporary_furiten
            || st.riichi_furiten
            || is_tenpai_furiten_with_melds(&st.hand.counts, st.discarded_mask(), locked_cnt);
        if !is_furiten {
            let mut h14 = st.hand;
            if h14.add_tile(tile).is_ok() {
                if let Some(sc) =
                    self.score_win_for_seat(seat, &h14, tile, false, false, is_chankan)
                {
                    let allowed_chankan = if is_chankan && chankan_is_ankan {
                        sc.yaku
                            .iter()
                            .any(|y| matches!(y.yaku, Yaku::KokushiMusou | Yaku::Kokushi13Wait))
                    } else {
                        true
                    };
                    if allowed_chankan {
                        actions.push(CallAction::Ron);
                    }
                }
            }
        }

        // 2. Open calls (Chi / Pon / Daiminkan) are only legal on normal discards when live tiles remain
        let max_repl_draws: u8 = if self.rules.sanma { 8 } else { 4 };
        if !is_chankan && !st.is_riichi() && self.wall.live_tiles_remaining() >= 1 {
            let delta = (discarder + n - seat) % n;
            let from_seat = if n == 3 {
                match delta {
                    1 => CallFrom::Shimocha,
                    _ => CallFrom::Kamicha,
                }
            } else {
                CallFrom::from_relative_4p(delta)
            };
            let seat_rules = self.rules_for_seat(seat);
            let calls = enumerate_legal_calls(&st.hand, &st.melds, tile, from_seat, &seat_rules);
            for (cm, rem_hand) in calls {
                match cm {
                    CalledMeld::Daiminkan { .. } => {
                        if self.total_kans() < 4 && self.wall.dead_wall_draws < max_repl_draws {
                            actions.push(CallAction::Daiminkan { meld: cm });
                        }
                    }
                    CalledMeld::Pon { .. } => {
                        let forbid = cm.kuikae_forbidden_mask(seat_rules.kuikae_allowed);
                        if has_legal_discard(&rem_hand, forbid) {
                            actions.push(CallAction::Pon { meld: cm });
                        }
                    }
                    CalledMeld::Chi { .. } => {
                        let forbid = cm.kuikae_forbidden_mask(seat_rules.kuikae_allowed);
                        if has_legal_discard(&rem_hand, forbid) {
                            actions.push(CallAction::Chi { meld: cm });
                        }
                    }
                    _ => {}
                }
            }
        }

        actions
    }

    /// Returns `true` if any non-discarding active seat has a non-`Pass` legal call action right now.
    pub fn any_seat_can_call(&self) -> bool {
        let discarder = match self.phase {
            RoundPhase::AwaitingCalls { discarder, .. } => discarder,
            _ => return false,
        };
        (0..self.player_count())
            .filter(|&s| s != discarder)
            .any(|s| self.legal_call_actions(s).len() > 1)
    }

    /// Applies `action` for the active seat during `RoundPhase::AwaitingTurnAction`.
    pub fn apply_turn_action(&mut self, seat: u8, action: TurnAction) -> Result<(), String> {
        let (active_seat, after_rinshan, after_call) = match self.phase {
            RoundPhase::AwaitingTurnAction {
                seat: s,
                after_rinshan,
                after_call,
            } => (s, after_rinshan, after_call),
            _ => return Err("Round is not awaiting a turn action".to_string()),
        };
        if active_seat != seat {
            return Err(format!("Expected seat {}, got seat {}", active_seat, seat));
        }
        let legal = self.legal_turn_actions(seat);
        if !legal.contains(&action) {
            return Err(format!(
                "Illegal turn action {:?} for seat {}",
                action, seat
            ));
        }

        match action {
            TurnAction::KyuushuKyuuhai => {
                self.phase = RoundPhase::RoundOver {
                    outcome: RoundOutcome::AbortiveDraw {
                        kind: AbortiveDrawKind::KyuushuKyuuhai,
                    },
                };
                Ok(())
            }
            TurnAction::Tsumo => {
                let win_tile = self.seats[seat as usize]
                    .last_draw
                    .ok_or_else(|| "Tsumo requires a drawn tile".to_string())?;
                let hand = self.seats[seat as usize].hand;
                let score = self
                    .score_win_for_seat(seat, &hand, win_tile, true, after_rinshan, false)
                    .ok_or_else(|| "Hand does not score on Tsumo".to_string())?;
                let pao = active_pao_seat(&self.seats[seat as usize], &score);
                let deltas = self.settle_tsumo_payments(seat, &score, pao);
                self.phase = RoundPhase::RoundOver {
                    outcome: RoundOutcome::Tsumo {
                        winner: seat,
                        score,
                        point_deltas: deltas,
                        pao_seat: pao,
                    },
                };
                Ok(())
            }
            TurnAction::Ankan { kind } => {
                let ku = kind as usize;
                let aka_bit = kind_akadora_bit(ku);
                let had_red =
                    aka_bit != 0 && (self.seats[seat as usize].hand.akadora & aka_bit) != 0;
                let red_count = u8::from(had_red);
                let st = &mut self.seats[seat as usize];
                st.hand.counts[ku] = 0;
                if had_red {
                    st.hand.akadora &= !aka_bit;
                }
                st.last_draw = None;
                st.melds.push(CalledMeld::Ankan {
                    tile: kind,
                    red_count,
                });
                self.any_call_made = true;
                self.kans_by_seat[seat as usize] += 1;
                for s in &mut self.seats {
                    s.ippatsu_active = false;
                }
                // Check Kokushi Chankan before drawing Rinshan & flipping Kandora
                let chankan_tile = Tile::normal(kind);
                self.phase = RoundPhase::AwaitingCalls {
                    discarder: seat,
                    tile: chankan_tile,
                    pending_riichi: false,
                    is_chankan: true,
                    chankan_is_ankan: true,
                    chankan_is_kita: false,
                };
                if !self.any_seat_can_call() {
                    // Nobody can rob Ankan with Kokushi -> flip Kandora immediately and draw Rinshan
                    self.wall.flip_kandora();
                    let rin = self
                        .wall
                        .draw_rinshan()
                        .ok_or_else(|| "Dead wall exhausted on Ankan".to_string())?;
                    let st_mut = &mut self.seats[seat as usize];
                    let _ = st_mut.hand.add_tile(rin);
                    st_mut.last_draw = Some(rin);
                    self.phase = RoundPhase::AwaitingTurnAction {
                        seat,
                        after_rinshan: true,
                        after_call: false,
                    };
                }
                Ok(())
            }
            TurnAction::Kita => {
                let north = Tile::normal(TILE_NORTH as u8);
                let st = &mut self.seats[seat as usize];
                let _ = st.hand.remove_tile(north);
                st.last_draw = None;
                st.kita_tiles.push(north);
                // Kita breaks Ippatsu and first-turn uninterrupted status (Tenhou / Mahjong Soul)
                self.any_call_made = true;
                for s in &mut self.seats {
                    s.ippatsu_active = false;
                }
                if self.rules.sanma_kita_chankan {
                    self.phase = RoundPhase::AwaitingCalls {
                        discarder: seat,
                        tile: north,
                        pending_riichi: false,
                        is_chankan: true,
                        chankan_is_ankan: false,
                        chankan_is_kita: true,
                    };
                    if self.any_seat_can_call() {
                        return Ok(());
                    }
                }
                let rin = self
                    .wall
                    .draw_rinshan()
                    .ok_or_else(|| "Dead wall exhausted on Kita".to_string())?;
                let st_mut = &mut self.seats[seat as usize];
                let _ = st_mut.hand.add_tile(rin);
                st_mut.last_draw = Some(rin);
                self.phase = RoundPhase::AwaitingTurnAction {
                    seat,
                    after_rinshan: true,
                    after_call: false,
                };
                Ok(())
            }
            TurnAction::Kakan { kind } => {
                let ku = kind as usize;
                let aka_bit = kind_akadora_bit(ku);
                let is_red =
                    aka_bit != 0 && (self.seats[seat as usize].hand.akadora & aka_bit) != 0;
                let added_tile = Tile::new(kind, is_red);
                let st = &mut self.seats[seat as usize];
                let _ = st.hand.remove_tile(added_tile);
                st.last_draw = None;
                for m in &mut st.melds {
                    if let CalledMeld::Pon {
                        tile,
                        from,
                        red_count,
                    } = *m
                    {
                        if tile == kind {
                            *m = CalledMeld::Kakan {
                                tile,
                                from,
                                red_count: red_count.saturating_add(u8::from(is_red)),
                            };
                            break;
                        }
                    }
                }
                self.any_call_made = true;
                self.kans_by_seat[seat as usize] += 1;
                self.pending_kandora += 1;
                for s in &mut self.seats {
                    s.ippatsu_active = false;
                }
                // Open Chankan window for active opponents
                self.phase = RoundPhase::AwaitingCalls {
                    discarder: seat,
                    tile: added_tile,
                    pending_riichi: false,
                    is_chankan: true,
                    chankan_is_ankan: false,
                    chankan_is_kita: false,
                };
                if !self.any_seat_can_call() {
                    let rin = self
                        .wall
                        .draw_rinshan()
                        .ok_or_else(|| "Dead wall exhausted on Kakan".to_string())?;
                    let st_mut = &mut self.seats[seat as usize];
                    let _ = st_mut.hand.add_tile(rin);
                    st_mut.last_draw = Some(rin);
                    self.phase = RoundPhase::AwaitingTurnAction {
                        seat,
                        after_rinshan: true,
                        after_call: false,
                    };
                }
                Ok(())
            }
            TurnAction::Discard {
                tile,
                declare_riichi,
            } => {
                let st = &mut self.seats[seat as usize];
                let is_tedashi = after_call || st.last_draw != Some(tile);
                let _ = st.hand.remove_tile(tile);
                st.last_draw = None;
                st.kuikae_forbidden_mask = 0;
                // Clearing own temporary furiten on making a discard (Riichi furiten remains permanent)
                st.temporary_furiten = false;
                // Passing own next turn ends own Ippatsu
                if st.ippatsu_active {
                    st.ippatsu_active = false;
                }
                if !is_terminal_or_honor(tile.kind as usize) {
                    st.nagashi_eligible = false;
                }
                st.river.push(RiverTile {
                    tile,
                    is_tedashi,
                    is_riichi: declare_riichi,
                    was_called: false,
                });

                // Update `post_riichi_passed_mask` on every OTHER seat currently in Riichi
                for (s_idx, other) in self.seats.iter_mut().enumerate() {
                    if s_idx != seat as usize && other.is_riichi() {
                        other.post_riichi_passed_mask |= 1u64 << tile.kind;
                    }
                }

                self.phase = RoundPhase::AwaitingCalls {
                    discarder: seat,
                    tile,
                    pending_riichi: declare_riichi,
                    is_chankan: false,
                    chankan_is_ankan: false,
                    chankan_is_kita: false,
                };
                Ok(())
            }
        }
    }

    /// Resolves all active seats' [`CallAction`]s during `RoundPhase::AwaitingCalls` following exact
    /// priority (`Ron > Pon/Daiminkan > Chi > Next Draw`) and settles Riichi sticks, Kandora,
    /// Pao, Furiten, abortive draws, and exhaustive draws.
    pub fn resolve_calls(&mut self, actions: [CallAction; 4]) -> Result<(), String> {
        let (discarder, tile, pending_riichi, is_chankan, chankan_is_ankan, chankan_is_kita) =
            match self.phase {
                RoundPhase::AwaitingCalls {
                    discarder,
                    tile,
                    pending_riichi,
                    is_chankan,
                    chankan_is_ankan,
                    chankan_is_kita,
                } => (
                    discarder,
                    tile,
                    pending_riichi,
                    is_chankan,
                    chankan_is_ankan,
                    chankan_is_kita,
                ),
                _ => return Err("Round is not awaiting calls".to_string()),
            };

        let n = self.player_count();

        // Validate every non-discarder active seat's action and record missed-Ron furiten!
        let mut ron_seats: Vec<u8> = Vec::new();
        let mut pon_or_kan: Option<(u8, CallAction)> = None;
        let mut chi_call: Option<(u8, CalledMeld)> = None;

        for offset in 1..n {
            let s = (discarder + offset) % n;
            let act = actions[s as usize];
            let legal = self.legal_call_actions(s);
            if !legal.contains(&act) {
                return Err(format!("Illegal call action {:?} for seat {}", act, s));
            }
            let had_ron = legal.contains(&CallAction::Ron);
            if act == CallAction::Ron {
                ron_seats.push(s);
            } else {
                if had_ron {
                    self.seats[s as usize].temporary_furiten = true;
                    if self.seats[s as usize].is_riichi() {
                        self.seats[s as usize].riichi_furiten = true;
                    }
                }
                match act {
                    CallAction::Pon { .. } | CallAction::Daiminkan { .. } => {
                        pon_or_kan = Some((s, act));
                    }
                    CallAction::Chi { meld } => {
                        chi_call = Some((s, meld));
                    }
                    _ => {}
                }
            }
        }

        // Priority 1: Ron (note: `ron_seats` is already ordered counter-clockwise from `discarder`)
        if !ron_seats.is_empty() {
            if !self.rules.sanma && ron_seats.len() == 3 && self.rules.abortive_draws {
                self.phase = RoundPhase::RoundOver {
                    outcome: RoundOutcome::AbortiveDraw {
                        kind: AbortiveDrawKind::Sanchahou,
                    },
                };
                return Ok(());
            }
            if !self.rules.double_ron {
                ron_seats.truncate(1); // Head-bump (atamahane)
            }
            let mut winners = Vec::with_capacity(ron_seats.len());
            for &ws in &ron_seats {
                let mut h14 = self.seats[ws as usize].hand;
                let _ = h14.add_tile(tile);
                let sc = self
                    .score_win_for_seat(ws, &h14, tile, false, false, is_chankan)
                    .ok_or_else(|| "Ron winner hand failed scoring".to_string())?;
                let pao = active_pao_seat(&self.seats[ws as usize], &sc);
                winners.push(RonWinner {
                    seat: ws,
                    score: sc,
                    pao_seat: pao,
                });
            }
            let deltas = self.settle_ron_payments(discarder, &winners);
            self.phase = RoundPhase::RoundOver {
                outcome: RoundOutcome::Ron {
                    loser: discarder,
                    winners,
                    point_deltas: deltas,
                },
            };
            return Ok(());
        }

        // No Ron occurred -> if this was a Chankan check on Ankan/Kakan/Kita, draw replacement tile!
        if is_chankan {
            if chankan_is_ankan && !chankan_is_kita {
                self.wall.flip_kandora();
            }
            let rin = self
                .wall
                .draw_rinshan()
                .ok_or_else(|| "Dead wall exhausted after Kan/Kita".to_string())?;
            let st = &mut self.seats[discarder as usize];
            let _ = st.hand.add_tile(rin);
            st.last_draw = Some(rin);
            self.phase = RoundPhase::AwaitingTurnAction {
                seat: discarder,
                after_rinshan: true,
                after_call: false,
            };
            return Ok(());
        }

        // Accept pending Riichi stick now that the declaration discard passed without Ron!
        if pending_riichi {
            let turn_num = self.seats[discarder as usize].river.len() as u8;
            let is_daburi = !self.any_call_made && turn_num == 1;
            let st = &mut self.seats[discarder as usize];
            st.score -= 1_000;
            st.riichi_turn = Some(turn_num.max(1));
            st.is_double_riichi = is_daburi;
            st.ippatsu_active = true;
            st.post_riichi_passed_mask |= 1u64 << tile.kind;
            self.riichi_sticks = self.riichi_sticks.saturating_add(1);
        }

        // Flip any pending Kandora from prior Daiminkan/Kakan after discard passes Ron
        while self.pending_kandora > 0 {
            self.wall.flip_kandora();
            self.pending_kandora -= 1;
        }

        // Check abortive draws triggered after discard passes Ron:
        // 1) Suucha Riichi (4P only: all 4 seats in Riichi)
        if !self.rules.sanma
            && self.rules.abortive_draws
            && self.seats.iter().all(|s| s.is_riichi())
        {
            self.phase = RoundPhase::RoundOver {
                outcome: RoundOutcome::AbortiveDraw {
                    kind: AbortiveDrawKind::SuuchaRiichi,
                },
            };
            return Ok(());
        }
        // 2) Suukaikan (4 Kans declared by >= 2 distinct players)
        if self.rules.abortive_draws && self.total_kans() >= 4 {
            let kan_players = self.kans_by_seat.iter().filter(|&&c| c > 0).count();
            if kan_players >= 2 {
                self.phase = RoundPhase::RoundOver {
                    outcome: RoundOutcome::AbortiveDraw {
                        kind: AbortiveDrawKind::Suukaikan,
                    },
                };
                return Ok(());
            }
        }

        // Priority 2: Pon or Daiminkan
        if let Some((caller, act)) = pon_or_kan {
            self.mark_last_discard_called(discarder);
            self.any_call_made = true;
            for s in &mut self.seats {
                s.ippatsu_active = false;
            }
            match act {
                CallAction::Pon { meld } => {
                    self.apply_open_call_meld(caller, discarder, meld, tile);
                    self.seats[caller as usize].kuikae_forbidden_mask =
                        meld.kuikae_forbidden_mask(self.rules.kuikae_allowed);
                    self.phase = RoundPhase::AwaitingTurnAction {
                        seat: caller,
                        after_rinshan: false,
                        after_call: true,
                    };
                    return Ok(());
                }
                CallAction::Daiminkan { meld } => {
                    self.apply_open_call_meld(caller, discarder, meld, tile);
                    self.kans_by_seat[caller as usize] += 1;
                    self.pending_kandora += 1;
                    let rin = self
                        .wall
                        .draw_rinshan()
                        .ok_or_else(|| "Dead wall exhausted on Daiminkan".to_string())?;
                    let st = &mut self.seats[caller as usize];
                    let _ = st.hand.add_tile(rin);
                    st.last_draw = Some(rin);
                    self.phase = RoundPhase::AwaitingTurnAction {
                        seat: caller,
                        after_rinshan: true,
                        after_call: false,
                    };
                    return Ok(());
                }
                _ => {}
            }
        }

        // Priority 3: Chi
        if let Some((caller, meld)) = chi_call {
            self.mark_last_discard_called(discarder);
            self.any_call_made = true;
            for s in &mut self.seats {
                s.ippatsu_active = false;
            }
            self.apply_open_call_meld(caller, discarder, meld, tile);
            self.seats[caller as usize].kuikae_forbidden_mask =
                meld.kuikae_forbidden_mask(self.rules.kuikae_allowed);
            self.phase = RoundPhase::AwaitingTurnAction {
                seat: caller,
                after_rinshan: false,
                after_call: true,
            };
            return Ok(());
        }

        // Priority 4: All Pass -> check Suufon Renda (4P only: uninterrupted 4 identical winds on turn 1)
        if !self.rules.sanma
            && self.rules.abortive_draws
            && !self.any_call_made
            && self.seats.iter().all(|s| s.river.len() == 1)
        {
            let first_kind = self.seats[0].river[0].tile.kind;
            if is_wind(first_kind as usize)
                && self
                    .seats
                    .iter()
                    .all(|s| s.river[0].tile.kind == first_kind)
            {
                self.phase = RoundPhase::RoundOver {
                    outcome: RoundOutcome::AbortiveDraw {
                        kind: AbortiveDrawKind::SuufonRenda,
                    },
                };
                return Ok(());
            }
        }

        // Check exhaustive draw
        if self.wall.live_tiles_remaining() == 0 {
            let outcome = self.settle_exhaustive_draw();
            self.phase = RoundPhase::RoundOver { outcome };
            return Ok(());
        }

        // Advance to next active seat counter-clockwise and draw a live tile
        let next_seat = (discarder + 1) % n;
        let drawn = self
            .wall
            .draw_live()
            .ok_or_else(|| "Live wall unexpectedly empty".to_string())?;
        let st = &mut self.seats[next_seat as usize];
        let _ = st.hand.add_tile(drawn);
        st.last_draw = Some(drawn);
        st.temporary_furiten = false;
        self.phase = RoundPhase::AwaitingTurnAction {
            seat: next_seat,
            after_rinshan: false,
            after_call: false,
        };
        Ok(())
    }

    fn mark_last_discard_called(&mut self, discarder: u8) {
        let st = &mut self.seats[discarder as usize];
        if let Some(last) = st.river.last_mut() {
            last.was_called = true;
        }
        st.nagashi_eligible = false;
    }

    fn apply_open_call_meld(
        &mut self,
        caller: u8,
        discarder: u8,
        meld: CalledMeld,
        offered_tile: Tile,
    ) {
        let st = &mut self.seats[caller as usize];
        match meld {
            CalledMeld::Pon {
                tile, red_count, ..
            } => {
                let hand_reds = red_count.saturating_sub(u8::from(offered_tile.is_red));
                if hand_reds > 0 {
                    let _ = st.hand.remove_tile(Tile::new(tile, true));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                } else {
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                }
            }
            CalledMeld::Daiminkan {
                tile, red_count, ..
            } => {
                let hand_reds = red_count.saturating_sub(u8::from(offered_tile.is_red));
                if hand_reds > 0 {
                    let _ = st.hand.remove_tile(Tile::new(tile, true));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                } else {
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                    let _ = st.hand.remove_tile(Tile::normal(tile));
                }
            }
            CalledMeld::Chi {
                start,
                called_tile,
                red_mask,
            } => {
                for off in 0..3u8 {
                    let tk = start + off;
                    if tk == called_tile.kind {
                        continue;
                    }
                    let is_red = (red_mask & (1u8 << off)) != 0;
                    let _ = st.hand.remove_tile(Tile::new(tk, is_red));
                }
            }
            _ => {}
        }

        st.melds.push(meld);
        st.last_draw = None;

        // Track Pao (Responsibility Payment) for Daisangen (3rd dragon open meld) &
        // Daisuushii (4th wind open meld) only.
        if meld.is_triplet_or_kan() {
            let mk = meld.base_kind() as usize;
            if is_dragon(mk) {
                let dragon_melds = st
                    .melds
                    .iter()
                    .filter(|m| m.is_triplet_or_kan() && is_dragon(m.base_kind() as usize))
                    .count();
                if dragon_melds == 3 && st.pao_daisangen.is_none() {
                    st.pao_daisangen = Some(discarder);
                }
            } else if is_wind(mk) {
                let wind_melds = st
                    .melds
                    .iter()
                    .filter(|m| m.is_triplet_or_kan() && is_wind(m.base_kind() as usize))
                    .count();
                if wind_melds == 4 && st.pao_daisuushii.is_none() {
                    st.pao_daisuushii = Some(discarder);
                }
            }
        }
    }

    /// Settles exact zero-sum Tsumo point transfers (including 3P exact Tsumo-loss, Honba,
    /// Riichi sticks, and Pao).
    fn settle_tsumo_payments(
        &mut self,
        winner: u8,
        score: &ScoreResult,
        pao_seat: Option<u8>,
    ) -> [i32; 4] {
        let mut deltas = [0i32; 4];
        let n = self.player_count();
        let payers = (n - 1) as i32;
        let winner_rules = self.rules_for_seat(winner);
        let base = base_points_from_score(score, &winner_rules);
        let is_dealer = winner == self.dealer;
        let honba_bonus = (self.honba as i32) * (100 * payers);
        let riichi_bonus = (self.riichi_sticks as i32) * 1_000;

        if let Some(pao) = pao_seat {
            // Pao on Tsumo: responsible feeder pays the FULL Tsumo total + full Honba
            let full_pay = if is_dealer {
                (ceil_100(base * 2) as i32) * payers
            } else {
                (ceil_100(base * 2) as i32) + (ceil_100(base) as i32) * (payers - 1)
            } + honba_bonus;
            deltas[pao as usize] -= full_pay;
            deltas[winner as usize] += full_pay + riichi_bonus;
        } else if is_dealer {
            let each = (ceil_100(base * 2) as i32) + (self.honba as i32) * 100;
            for s in 0..n {
                if s != winner {
                    deltas[s as usize] -= each;
                    deltas[winner as usize] += each;
                }
            }
            deltas[winner as usize] += riichi_bonus;
        } else {
            let oya_pay = (ceil_100(base * 2) as i32) + (self.honba as i32) * 100;
            let ko_pay = (ceil_100(base) as i32) + (self.honba as i32) * 100;
            for s in 0..n {
                if s == winner {
                    continue;
                }
                let pay = if s == self.dealer { oya_pay } else { ko_pay };
                deltas[s as usize] -= pay;
                deltas[winner as usize] += pay;
            }
            deltas[winner as usize] += riichi_bonus;
        }

        for s in 0..(n as usize) {
            self.seats[s].score += deltas[s];
        }
        self.riichi_sticks = 0;
        deltas
    }

    /// Settles exact zero-sum Single/Double Ron payments (including Honba, Riichi sticks, and Pao).
    fn settle_ron_payments(&mut self, loser: u8, winners: &[RonWinner]) -> [i32; 4] {
        let mut deltas = [0i32; 4];
        let n = self.player_count() as usize;
        let honba_per_stick = if self.rules.sanma { 200 } else { 300 };
        let honba_bonus = (self.honba as i32) * honba_per_stick;
        let riichi_bonus = (self.riichi_sticks as i32) * 1_000;

        for (idx, rw) in winners.iter().enumerate() {
            let hand_pts = rw.score.points as i32;
            // On Double Ron, Honba & table Riichi sticks go to the closest winner counter-clockwise (`idx == 0`)
            let extra_honba = if idx == 0 { honba_bonus } else { 0 };
            let extra_riichi = if idx == 0 { riichi_bonus } else { 0 };

            if let Some(pao) = rw.pao_seat {
                if pao != loser {
                    // Pao on Ron: 50/50 split of hand points; discarder pays Honba
                    let half = hand_pts / 2;
                    deltas[loser as usize] -= half + extra_honba;
                    deltas[pao as usize] -= hand_pts - half;
                    deltas[rw.seat as usize] += hand_pts + extra_honba + extra_riichi;
                    continue;
                }
            }
            deltas[loser as usize] -= hand_pts + extra_honba;
            deltas[rw.seat as usize] += hand_pts + extra_honba + extra_riichi;
        }

        for s in 0..n {
            self.seats[s].score += deltas[s];
        }
        self.riichi_sticks = 0;
        deltas
    }

    /// Settles exhaustive draw (Nagashi Mangan when enabled & qualified, otherwise Noten Bappu).
    fn settle_exhaustive_draw(&mut self) -> RoundOutcome {
        let n = self.player_count() as usize;
        let mut tenpai_seats = [false; 4];
        let mut nagashi_seats = [false; 4];

        for s in 0..n {
            let locked = self.seats[s].melds.len() as u8;
            if shanten_with_melds(&self.seats[s].hand.counts, locked) == 0 {
                tenpai_seats[s] = true;
            }
            if self.rules.nagashi_mangan
                && self.seats[s].nagashi_eligible
                && !self.seats[s].river.is_empty()
            {
                nagashi_seats[s] = true;
            }
        }

        let mut deltas = [0i32; 4];
        if nagashi_seats[..n].iter().any(|&b| b) {
            // Nagashi Mangan pays as Mangan Tsumo (overrides Noten Bappu; Riichi sticks remain on table)
            for (s, &is_nagashi) in nagashi_seats[..n].iter().enumerate() {
                if !is_nagashi {
                    continue;
                }
                if s as u8 == self.dealer {
                    for o in 0..n {
                        if o != s {
                            deltas[o] -= 4_000;
                            deltas[s] += 4_000;
                        }
                    }
                } else {
                    for o in 0..n {
                        if o == s {
                            continue;
                        }
                        let pay = if o as u8 == self.dealer { 4_000 } else { 2_000 };
                        deltas[o] -= pay;
                        deltas[s] += pay;
                    }
                }
            }
        } else {
            let tenpai_cnt = tenpai_seats[..n].iter().filter(|&&b| b).count();
            let pool = if self.rules.sanma {
                self.rules.sanma_noten_bappu
            } else {
                3_000
            };
            if tenpai_cnt > 0 && tenpai_cnt < n && pool > 0 {
                let win_share = pool / (tenpai_cnt as i32);
                let lose_share = pool / ((n - tenpai_cnt) as i32);
                for s in 0..n {
                    if tenpai_seats[s] {
                        deltas[s] += win_share;
                    } else {
                        deltas[s] -= lose_share;
                    }
                }
            }
        }

        for s in 0..n {
            self.seats[s].score += deltas[s];
        }
        RoundOutcome::ExhaustiveDraw {
            tenpai_seats,
            nagashi_seats,
            point_deltas: deltas,
        }
    }

    /// Counts total physical tiles held across wall (remaining live + dead) + all active hands +
    /// melds + extracted Kita tiles + uncalled river discards (invariant = 136 in 4P, 108 in 3P).
    pub fn total_accounted_tiles(&self) -> usize {
        let n = self.player_count() as usize;
        let mut total = 0usize;
        // Remaining live wall
        total += self.wall.live_tiles_remaining();
        // Remaining dead wall (always 14 tiles: Rinshan/Kita draws shift the dead-wall boundary left by 1)
        total += DEAD_WALL_SIZE;
        // All active seats: closed hands + called melds + extracted Kita + uncalled river tiles
        for s in &self.seats[..n] {
            total += s.hand.total_tiles();
            for m in &s.melds {
                total += if m.is_kan() { 4 } else { 3 };
            }
            total += s.kita_tiles.len();
            total += s.river.iter().filter(|rt| !rt.was_called).count();
        }
        total
    }

    /// Total points across all active seats plus table Riichi sticks (`riichi_sticks * 1000`).
    pub fn total_table_points(&self) -> i32 {
        let n = self.player_count() as usize;
        let seat_sum: i32 = self.seats[..n].iter().map(|s| s.score).sum();
        seat_sum + (self.riichi_sticks as i32) * 1_000
    }
}

#[inline]
fn has_legal_discard(hand: &HandCounts, kuikae_mask: u64) -> bool {
    (0..NUM_TILES).any(|k| hand.counts[k] > 0 && (kuikae_mask & (1u64 << k)) == 0)
}

/// Match length configuration for [`MatchState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchLength {
    /// East-only match (`Tonpuu` — E1..E4 in 4P / E1..E3 in 3P, optional South sudden death).
    EastOnly,
    /// Full Hanchan (`E1..E4`/`S1..S4` in 4P, `E1..E3`/`S1..S3` in 3P, optional West sudden death `Shaa-nyuu`).
    Hanchan,
}

/// Full 4-player / 3-player (Sanma) match progression managing rounds, dealer `renchan`,
/// `honba`, `tobi`, `Shaa-nyuu`, and final placement ranking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchState {
    pub length: MatchLength,
    pub rules: Rules,
    pub round_wind: Wind,
    pub kyoku: u8,
    pub dealer: u8,
    pub honba: u8,
    pub riichi_sticks: u8,
    pub scores: [i32; 4],
    pub round_number: u32,
    pub base_seed: u64,
    pub match_over: bool,
    pub round: RoundState,
}

impl MatchState {
    /// Starts a new 4-player or 3-player (Sanma) match at East 1 using `rules.starting_score()`.
    pub fn new(length: MatchLength, rules: Rules, base_seed: u64) -> Self {
        Self::new_with_config(
            length,
            rules,
            base_seed,
            MatchStartConfig {
                round_wind: Wind::East,
                kyoku: 0,
                honba: 0,
                riichi_sticks: 0,
                scores: None,
                simulate_scores: false,
            },
        )
    }

    /// Starts a new 4-player or 3-player match at a custom starting wind/kyoku, optional custom
    /// scores, or fast Houou-calibrated simulated preceding-round scores.
    pub fn new_with_config(
        length: MatchLength,
        rules: Rules,
        base_seed: u64,
        config: MatchStartConfig,
    ) -> Self {
        let n = rules.player_count() as usize;
        let kyoku = config.kyoku % (n as u8);
        let dealer = kyoku;
        let start_pts = rules.starting_score();
        let (scores, honba, riichi_sticks) = if let Some(mut custom_sc) = config.scores {
            if n == 3 {
                custom_sc[3] = 0;
            }
            (custom_sc, config.honba, config.riichi_sticks)
        } else if config.simulate_scores {
            let sim = simulate_preceding_rounds(
                config.round_wind,
                kyoku,
                rules,
                base_seed.wrapping_mul(0x517C_C1B7_2722_0A95),
            );
            (sim.scores, sim.honba, sim.riichi_sticks)
        } else {
            let mut sc = [0i32; 4];
            for v in sc.iter_mut().take(n) {
                *v = start_pts;
            }
            (sc, config.honba, config.riichi_sticks)
        };
        let wall = Wall136::from_seed_for(base_seed, &rules);
        let round = RoundState::new(
            config.round_wind,
            kyoku,
            dealer,
            honba,
            riichi_sticks,
            scores,
            rules,
            wall,
        );
        Self {
            length,
            rules,
            round_wind: config.round_wind,
            kyoku,
            dealer,
            honba,
            riichi_sticks,
            scores,
            round_number: 1,
            base_seed,
            match_over: false,
            round,
        }
    }

    /// Advances the match after `self.round` finishes (`RoundPhase::RoundOver`), returning `true`
    /// if a new round was started or `false` if the match has concluded.
    pub fn advance_after_round(&mut self) -> Result<bool, String> {
        let outcome = match &self.round.phase {
            RoundPhase::RoundOver { outcome } => outcome.clone(),
            _ => return Err("Cannot advance match before current round ends".to_string()),
        };

        let n = self.rules.player_count();
        let n_usize = n as usize;
        let last_kyoku = n - 1;
        let target_return = self.rules.return_score();

        for s in 0..n_usize {
            self.scores[s] = self.round.seats[s].score;
        }
        self.riichi_sticks = self.round.riichi_sticks;

        // 1. Tobi (bust below 0) immediately ends the match
        if self.scores[..n_usize].iter().any(|&sc| sc < 0) {
            self.finish_match();
            return Ok(false);
        }

        let (dealer_renchan, increment_honba) = match &outcome {
            RoundOutcome::Tsumo { winner, .. } => (*winner == self.dealer, *winner == self.dealer),
            RoundOutcome::Ron { winners, .. } => {
                let d_won = winners.iter().any(|w| w.seat == self.dealer);
                (d_won, d_won)
            }
            RoundOutcome::ExhaustiveDraw { tenpai_seats, .. } => {
                (tenpai_seats[self.dealer as usize], true)
            }
            RoundOutcome::AbortiveDraw { .. } => (true, true),
        };

        let is_final_regular_round = match self.length {
            MatchLength::EastOnly => {
                matches!(self.round_wind, Wind::East) && self.kyoku == last_kyoku
            }
            MatchLength::Hanchan => {
                matches!(self.round_wind, Wind::South) && self.kyoku == last_kyoku
            }
        };
        let is_sudden_death = match self.length {
            MatchLength::EastOnly => matches!(self.round_wind, Wind::South),
            MatchLength::Hanchan => matches!(self.round_wind, Wind::West),
        };
        let max_score = self.scores[..n_usize].iter().copied().max().unwrap_or(0);
        let dealer_is_sole_first = self.ranks()[self.dealer as usize] == 1
            && self.scores[self.dealer as usize] >= target_return;

        // 2. All-Last Agari-yame / Tenpai-yame (dealer in 1st with >= target_return ends match on win/tenpai)
        if (is_final_regular_round || is_sudden_death)
            && dealer_renchan
            && !matches!(outcome, RoundOutcome::AbortiveDraw { .. })
            && dealer_is_sole_first
        {
            self.finish_match();
            return Ok(false);
        }

        // 3. Sudden death (`Shaa-nyuu` / South in East-Only) ends immediately once anyone reaches >= target_return
        if is_sudden_death && max_score >= target_return {
            self.finish_match();
            return Ok(false);
        }

        // 4. Advance honba / dealer / round wind
        if increment_honba {
            self.honba = self.honba.saturating_add(1);
        } else {
            self.honba = 0;
        }

        if !dealer_renchan {
            if self.kyoku < last_kyoku {
                self.kyoku += 1;
                self.dealer = self.kyoku;
            } else {
                // Finished final kyoku of current wind
                if is_sudden_death {
                    self.finish_match();
                    return Ok(false);
                }
                if is_final_regular_round && max_score >= target_return {
                    self.finish_match();
                    return Ok(false);
                }
                // Enter next wind (East -> South, or South -> West sudden death)
                self.round_wind = match self.round_wind {
                    Wind::East => Wind::South,
                    Wind::South => Wind::West,
                    _ => {
                        self.finish_match();
                        return Ok(false);
                    }
                };
                self.kyoku = 0;
                self.dealer = 0;
            }
        }

        self.round_number += 1;
        // Derive deterministic next-round wall seed via splitmix64 mixing
        let next_seed = splitmix64(self.base_seed.wrapping_add(self.round_number as u64));
        let next_wall = Wall136::from_seed_for(next_seed, &self.rules);
        self.round = RoundState::new(
            self.round_wind,
            self.kyoku,
            self.dealer,
            self.honba,
            self.riichi_sticks,
            self.scores,
            self.rules,
            next_wall,
        );
        Ok(true)
    }

    fn finish_match(&mut self) {
        // Award any leftover table Riichi sticks to 1st place (standard Tenhou / Mahjong Soul rule)
        if self.riichi_sticks > 0 {
            let ranks = self.ranks();
            let n = self.rules.player_count() as usize;
            if let Some(first_seat) = ranks[..n].iter().position(|&r| r == 1) {
                self.scores[first_seat] += (self.riichi_sticks as i32) * 1_000;
                self.round.seats[first_seat].score = self.scores[first_seat];
                self.riichi_sticks = 0;
                self.round.riichi_sticks = 0;
            }
        }
        self.match_over = true;
    }

    /// Returns 1-based placement (`1..=N`) for active seats `0..N` (ties broken by starting seat;
    /// inactive seat 3 in 3P receives rank `4`).
    pub fn ranks(&self) -> [u8; 4] {
        let n = self.rules.player_count() as usize;
        let mut order: Vec<usize> = (0..n).collect();
        order.sort_by(|&a, &b| self.scores[b].cmp(&self.scores[a]).then_with(|| a.cmp(&b)));
        let mut out = [4u8; 4];
        for (rank_idx, &seat) in order.iter().enumerate() {
            out[seat] = (rank_idx + 1) as u8;
        }
        out
    }
}

#[inline]
const fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    // Keep within JS Number.MAX_SAFE_INTEGER (53 bits) for lossless WASM/JSON roundtrips
    (x ^ (x >> 31)) & 0x001F_FFFF_FFFF_FFFF
}

/// Helper to build a [`TableSafetyContext`] for `seat` from a [`RoundState`] and pre-collected
/// `opponents` slice.
pub fn build_safety_context<'a>(
    round: &'a RoundState,
    seat: u8,
    opponents: &'a [OpponentPublicState],
    dora_indicators: &'a [u8],
    rules: &'a Rules,
) -> TableSafetyContext<'a> {
    let (visible_counts, table_visible_counts, _) = round.visibility_for_seat(seat);
    TableSafetyContext {
        turn: round.current_turn(),
        self_is_dealer: seat == round.dealer,
        visible_counts,
        table_visible_counts,
        dora_indicators,
        opponents,
        rules,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_wall136_dealing_and_tile_conservation() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(42, rules.akadora);
        assert_eq!(wall.tiles.len(), 136);
        assert_eq!(wall.live_tiles_remaining(), 70);
        let round = RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);
        assert_eq!(round.total_accounted_tiles(), 136);
        assert_eq!(round.total_table_points(), 100_000);
        assert_eq!(round.seats[0].hand.total_tiles(), 14);
        assert_eq!(round.seats[1].hand.total_tiles(), 13);
        assert_eq!(round.seats[2].hand.total_tiles(), 13);
        assert_eq!(round.seats[3].hand.total_tiles(), 13);
    }

    #[test]
    fn test_call_priority_ron_beats_pon_and_chi_and_cancels_pending_riichi() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(7, true);
        let mut round =
            RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);

        // Seat 0 (dealer) discards 5m with pending Riichi
        round.seats[0].hand = HandCounts::from_mpsz("123m456p789s234m55m").unwrap();
        round.seats[0].last_draw = Some(Tile::normal(4)); // 5m
                                                          // Seat 1 (Shimocha) can Chi 5m (holds 34m)
        round.seats[1].hand = HandCounts::from_mpsz("34m111p222s333p99s").unwrap();
        // Seat 2 (Toimen) can Ron 5m with Tanyao! (234m 46m 345p 678s 22p -> wins on 5m kanchan)
        round.seats[2].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();

        round
            .apply_turn_action(
                0,
                TurnAction::Discard {
                    tile: Tile::normal(4),
                    declare_riichi: true,
                },
            )
            .unwrap();

        let legal1 = round.legal_call_actions(1);
        let chi_act = legal1
            .iter()
            .copied()
            .find(|a| matches!(a, CallAction::Chi { .. }))
            .expect("Seat 1 must be able to Chi 5m");
        let legal2 = round.legal_call_actions(2);
        assert!(legal2.contains(&CallAction::Ron));

        round
            .resolve_calls([CallAction::Pass, chi_act, CallAction::Ron, CallAction::Pass])
            .unwrap();

        match &round.phase {
            RoundPhase::RoundOver {
                outcome:
                    RoundOutcome::Ron {
                        loser,
                        winners,
                        point_deltas,
                    },
            } => {
                assert_eq!(*loser, 0);
                assert_eq!(winners.len(), 1);
                assert_eq!(winners[0].seat, 2);
                // Seat 0's pending Riichi stick must NOT have been deducted!
                assert_eq!(round.riichi_sticks, 0);
                assert_eq!(round.total_table_points(), 100_000);
                assert_eq!(point_deltas.iter().sum::<i32>(), 0);
            }
            other => panic!("Expected Ron outcome, got {:?}", other),
        }
    }

    #[test]
    fn test_double_ron_and_sanchahou_abortive_draw() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(99, true);
        let mut round = RoundState::new(
            Wind::East,
            0,
            0,
            1, // 1 honba (300 pts)
            1, // 1 table riichi stick (1000 pts)
            [24_000, 25_000, 25_000, 25_000],
            rules,
            wall,
        );

        // Seat 0 discards 5m (4); Seats 1 and 2 both Ron with Tanyao!
        round.seats[0].hand = HandCounts::from_mpsz("123m456p789s234m55m").unwrap();
        round.seats[1].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();
        round.seats[2].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();

        round
            .apply_turn_action(
                0,
                TurnAction::Discard {
                    tile: Tile::normal(4),
                    declare_riichi: false,
                },
            )
            .unwrap();
        round
            .resolve_calls([
                CallAction::Pass,
                CallAction::Ron,
                CallAction::Ron,
                CallAction::Pass,
            ])
            .unwrap();

        match &round.phase {
            RoundPhase::RoundOver {
                outcome:
                    RoundOutcome::Ron {
                        winners,
                        point_deltas,
                        ..
                    },
            } => {
                assert_eq!(winners.len(), 2);
                assert_eq!(winners[0].seat, 1);
                assert_eq!(winners[1].seat, 2);
                // Closest winner (Seat 1) gets honba + riichi stick, so delta[1] > delta[2]
                assert!(point_deltas[1] > point_deltas[2]);
                assert_eq!(round.total_table_points(), 100_000);
            }
            other => panic!("Expected Double Ron, got {:?}", other),
        }

        // Now test Triple Ron -> Sanchahou abortive draw
        let wall2 = Wall136::from_seed(99, true);
        let mut r3 = RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall2);
        r3.seats[0].hand = HandCounts::from_mpsz("123m456p789s234m55m").unwrap();
        r3.seats[1].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();
        r3.seats[2].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();
        r3.seats[3].hand = HandCounts::from_mpsz("23446m34522p678s").unwrap();
        r3.apply_turn_action(
            0,
            TurnAction::Discard {
                tile: Tile::normal(4),
                declare_riichi: false,
            },
        )
        .unwrap();
        r3.resolve_calls([
            CallAction::Pass,
            CallAction::Ron,
            CallAction::Ron,
            CallAction::Ron,
        ])
        .unwrap();
        assert!(matches!(
            r3.phase,
            RoundPhase::RoundOver {
                outcome: RoundOutcome::AbortiveDraw {
                    kind: AbortiveDrawKind::Sanchahou
                }
            }
        ));
    }

    #[test]
    fn test_pao_daisangen_tsumo_full_liability() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(11, true);
        let mut round =
            RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);

        // Seat 1 (non-dealer) already has 3 dragon open melds, with Seat 3 recorded as Pao feeder,
        // and Tsumos on 5m completing 456m + 88p -> Daisangen Yakuman (32,000 paid 100% by Seat 3!)
        round.seats[1].melds = vec![
            CalledMeld::Pon {
                tile: 31,
                from: CallFrom::Kamicha,
                red_count: 0,
            },
            CalledMeld::Pon {
                tile: 32,
                from: CallFrom::Toimen,
                red_count: 0,
            },
            CalledMeld::Pon {
                tile: 33,
                from: CallFrom::Shimocha,
                red_count: 0,
            },
        ];
        round.seats[1].pao_daisangen = Some(3);
        round.seats[1].hand = HandCounts::from_mpsz("456m88p").unwrap();
        round.seats[1].last_draw = Some(Tile::normal(4)); // 5m
        round.phase = RoundPhase::AwaitingTurnAction {
            seat: 1,
            after_rinshan: false,
            after_call: false,
        };

        round.apply_turn_action(1, TurnAction::Tsumo).unwrap();
        match &round.phase {
            RoundPhase::RoundOver {
                outcome:
                    RoundOutcome::Tsumo {
                        winner,
                        point_deltas,
                        pao_seat,
                        ..
                    },
            } => {
                assert_eq!(*winner, 1);
                assert_eq!(*pao_seat, Some(3));
                assert_eq!(*point_deltas, [0, 32_000, 0, -32_000]);
                assert_eq!(round.total_table_points(), 100_000);
            }
            other => panic!("Expected Daisangen Pao Tsumo, got {:?}", other),
        }
    }

    #[test]
    fn test_round_over_serde_schema_matches_typescript_contract() {
        let rules = Rules::mahjong_soul();
        let mut ms = MatchState::new(MatchLength::EastOnly, rules, 12345);
        // Set Seat 0 up for an immediate Tsumo (Menzen Tsumo Pinfu)
        ms.round.seats[0].hand = HandCounts::from_mpsz("123m456p789s234m55p").unwrap();
        ms.round.seats[0].last_draw = Some(Tile::normal(3)); // 4m
        ms.round.apply_turn_action(0, TurnAction::Tsumo).unwrap();

        let json_val = serde_json::to_value(&ms).expect("Serialize MatchState after Tsumo");
        let phase = &json_val["round"]["phase"];
        assert_eq!(phase["phase"], "round_over");
        assert_eq!(phase["outcome"]["type"], "tsumo");
        assert_eq!(phase["outcome"]["winner"], 0);
        assert!(phase["outcome"]["score"]["points"].as_u64().unwrap() > 0);
        assert!(phase["outcome"]["point_deltas"].is_array());

        // Round-trip deserialize back into MatchState and advance to Round 2!
        let mut decoded: MatchState =
            serde_json::from_value(json_val).expect("Deserialize MatchState after Tsumo");
        assert!(decoded.advance_after_round().unwrap());
        assert_eq!(decoded.round_number, 2);
        assert!(decoded.round.wall.seed <= 0x001F_FFFF_FFFF_FFFF);
    }

    #[test]
    fn test_sanma_3p_wall_kita_chankan_and_tsumo_loss() {
        let mut rules = Rules::mahjong_soul();
        rules.sanma = true;
        rules.sanma_kita = true;
        rules.sanma_kita_chankan = true;

        let ms = MatchState::new(MatchLength::EastOnly, rules, 777);
        assert_eq!(ms.round.wall.tiles.len(), WALL_SIZE_3P);
        // 55 live tiles initially minus dealer's 1st starting draw = 54
        assert_eq!(ms.round.wall.live_tiles_remaining(), 54);
        assert_eq!(ms.round.total_accounted_tiles(), WALL_SIZE_3P);
        assert_eq!(ms.round.total_table_points(), 3 * STARTING_SCORE_3P);
        assert_eq!(ms.round.seats[0].hand.total_tiles(), 14);
        assert_eq!(ms.round.seats[1].hand.total_tiles(), 13);
        assert_eq!(ms.round.seats[2].hand.total_tiles(), 13);
        assert_eq!(ms.round.seats[3].hand.total_tiles(), 0);

        // Verify Kita extraction + Chankan Ron when Seat 1 waits on North (4z)
        let mut r = ms.round.clone();
        r.seats[0].hand = HandCounts::from_mpsz("111m234p567s889p4z4z").unwrap();
        r.seats[0].last_draw = Some(Tile::normal(TILE_NORTH as u8));
        // Seat 1 has 111m 234p 567s 999p 4z -> tanki wait on 4z (scores Chankan + 1+ han!)
        r.seats[1].hand = HandCounts::from_mpsz("111m234p567s999p4z").unwrap();
        r.seats[2].hand = HandCounts::from_mpsz("119m123456789p1s").unwrap();
        assert!(r.legal_turn_actions(0).contains(&TurnAction::Kita));

        r.apply_turn_action(0, TurnAction::Kita).unwrap();
        assert!(matches!(
            r.phase,
            RoundPhase::AwaitingCalls {
                is_chankan: true,
                chankan_is_kita: true,
                ..
            }
        ));
        assert!(r.legal_call_actions(1).contains(&CallAction::Ron));
        r.resolve_calls([
            CallAction::Pass,
            CallAction::Ron,
            CallAction::Pass,
            CallAction::Pass,
        ])
        .unwrap();
        assert!(matches!(
            r.phase,
            RoundPhase::RoundOver {
                outcome: RoundOutcome::Ron { loser: 0, .. }
            }
        ));
        assert_eq!(r.total_table_points(), 3 * STARTING_SCORE_3P);

        // Verify 3P exact Tsumo loss (Non-dealer Mangan Tsumo pays 4,000 + 2,000 = 6,000, not 8,000)
        let mut r2 = ms.round.clone();
        // Fix dora indicator to East (27 -> South dora) so hand has 0 indicator dora (exact 5 han Mangan)
        r2.wall.tiles[WALL_SIZE_3P - 10] = Tile::normal(TILE_EAST as u8);
        r2.seats[1].hand = HandCounts::from_mpsz("111m234p567s888p22s").unwrap();
        r2.seats[1].last_draw = Some(Tile::normal(19)); // 2s
        r2.seats[1].kita_tiles = vec![
            Tile::normal(TILE_NORTH as u8),
            Tile::normal(TILE_NORTH as u8),
            Tile::normal(TILE_NORTH as u8),
            Tile::normal(TILE_NORTH as u8),
        ]; // Menzen Tsumo (1) + 4 Kita = 5 han Mangan
        r2.phase = RoundPhase::AwaitingTurnAction {
            seat: 1,
            after_rinshan: false,
            after_call: false,
        };
        r2.apply_turn_action(1, TurnAction::Tsumo).unwrap();
        match &r2.phase {
            RoundPhase::RoundOver {
                outcome: RoundOutcome::Tsumo { point_deltas, .. },
            } => {
                // Seat 0 (Dealer) pays 4,000; Seat 2 (Non-dealer) pays 2,000 -> Seat 1 wins +6,000!
                assert_eq!(*point_deltas, [-4_000, 6_000, -2_000, 0]);
                assert_eq!(r2.total_table_points(), 3 * STARTING_SCORE_3P);
            }
            other => panic!("Expected 3P Tsumo outcome, got {:?}", other),
        }
    }

    #[test]
    fn test_build_table_ev_options_jikaze_genbutsu_and_classic_isolation() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(55, true);
        let mut round =
            RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);

        // Seat 2 is West in East round -> West (29) is Seat 2's unique jikaze; Haku (31) is shared yakuhai
        let classic = round.build_table_ev_options(2, EvOptions::default());
        assert!(classic.table_ron_weights.is_none());
        assert_eq!(classic.table_cutoff_bonus, 0.0);
        assert_eq!(classic.table_renchan_bonus, 0.0);

        // Classic Solo must also suppress Dealer renchan bonus on Dealer seat 0
        let classic_dealer = round.build_table_ev_options(0, EvOptions::default());
        assert_eq!(classic_dealer.table_renchan_bonus, 0.0);

        let real_base = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        };
        let real = round.build_table_ev_options(2, real_base.clone());
        let w = real
            .table_ron_weights
            .expect("Realistic mode gets table weights");
        assert!(
            w[TILE_WEST] > w[31],
            "Unique jikaze Ron weight ({}) should exceed unseen shared dragon ({})",
            w[TILE_WEST],
            w[31]
        );
        assert_eq!(real.table_cutoff_bonus, 0.0);
        assert_eq!(
            real.table_renchan_bonus, 0.0,
            "Non-dealer must receive 0 renchan bonus"
        );

        // Dealer (Seat 0) in East 1 receives +1,000 renchan equity when seat adjustments are enabled
        let real_dealer = round.build_table_ev_options(0, real_base.clone());
        assert_eq!(real_dealer.table_renchan_bonus, 1_000.0);
        let no_seat_adj = round.build_table_ev_options(
            0,
            EvOptions {
                realistic_seat_adjustments: false,
                ..real_base.clone()
            },
        );
        assert_eq!(no_seat_adj.table_renchan_bonus, 0.0);

        // All-Last (South 4) sole 1st >= return_score triggers agari-yame (0 renchan bonus);
        // South 4 chasing from 2nd still retains +1,000 renchan equity.
        let mut all_last_lead = RoundState::new(
            Wind::South,
            3,
            3,
            0,
            0,
            [22_000, 22_000, 22_000, 34_000],
            rules,
            Wall136::from_seed(56, true),
        );
        assert_eq!(
            all_last_lead
                .build_table_ev_options(3, real_base.clone())
                .table_renchan_bonus,
            0.0,
            "All-Last Dealer leading >= return_score must suppress renchan (agari-yame)"
        );
        all_last_lead.seats[3].score = 24_000;
        all_last_lead.seats[0].score = 32_000;
        assert_eq!(
            all_last_lead
                .build_table_ev_options(3, real_base.clone())
                .table_renchan_bonus,
            1_000.0,
            "All-Last Dealer behind 1st must still receive +1,000 renchan equity"
        );

        // 3P Sanma Dealer receives +1,200 renchan equity
        let mut sanma_rules = Rules::mahjong_soul();
        sanma_rules.sanma = true;
        let sanma_round = RoundState::new(
            Wind::East,
            0,
            0,
            0,
            0,
            [STARTING_SCORE_3P, STARTING_SCORE_3P, STARTING_SCORE_3P, 0],
            sanma_rules,
            Wall136::from_seed(57, false),
        );
        assert_eq!(
            sanma_round
                .build_table_ev_options(0, real_base.clone())
                .table_renchan_bonus,
            1_200.0
        );

        // Now Seat 1 declares Riichi and discards 2m (kind 1) -> 2m becomes genbutsu to Seat 1
        round.seats[1].riichi_turn = Some(6);
        round.seats[1].river.push(RiverTile {
            tile: Tile::normal(1),
            is_tedashi: true,
            is_riichi: true,
            was_called: false,
        });
        let real_vs_riichi = round.build_table_ev_options(2, real_base);
        let w_riichi = real_vs_riichi.table_ron_weights.unwrap();
        assert!(
            w_riichi[1] > 1.35,
            "Genbutsu to active Riichi should receive >1.35x Ron weight, got {}",
            w_riichi[1]
        );
        assert!(
            w_riichi[1] > w_riichi[4],
            "Genbutsu 2m ({}) should beat non-genbutsu middle 5m ({}) against active Riichi",
            w_riichi[1],
            w_riichi[4]
        );
        assert!(real_vs_riichi.table_cutoff_bonus >= 0.04);

        // Toggling realistic_ron / realistic_cutoff off suppresses the respective table adjustments
        // while preserving user-selected solver flags (max_ev_shanten, allow_tegawari, cache cap).
        let custom_base = EvOptions {
            ev_model: EvModel::Realistic4p,
            max_ev_shanten: 3,
            allow_tegawari: true,
            max_cache_states: 300_000,
            realistic_ron: false,
            realistic_cutoff: false,
            ..EvOptions::default()
        };
        let custom_out = round.build_table_ev_options(2, custom_base);
        assert!(custom_out.table_ron_weights.is_none());
        assert_eq!(custom_out.table_cutoff_bonus, 0.0);
        assert_eq!(custom_out.max_ev_shanten, 3);
        assert!(custom_out.allow_tegawari);
        assert_eq!(custom_out.max_cache_states, 300_000);
    }

    #[test]
    fn test_simulate_preceding_rounds_conservation_4p_and_3p() {
        for sanma in [false, true] {
            let mut rules = Rules::mahjong_soul();
            rules.sanma = sanma;
            let n = rules.player_count() as usize;
            let expected_total = (n as i32) * rules.starting_score();

            // East 1 always returns unmodified starting scores
            let e1 = simulate_preceding_rounds(Wind::East, 0, rules, 42);
            assert_eq!(e1.rounds_simulated, 0);
            assert_eq!(e1.honba, 0);
            assert_eq!(e1.riichi_sticks, 0);
            assert!(e1.scores[..n].iter().all(|&s| s == rules.starting_score()));

            let mut saw_score_spread = false;
            for seed in 1..=250u64 {
                let target_w = if seed % 2 == 0 {
                    Wind::South
                } else {
                    Wind::East
                };
                let target_k =
                    ((seed % (n as u64)) as u8).max(if target_w == Wind::East { 1 } else { 0 });
                let sim = simulate_preceding_rounds(target_w, target_k, rules, seed);
                let total =
                    sim.scores[..n].iter().sum::<i32>() + (sim.riichi_sticks as i32) * 1_000;
                assert_eq!(
                    total, expected_total,
                    "sanma={} seed={} violated point conservation",
                    sanma, seed
                );
                assert!(
                    sim.scores[..n].iter().all(|&s| s >= 0),
                    "sanma={} seed={} produced pre-busted seat: {:?}",
                    sanma,
                    seed,
                    sim.scores
                );
                if sim.scores[..n].iter().any(|&s| s != rules.starting_score()) {
                    saw_score_spread = true;
                }
            }
            assert!(
                saw_score_spread,
                "sanma={} should vary scores past East 1",
                sanma
            );
        }
    }

    #[test]
    fn test_from_custom_table_conservation_melds_riichi_and_call_window() {
        let rules = Rules::mahjong_soul();
        // 4P mid-game: Seat 0 has 1 Pon (Chun 33) -> 11 closed tiles; Seat 1 declared Riichi; Seat 2 had 1 called discard
        let seat0_hand = vec![
            Tile::normal(0),
            Tile::normal(1),
            Tile::normal(2),
            Tile::normal(11),
            Tile::normal(12),
            Tile::new(13, true),
            Tile::normal(19),
            Tile::normal(20),
            Tile::normal(21),
            Tile::normal(27),
            Tile::normal(27),
        ];
        let spec = CustomTableSpec {
            rules,
            round_wind: Wind::South,
            kyoku: 1,
            honba: 2,
            riichi_sticks: 1,
            active_seat: 0,
            dora_indicators: vec![Tile::normal(14)],
            seats: vec![
                CustomSeatSpec {
                    hand: Some(seat0_hand),
                    melds: vec![CalledMeld::Pon {
                        tile: 33,
                        from: CallFrom::Toimen,
                        red_count: 0,
                    }],
                    river: vec![RiverTile {
                        tile: Tile::normal(8),
                        is_tedashi: true,
                        is_riichi: false,
                        was_called: false,
                    }],
                    kita_count: 0,
                    score: 28_000,
                },
                CustomSeatSpec {
                    hand: None, // auto-dealt from unseen wall
                    melds: vec![],
                    river: vec![
                        RiverTile {
                            tile: Tile::normal(29),
                            is_tedashi: false,
                            is_riichi: true,
                            was_called: false,
                        },
                        RiverTile {
                            tile: Tile::normal(28),
                            is_tedashi: false,
                            is_riichi: false,
                            was_called: false,
                        },
                    ],
                    kita_count: 0,
                    score: 24_000,
                },
                CustomSeatSpec {
                    hand: None,
                    melds: vec![],
                    river: vec![RiverTile {
                        tile: Tile::normal(33),
                        is_tedashi: true,
                        is_riichi: false,
                        was_called: true, // ghost discard already inside Seat 0's Pon
                    }],
                    kita_count: 0,
                    score: 23_000,
                },
                CustomSeatSpec {
                    hand: None,
                    melds: vec![],
                    river: vec![],
                    kita_count: 0,
                    score: 24_000,
                },
            ],
            call_window_discarder: None,
        };
        let round = RoundState::from_custom_table(spec.clone(), 999)
            .expect("valid 4P custom table should construct cleanly");
        assert_eq!(round.wall.tiles.len(), WALL_SIZE_4P);
        // Verify strict physical tile multiplicity in wall (every tile kind appears exactly 4 times)
        let mut counts = [0u8; NUM_TILES];
        for t in &round.wall.tiles {
            counts[t.kind as usize] += 1;
        }
        assert!(counts.iter().all(|&c| c == 4));
        assert!(round.seats[1].is_riichi());
        assert_eq!(round.seats[1].riichi_turn, Some(1));
        assert_ne!(round.seats[1].post_riichi_passed_mask & (1u64 << 28), 0);
        // Live tiles = 136 - 14 dead - 53 (4 hands incl 14th) - 3 uncalled rivers = 66
        assert_eq!(round.wall.live_tiles_remaining(), 66);

        // Call-window variant: Seat 0 has 10 closed tiles (+1 Pon = 13), responding to Seat 1's last discard (28)
        let mut cw_spec = spec;
        cw_spec.seats[0].hand.as_mut().unwrap().pop();
        cw_spec.call_window_discarder = Some(1);
        let cw_round = RoundState::from_custom_table(cw_spec, 1001)
            .expect("valid call-window custom table should construct");
        assert!(matches!(
            cw_round.phase,
            RoundPhase::AwaitingCalls {
                discarder: 1,
                tile,
                ..
            } if tile.kind == 28
        ));

        // Invalid over-used tile (5 copies of 1m) must be rejected cleanly
        let mut bad_rules = Rules::mahjong_soul();
        bad_rules.sanma = false;
        let bad_spec = CustomTableSpec {
            rules: bad_rules,
            round_wind: Wind::East,
            kyoku: 0,
            honba: 0,
            riichi_sticks: 0,
            active_seat: 0,
            dora_indicators: vec![Tile::normal(0)],
            seats: vec![
                CustomSeatSpec {
                    hand: Some(vec![
                        Tile::normal(0),
                        Tile::normal(0),
                        Tile::normal(0),
                        Tile::normal(0),
                        Tile::normal(1),
                        Tile::normal(2),
                        Tile::normal(3),
                        Tile::normal(4),
                        Tile::normal(5),
                        Tile::normal(6),
                        Tile::normal(7),
                        Tile::normal(8),
                        Tile::normal(9),
                        Tile::normal(10),
                    ]),
                    melds: vec![],
                    river: vec![],
                    kita_count: 0,
                    score: 25_000,
                },
                CustomSeatSpec {
                    hand: None,
                    melds: vec![],
                    river: vec![],
                    kita_count: 0,
                    score: 25_000,
                },
                CustomSeatSpec {
                    hand: None,
                    melds: vec![],
                    river: vec![],
                    kita_count: 0,
                    score: 25_000,
                },
                CustomSeatSpec {
                    hand: None,
                    melds: vec![],
                    river: vec![],
                    kita_count: 0,
                    score: 25_000,
                },
            ],
            call_window_discarder: None,
        };
        assert!(RoundState::from_custom_table(bad_spec, 7).is_err());
    }
}
