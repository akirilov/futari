//! Deterministic, serializable 4-player Riichi Mahjong game & match state machine.
//!
//! Responsibilities & invariants:
//! - Conserves all 136 tiles strictly across `Wall136`, all 4 seats' closed hands, called melds,
//!   and discard rivers at every step.
//! - Conserves total table points strictly (`sum(seat.score) + riichi_sticks * 1000 == 100_000`
//!   for standard 25,000-starting matches) across Tsumo, single/double Ron, Pao, noten bappu,
//!   Nagashi Mangan, and Riichi declarations.
//! - Enforces exact Mahjong Soul / Tenhou 4P rules: `Ron > Pon/Daiminkan > Chii` call priority,
//!   double Ron vs. head-bump (`atamahane`), temporary & permanent Riichi furiten, `kuikae`
//!   swap-calling restrictions, Kan dora timing (Ankan immediate, Daiminkan/Kakan after discard),
//!   Chankan (robbing Kakan, plus Kokushi robbing Ankan), Pao for Daisangen & Daisuushii,
//!   all 5 standard abortive draws, Nagashi Mangan, dealer `renchan`, `tobi`, `Shaa-nyuu`,
//!   and All-Last `agari-yame` / `tenpai-yame`.

use crate::ev::{enumerate_legal_calls, is_tenpai_furiten_with_melds};
use crate::meld::{CallFrom, CalledMeld};
use crate::rules::{Rules, Wind};
use crate::safety::{OpponentPublicState, RiverDiscard, TableSafetyContext};
use crate::scoring::{
    count_dora_for_with_melds, is_valid_riichi_ankan, score_hand_counts_with_melds, ScoreResult,
    WinContext, Yaku,
};
use crate::shanten::shanten_with_melds;
use crate::tile::{
    is_dragon, is_terminal_or_honor, is_wind, kind_akadora_bit, HandCounts, Tile, NUM_TILES,
    TILE_5M, TILE_5P, TILE_5S,
};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::SeedableRng;
use serde::{Deserialize, Serialize};

/// Total tiles in a standard 4-player Riichi Mahjong wall.
pub const WALL_SIZE_4P: usize = 136;
/// Dead wall always reserves 14 tiles (4 Rinshan + 5 Dora indicators + 5 Uradora indicators).
pub const DEAD_WALL_SIZE: usize = 14;
/// Standard 4-player starting score per seat (100,000 total across 4 seats).
pub const STARTING_SCORE_4P: i32 = 25_000;
/// Target return score for ending a match without West sudden death (`Shaa-nyuu`).
pub const TARGET_RETURN_SCORE_4P: i32 = 30_000;

/// Full 136-tile deterministic wall (`52` dealt + `70` live + `14` dead wall).
///
/// Layout:
/// - `tiles[0..52]`: initial 13-tile hands for seats `0..4`.
/// - `tiles[52..122 - dead_wall_draws]`: live wall draws (`live_cursor` advances forward).
/// - `tiles[122..126]`: 4 Rinshan replacement draws (`dead_wall_draws` in `0..=4`).
/// - `tiles[126..131]`: up to 5 Dora indicators (`dora_count` in `1..=5`).
/// - `tiles[131..136]`: up to 5 Uradora indicators (`dora_count` in `1..=5`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wall136 {
    pub tiles: Vec<Tile>,
    pub live_cursor: usize,
    pub dead_wall_draws: u8,
    pub dora_count: u8,
    pub seed: u64,
}

impl Wall136 {
    /// Builds and deterministically shuffles a 136-tile wall from `seed`.
    pub fn from_seed(seed: u64, akadora: bool) -> Self {
        let mut tiles = Vec::with_capacity(WALL_SIZE_4P);
        for k in 0..NUM_TILES {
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
            live_cursor: 52,
            dead_wall_draws: 0,
            dora_count: 1,
            seed,
        }
    }

    /// Constructs a wall from an explicit 136-tile sequence (used for exact log replay / branching).
    pub fn from_tiles(tiles: Vec<Tile>, seed: u64) -> Result<Self, String> {
        if tiles.len() != WALL_SIZE_4P {
            return Err(format!(
                "Wall136 requires exactly {} tiles, got {}",
                WALL_SIZE_4P,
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
        if counts.iter().any(|&c| c != 4) {
            return Err("Wall136 must contain exactly 4 copies of each tile kind".to_string());
        }
        Ok(Self {
            tiles,
            live_cursor: 52,
            dead_wall_draws: 0,
            dora_count: 1,
            seed,
        })
    }

    /// Index of the exclusive end of the live wall (shifts left by 1 for each Kan drawn from dead wall).
    #[inline]
    pub fn live_end(&self) -> usize {
        (WALL_SIZE_4P - DEAD_WALL_SIZE).saturating_sub(self.dead_wall_draws as usize)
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

    /// Draws the next Rinshan replacement tile from the dead wall (at most 4 per round).
    pub fn draw_rinshan(&mut self) -> Option<Tile> {
        if self.dead_wall_draws >= 4 {
            return None;
        }
        let idx = (WALL_SIZE_4P - DEAD_WALL_SIZE) + (self.dead_wall_draws as usize);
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
        let start = WALL_SIZE_4P - 10; // 126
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
        let start = WALL_SIZE_4P - 10;
        let n = (self.dora_count as usize).min(5);
        self.tiles.get(start..start + n).unwrap_or(&[])
    }

    /// Uradora indicator tile kinds matching `dora_count` (`1..=5`).
    pub fn uradora_indicators(&self) -> Vec<u8> {
        let start = WALL_SIZE_4P - 5; // 131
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
    },
    /// Round has ended with `RoundOutcome`.
    RoundOver { outcome: RoundOutcome },
}

/// Legal action taken by the active seat during `AwaitingTurnAction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TurnAction {
    Discard { tile: Tile, declare_riichi: bool },
    Tsumo,
    Ankan { kind: u8 },
    Kakan { kind: u8 },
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
const fn seat_wind_for(seat: u8, dealer: u8) -> Wind {
    match (seat + 4 - dealer) % 4 {
        0 => Wind::East,
        1 => Wind::South,
        2 => Wind::West,
        _ => Wind::North,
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
    /// Starts a new 4-player round using `wall`, dealing 13 tiles to each seat plus the dealer's
    /// 14th starting draw.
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
        let mut seats = [
            SeatState::new(0, scores[0]),
            SeatState::new(1, scores[1]),
            SeatState::new(2, scores[2]),
            SeatState::new(3, scores[3]),
        ];
        // Deal 13 tiles to each seat from `wall.tiles[0..52]`
        for (seat_idx, seat_state) in seats.iter_mut().enumerate() {
            let start = seat_idx * 13;
            for i in 0..13 {
                if let Some(&t) = wall.tiles.get(start + i) {
                    let _ = seat_state.hand.add_tile(t);
                }
            }
        }
        let d = (dealer % 4) as usize;
        if let Some(first_draw) = wall.draw_live() {
            let _ = seats[d].hand.add_tile(first_draw);
            seats[d].last_draw = Some(first_draw);
        }
        Self {
            round_wind,
            kyoku: kyoku % 4,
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

    /// Returns a seat-specific copy of `self.rules` with `round_wind` and `seat_wind` populated.
    #[inline]
    pub fn rules_for_seat(&self, seat: u8) -> Rules {
        let mut r = self.rules;
        r.sanma = false;
        r.round_wind = self.round_wind;
        r.seat_wind = seat_wind_for(seat, self.dealer);
        r
    }

    /// Total number of Kans declared across all 4 seats so far (`0..=4`).
    #[inline]
    pub fn total_kans(&self) -> u8 {
        self.kans_by_seat.iter().copied().sum()
    }

    /// Current approximate table turn (`1..=18`) based on dealer's river + active progress.
    #[inline]
    pub fn current_turn(&self) -> u8 {
        let max_river = self.seats.iter().map(|s| s.river.len()).max().unwrap_or(0);
        ((max_river + 1).min(18)) as u8
    }

    /// Computes `(visible_counts_with_seat_hand, table_visible_counts_only, visible_akadora_outside)`
    /// from the perspective of `seat` (never leaking any opponent's hidden closed tiles!).
    pub fn visibility_for_seat(&self, seat: u8) -> ([u8; NUM_TILES], [u8; NUM_TILES], u8) {
        let mut table_vis = [0u8; NUM_TILES];
        let mut vis_aka = 0u8;

        for &dt in self.wall.dora_indicator_tiles() {
            let k = dt.kind as usize;
            if k < NUM_TILES {
                table_vis[k] = table_vis[k].saturating_add(1);
                vis_aka |= dt.akadora_bit();
            }
        }
        for s in &self.seats {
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
        }

        let mut vis_with_hand = table_vis;
        let me = &self.seats[(seat % 4) as usize];
        for (k, &c) in me.hand.counts.iter().enumerate() {
            vis_with_hand[k] = vis_with_hand[k].saturating_add(c);
        }
        (vis_with_hand, table_vis, vis_aka)
    }

    /// Builds visible counts outside `seat`'s own closed hand AND outside `seat`'s own melds
    /// (the exact `visible_outside` convention expected by `EvSolver` and `OpenEvSolver`).
    pub fn visible_outside_own_hand_and_melds(&self, seat: u8) -> ([u8; NUM_TILES], u8) {
        let (_, mut table_vis, mut vis_aka) = self.visibility_for_seat(seat);
        let me = &self.seats[(seat % 4) as usize];
        for m in &me.melds {
            let mc = m.tile_counts();
            for (k, &c) in mc.iter().enumerate() {
                table_vis[k] = table_vis[k].saturating_sub(c);
            }
            vis_aka &= !m.akadora_bitmask();
        }
        (table_vis, vis_aka)
    }

    /// Builds opponent public states (all 3 opponents of `seat`) for `safety.rs`.
    pub fn opponent_public_states(&self, seat: u8) -> Vec<OpponentPublicState> {
        let mut opps = Vec::with_capacity(3);
        for offset in 1..4u8 {
            let s = (seat + offset) % 4;
            opps.push(self.seats[s as usize].to_public_state(s == self.dealer));
        }
        opps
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
        let dora_inds = self.wall.dora_indicators();
        let dora =
            count_dora_for_with_melds(&hand_with_win.counts, &st.melds, &dora_inds, false, 0);
        let uradora = if st.is_riichi() && rules.uradora {
            let ura_inds = self.wall.uradora_indicators();
            count_dora_for_with_melds(&hand_with_win.counts, &st.melds, &ura_inds, false, 0)
        } else {
            0
        };
        let is_first_uninterrupted =
            !self.any_call_made && st.river.is_empty() && st.melds.is_empty();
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
            kita_dora: 0,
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

        // 3. Ankan / Kakan (when < 4 total Kans and >= 1 live tile remains for Rinshan)
        if !after_call && self.total_kans() < 4 && self.wall.live_tiles_remaining() >= 1 {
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
            && self.wall.live_tiles_remaining() >= 4;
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
        if seat == discarder {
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
        if !is_chankan && !st.is_riichi() && self.wall.live_tiles_remaining() >= 1 {
            let delta = (discarder + 4 - seat) % 4;
            let from_seat = CallFrom::from_relative_4p(delta);
            let seat_rules = self.rules_for_seat(seat);
            let calls = enumerate_legal_calls(&st.hand, &st.melds, tile, from_seat, &seat_rules);
            for (cm, rem_hand) in calls {
                match cm {
                    CalledMeld::Daiminkan { .. } => {
                        if self.total_kans() < 4 {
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

    /// Returns `true` if any non-discarding seat has a non-`Pass` legal call action right now.
    pub fn any_seat_can_call(&self) -> bool {
        let discarder = match self.phase {
            RoundPhase::AwaitingCalls { discarder, .. } => discarder,
            _ => return false,
        };
        (0..4u8)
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
                // Open Chankan window for all 3 opponents
                self.phase = RoundPhase::AwaitingCalls {
                    discarder: seat,
                    tile: added_tile,
                    pending_riichi: false,
                    is_chankan: true,
                    chankan_is_ankan: false,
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
                };
                Ok(())
            }
        }
    }

    /// Resolves all 4 seats' [`CallAction`]s during `RoundPhase::AwaitingCalls` following exact
    /// priority (`Ron > Pon/Daiminkan > Chi > Next Draw`) and settles Riichi sticks, Kandora,
    /// Pao, Furiten, abortive draws, and exhaustive draws.
    pub fn resolve_calls(&mut self, actions: [CallAction; 4]) -> Result<(), String> {
        let (discarder, tile, pending_riichi, is_chankan, chankan_is_ankan) = match self.phase {
            RoundPhase::AwaitingCalls {
                discarder,
                tile,
                pending_riichi,
                is_chankan,
                chankan_is_ankan,
            } => (
                discarder,
                tile,
                pending_riichi,
                is_chankan,
                chankan_is_ankan,
            ),
            _ => return Err("Round is not awaiting calls".to_string()),
        };

        // Validate every non-discarder's action and record missed-Ron furiten!
        let mut ron_seats: Vec<u8> = Vec::new();
        let mut pon_or_kan: Option<(u8, CallAction)> = None;
        let mut chi_call: Option<(u8, CalledMeld)> = None;

        for offset in 1..4u8 {
            let s = (discarder + offset) % 4;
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
            if ron_seats.len() == 3 && self.rules.abortive_draws {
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

        // No Ron occurred -> if this was a Chankan check on Ankan/Kakan, draw Rinshan and continue!
        if is_chankan {
            if chankan_is_ankan {
                self.wall.flip_kandora();
            }
            let rin = self
                .wall
                .draw_rinshan()
                .ok_or_else(|| "Dead wall exhausted after Kan".to_string())?;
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
        // 1) Suucha Riichi (all 4 seats in Riichi)
        if self.rules.abortive_draws && self.seats.iter().all(|s| s.is_riichi()) {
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

        // Priority 4: All Pass -> check Suufon Renda (uninterrupted 4 identical winds on turn 1)
        if self.rules.abortive_draws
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

        // Advance to next seat counter-clockwise and draw a live tile
        let next_seat = (discarder + 1) % 4;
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

    /// Settles exact zero-sum Tsumo point transfers (including Honba, Riichi sticks, and Pao).
    fn settle_tsumo_payments(
        &mut self,
        winner: u8,
        score: &ScoreResult,
        pao_seat: Option<u8>,
    ) -> [i32; 4] {
        let mut deltas = [0i32; 4];
        let winner_rules = self.rules_for_seat(winner);
        let base = base_points_from_score(score, &winner_rules);
        let is_dealer = winner == self.dealer;
        let honba_bonus = (self.honba as i32) * 300;
        let riichi_bonus = (self.riichi_sticks as i32) * 1_000;

        if let Some(pao) = pao_seat {
            // Pao on Tsumo: responsible feeder pays the FULL Yakuman + full Honba
            let full_pay = if is_dealer {
                ceil_100(base * 6) as i32
            } else {
                ceil_100(base * 4) as i32
            } + honba_bonus;
            deltas[pao as usize] -= full_pay;
            deltas[winner as usize] += full_pay + riichi_bonus;
        } else if is_dealer {
            let each = (ceil_100(base * 2) as i32) + (self.honba as i32) * 100;
            for s in 0..4u8 {
                if s != winner {
                    deltas[s as usize] -= each;
                    deltas[winner as usize] += each;
                }
            }
            deltas[winner as usize] += riichi_bonus;
        } else {
            let oya_pay = (ceil_100(base * 2) as i32) + (self.honba as i32) * 100;
            let ko_pay = (ceil_100(base) as i32) + (self.honba as i32) * 100;
            for s in 0..4u8 {
                if s == winner {
                    continue;
                }
                let pay = if s == self.dealer { oya_pay } else { ko_pay };
                deltas[s as usize] -= pay;
                deltas[winner as usize] += pay;
            }
            deltas[winner as usize] += riichi_bonus;
        }

        for s in 0..4usize {
            self.seats[s].score += deltas[s];
        }
        self.riichi_sticks = 0;
        deltas
    }

    /// Settles exact zero-sum Single/Double Ron payments (including Honba, Riichi sticks, and Pao).
    fn settle_ron_payments(&mut self, loser: u8, winners: &[RonWinner]) -> [i32; 4] {
        let mut deltas = [0i32; 4];
        let honba_bonus = (self.honba as i32) * 300;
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

        for s in 0..4usize {
            self.seats[s].score += deltas[s];
        }
        self.riichi_sticks = 0;
        deltas
    }

    /// Settles exhaustive draw (Nagashi Mangan when enabled & qualified, otherwise Noten Bappu).
    fn settle_exhaustive_draw(&mut self) -> RoundOutcome {
        let mut tenpai_seats = [false; 4];
        let mut nagashi_seats = [false; 4];

        for s in 0..4usize {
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
        if nagashi_seats.iter().any(|&b| b) {
            // Nagashi Mangan pays as Mangan Tsumo (overrides Noten Bappu; Riichi sticks remain on table)
            for (s, &is_nagashi) in nagashi_seats.iter().enumerate() {
                if !is_nagashi {
                    continue;
                }
                if s as u8 == self.dealer {
                    for o in 0..4usize {
                        if o != s {
                            deltas[o] -= 4_000;
                            deltas[s] += 4_000;
                        }
                    }
                } else {
                    for o in 0..4usize {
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
            let tenpai_cnt = tenpai_seats.iter().filter(|&&b| b).count();
            if tenpai_cnt > 0 && tenpai_cnt < 4 {
                let win_share = 3_000 / (tenpai_cnt as i32);
                let lose_share = 3_000 / ((4 - tenpai_cnt) as i32);
                for s in 0..4usize {
                    if tenpai_seats[s] {
                        deltas[s] += win_share;
                    } else {
                        deltas[s] -= lose_share;
                    }
                }
            }
        }

        for s in 0..4usize {
            self.seats[s].score += deltas[s];
        }
        RoundOutcome::ExhaustiveDraw {
            tenpai_seats,
            nagashi_seats,
            point_deltas: deltas,
        }
    }

    /// Counts total physical tiles held across wall (remaining live + dead) + all 4 hands +
    /// all 4 melds + all uncalled river discards + revealed dora indicators (invariant = 136).
    pub fn total_accounted_tiles(&self) -> usize {
        let mut total = 0usize;
        // Remaining live wall
        total += self.wall.live_tiles_remaining();
        // Remaining dead wall (always 14 tiles: Rinshan draws shift the dead-wall boundary left by 1)
        total += DEAD_WALL_SIZE;
        // All 4 seats: closed hands + called melds + uncalled river tiles
        for s in &self.seats {
            total += s.hand.total_tiles();
            for m in &s.melds {
                total += if m.is_kan() { 4 } else { 3 };
            }
            total += s.river.iter().filter(|rt| !rt.was_called).count();
        }
        total
    }

    /// Total points across all 4 seats plus table Riichi sticks (`riichi_sticks * 1000`).
    pub fn total_table_points(&self) -> i32 {
        let seat_sum: i32 = self.seats.iter().map(|s| s.score).sum();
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
    /// East-only match (`Tonpuu` — E1..E4, optional South sudden death).
    EastOnly,
    /// Full Hanchan (`E1..E4`, `S1..S4`, optional West sudden death `Shaa-nyuu`).
    Hanchan,
}

/// Full 4-player match progression managing rounds, dealer `renchan`, `honba`, `tobi`, `Shaa-nyuu`,
/// and final placement ranking.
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
    /// Starts a new 4-player match at East 1 with 25,000 points per seat.
    pub fn new(length: MatchLength, rules: Rules, base_seed: u64) -> Self {
        let scores = [STARTING_SCORE_4P; 4];
        let wall = Wall136::from_seed(base_seed, rules.akadora);
        let round = RoundState::new(Wind::East, 0, 0, 0, 0, scores, rules, wall);
        Self {
            length,
            rules,
            round_wind: Wind::East,
            kyoku: 0,
            dealer: 0,
            honba: 0,
            riichi_sticks: 0,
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

        for s in 0..4usize {
            self.scores[s] = self.round.seats[s].score;
        }
        self.riichi_sticks = self.round.riichi_sticks;

        // 1. Tobi (bust below 0) immediately ends the match
        if self.scores.iter().any(|&sc| sc < 0) {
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
            MatchLength::EastOnly => matches!(self.round_wind, Wind::East) && self.kyoku == 3,
            MatchLength::Hanchan => matches!(self.round_wind, Wind::South) && self.kyoku == 3,
        };
        let is_sudden_death = match self.length {
            MatchLength::EastOnly => matches!(self.round_wind, Wind::South),
            MatchLength::Hanchan => matches!(self.round_wind, Wind::West),
        };
        let max_score = self.scores.iter().copied().max().unwrap_or(0);
        let dealer_is_sole_first = self.ranks()[self.dealer as usize] == 1
            && self.scores[self.dealer as usize] >= TARGET_RETURN_SCORE_4P;

        // 2. All-Last Agari-yame / Tenpai-yame (dealer in 1st with >= 30,000 ends match on win/tenpai)
        if (is_final_regular_round || is_sudden_death)
            && dealer_renchan
            && !matches!(outcome, RoundOutcome::AbortiveDraw { .. })
            && dealer_is_sole_first
        {
            self.finish_match();
            return Ok(false);
        }

        // 3. Sudden death (`Shaa-nyuu` / South in East-Only) ends immediately once anyone reaches >= 30,000
        if is_sudden_death && max_score >= TARGET_RETURN_SCORE_4P {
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
            if self.kyoku < 3 {
                self.kyoku += 1;
                self.dealer = self.kyoku;
            } else {
                // Finished kyoku 3 (4th hand of current wind)
                if is_sudden_death {
                    // End of sudden-death wind (e.g., after West 4) always concludes match
                    self.finish_match();
                    return Ok(false);
                }
                if is_final_regular_round && max_score >= TARGET_RETURN_SCORE_4P {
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
        let next_wall = Wall136::from_seed(next_seed, self.rules.akadora);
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
            if let Some(first_seat) = ranks.iter().position(|&r| r == 1) {
                self.scores[first_seat] += (self.riichi_sticks as i32) * 1_000;
                self.round.seats[first_seat].score = self.scores[first_seat];
                self.riichi_sticks = 0;
                self.round.riichi_sticks = 0;
            }
        }
        self.match_over = true;
    }

    /// Returns 1-based placement (`1..=4`) for each seat `0..4` (ties broken by starting seat `0 < 1 < 2 < 3`).
    pub fn ranks(&self) -> [u8; 4] {
        let mut order = [0usize, 1, 2, 3];
        order.sort_by(|&a, &b| self.scores[b].cmp(&self.scores[a]).then_with(|| a.cmp(&b)));
        let mut out = [0u8; 4];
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
}
