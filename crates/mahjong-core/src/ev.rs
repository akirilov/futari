use crate::rules::Rules;
use crate::scoring::{count_dora, expected_score_with_uradora, score_hand, WinContext};
use crate::shanten::{kokushi_shanten, shanten, ukeire};
use crate::tile::{kind_akadora_bit, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

/// Maximum turns supported by fixed-size TurnVec arrays (index 0..=MAX_TURNS_CAP).
pub const MAX_TURNS_CAP: usize = 24;

/// Assist rating badges matching Ara's Hitori Mahjong Renshuki exact EV ratio thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistGrade {
    /// Optimal discard (100%, or within floating-point epsilon) — `☆`
    Optimal,
    /// >= 90% of optimal EV — `◎`
    Excellent,
    /// 80%..90% of optimal EV — `○`
    Good,
    /// 70%..80% of optimal EV — `△`
    Fair,
    /// 60%..70% of optimal EV — `×`
    Poor,
    /// <= 60% of optimal EV — `－`
    Blunder,
}

impl AssistGrade {
    pub fn from_ratio(ev: f64, best_ev: f64) -> Self {
        if best_ev <= 1e-6 {
            return AssistGrade::Optimal;
        }
        let ratio = ev / best_ev;
        if ratio >= 0.9999 {
            AssistGrade::Optimal
        } else if ratio >= 0.90 {
            AssistGrade::Excellent
        } else if ratio >= 0.80 {
            AssistGrade::Good
        } else if ratio >= 0.70 {
            AssistGrade::Fair
        } else if ratio >= 0.60 {
            AssistGrade::Poor
        } else {
            AssistGrade::Blunder
        }
    }

    pub const fn symbol(self) -> &'static str {
        match self {
            AssistGrade::Optimal => "☆",
            AssistGrade::Excellent => "◎",
            AssistGrade::Good => "○",
            AssistGrade::Fair => "△",
            AssistGrade::Poor => "×",
            AssistGrade::Blunder => "－",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct TurnEval {
    tenpai_prob: f32,
    win_prob: f32,
    expected_score: f32,
    /// Unconditional probability of reaching tenpai in a furiten state along optimal EV play.
    furiten_tenpai_prob: f32,
}

/// Controls which EV calculation model is used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvModel {
    /// Classic solo Tsumo-only EV (with optional saturation-aware furiten penalty).
    #[default]
    Solo,
    /// Realistic 4-player (Tenhou Houou) Tsumo + Ron + Ippatsu + natural furiten + cutoff model.
    #[serde(rename = "realistic_4p", alias = "realistic4p")]
    Realistic4p,
}

/// Controls whether furiten tenpai branches are penalized in Solo EV calculations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FuritenMode {
    /// Classic solo Tsumo-only EV (furiten ignored).
    #[default]
    Ignore,
    /// Penalize furiten tenpai branches using saturation-aware `p / (1 - (1 - p)^k)`.
    Penalize,
}

/// Default effective draw multiplier `k` for Solo saturation-aware furiten penalty.
/// `4.0` = naive 4-player (no folding), `3.0` = typical defense, `2.0` = heavy Riichi folding.
pub const DEFAULT_FURITEN_K: f64 = 3.0;

/// Tenhou Houou (7-dan+) defaults for Realistic 4P mode.
pub const DEFAULT_REALISTIC_K_RIICHI: f64 = 2.2;
pub const DEFAULT_REALISTIC_K_DAMA: f64 = 3.0;
pub const DEFAULT_REALISTIC_IPPATSU_KEEP: f64 = 0.85;

const ALL_TILES_MASK: u64 = (1u64 << NUM_TILES) - 1;

const fn default_furiten_k() -> f64 {
    DEFAULT_FURITEN_K
}

const fn default_true() -> bool {
    true
}

const fn default_realistic_k_riichi() -> f64 {
    DEFAULT_REALISTIC_K_RIICHI
}

const fn default_realistic_k_dama() -> f64 {
    DEFAULT_REALISTIC_K_DAMA
}

const fn default_realistic_ippatsu_keep() -> f64 {
    DEFAULT_REALISTIC_IPPATSU_KEEP
}

/// Tenhou Houou (7-dan+) per-turn probability that an opponent wins and ends the round at
/// `table_turn` (1..=18). Calibrated to Houou's ~16% exhaustive draw rate and ~turn 11-12 avg win turn.
#[inline]
pub fn houou_opponent_cutoff_hazard(table_turn: usize) -> f64 {
    match table_turn {
        0..=4 => 0.01,
        5..=8 => 0.045,
        9..=12 => 0.085,
        _ => 0.105,
    }
}

/// Saturation-aware relative penalty for a furiten tenpai wait (Tsumo-only) vs. a non-furiten wait
/// with effective draw multiplier `k` (`1.0..=4.0`).
///
/// As `p -> 0`, this approaches `1 / k`. As `p` grows (wide waits), probability saturation keeps
/// strong furiten waits realistically competitive instead of collapsing to `1 / k`.
#[inline]
pub fn furiten_penalty_ratio(p: f64, k: f64) -> f64 {
    let k = if k.is_finite() {
        k.clamp(1.0, 4.0)
    } else {
        DEFAULT_FURITEN_K
    };
    if k <= 1.0 + 1e-9 {
        return 1.0;
    }
    if p <= 1e-9 {
        return 1.0 / k;
    }
    if p >= 1.0 - 1e-9 {
        return 1.0;
    }
    let p_multi = 1.0 - (1.0 - p).powf(k);
    if p_multi <= 1e-12 {
        1.0 / k
    } else {
        (p / p_multi).min(1.0)
    }
}

/// Returns true if the 13-tile tenpai hand (`shanten == 0`) has ANY winning wait tile kind present
/// in `discarded_mask` (including 0-remaining dead wait tiles).
pub fn is_tenpai_furiten(counts: &[u8; NUM_TILES], discarded_mask: u64) -> bool {
    let mut mask = discarded_mask & ALL_TILES_MASK;
    if mask == 0 {
        return false;
    }
    let mut test = *counts;
    while mask != 0 {
        let k = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        if test[k] < 4 {
            test[k] += 1;
            let wins = shanten(&test) == -1;
            test[k] -= 1;
            if wins {
                return true;
            }
        }
    }
    false
}

/// Fast 1-step estimate of the fraction of 1-shanten -> tenpai advances whose best tenpai wait
/// lands in furiten against `discarded_mask` (used when full-tree furiten tracking is disabled).
fn estimate_1shanten_furiten_prob(
    hand13: &HandCounts,
    wall: &[u8; NUM_TILES],
    uk: &crate::shanten::UkeireResult,
    discarded_mask: u64,
) -> f64 {
    if discarded_mask == 0 || uk.total_count == 0 {
        return 0.0;
    }
    let mut fur_w = 0u32;
    let mut tot_w = 0u32;
    for ut in &uk.tiles {
        let c = ut.kind as usize;
        if ut.remaining == 0 || hand13.counts[c] >= 4 {
            continue;
        }
        let mut h14 = *hand13;
        h14.counts[c] += 1;
        let mut best_uk = 0u8;
        let mut best_any_clean = false;
        let mut found = false;
        for d in 0..NUM_TILES {
            if d == c || h14.counts[d] == 0 {
                continue;
            }
            h14.counts[d] -= 1;
            if shanten(&h14.counts) == 0 {
                let mut w13 = *wall;
                w13[c] = w13[c].saturating_sub(1);
                let uk13 = ukeire(&h14.counts, &w13).total_count;
                let next_mask = discarded_mask | (1u64 << d);
                let is_fur = is_tenpai_furiten(&h14.counts, next_mask);
                if !found || uk13 > best_uk {
                    found = true;
                    best_uk = uk13;
                    best_any_clean = !is_fur;
                } else if uk13 == best_uk && !is_fur {
                    best_any_clean = true;
                }
            }
            h14.counts[d] += 1;
        }
        if found {
            tot_w += ut.remaining as u32;
            if !best_any_clean {
                fur_w += ut.remaining as u32;
            }
        }
    }
    if tot_w == 0 {
        0.0
    } else {
        (fur_w as f64) / (tot_w as f64)
    }
}

/// Bitmask of tile kinds connected to `counts` (within +/-2 in suits, existing honors, or
/// yaochuu if close to Kokushi). Used for both furiten tracking and tegawari draw filtering.
#[inline]
fn connected_tiles_mask(counts: &[u8; NUM_TILES], cur_shanten: i8) -> u64 {
    let mut mask = 0u64;
    for suit in 0..3usize {
        let base = suit * 9;
        for r in 0..9usize {
            if counts[base + r] > 0 {
                let lo = r.saturating_sub(2);
                let hi = (r + 2).min(8);
                for nr in lo..=hi {
                    mask |= 1u64 << (base + nr);
                }
            }
        }
    }
    for (k, &cnt) in counts.iter().enumerate().skip(27) {
        if cnt > 0 {
            mask |= 1u64 << k;
        }
    }
    if kokushi_shanten(counts) <= cur_shanten + 1 {
        const YAOCHUU_MASK: u64 = (1u64 << 0)
            | (1u64 << 8)
            | (1u64 << 9)
            | (1u64 << 17)
            | (1u64 << 18)
            | (1u64 << 26)
            | (0x7Fu64 << 27);
        mask |= YAOCHUU_MASK;
    }
    mask
}

/// Upper-bound bitmask of tile kinds that could still become a winning wait within `cur_shanten`
/// draws from `counts`. Used to keep DP cache keys compact without missing any furiten branch.
#[inline]
fn relevant_wait_mask(counts: &[u8; NUM_TILES], cur_shanten: i8) -> u64 {
    if cur_shanten >= 2 {
        return ALL_TILES_MASK;
    }
    connected_tiles_mask(counts, cur_shanten)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvOptions {
    /// Allow evaluating shanten-increasing discards at root (always true for What-to-Discard;
    /// can be false for fast AI play).
    pub evaluate_backtrack_at_root: bool,
    /// Allow 1-step tegawari (same-shanten improvement) at shanten == 1 propagated from 2-shanten+ (slower, deeper analysis).
    pub allow_tegawari: bool,
    /// Allow fast 1-step same-shanten shape improvement at root 1-shanten hands (e.g. `24m + 5m -> 45m`).
    #[serde(default)]
    pub improve_1shanten: bool,
    /// Maximum shanten of a 13-tile post-discard hand to run full analytical EV on (default 3).
    /// Hands above this threshold still return exact shanten & ukeire instantaneously.
    pub max_ev_shanten: i8,
    /// Hard cap on DP cache states to protect browser memory on extreme hands.
    pub max_cache_states: usize,
    /// Solo vs. Realistic 4P (Houou) EV model.
    #[serde(default)]
    pub ev_model: EvModel,
    /// Solo mode: whether to penalize furiten tenpai branches in EV.
    #[serde(default)]
    pub furiten_mode: FuritenMode,
    /// Solo mode: effective draw multiplier `k` (`1.5..=4.0`, default `3.0`) for saturation-aware furiten penalty.
    #[serde(default = "default_furiten_k")]
    pub furiten_k: f64,
    /// Realistic 4P: enforce furiten (furiten tenpai waits become Tsumo-only, `r = 0`).
    #[serde(default = "default_true")]
    pub realistic_furiten: bool,
    /// Realistic 4P: model opponent Ron discards with exact closed-Ron scoring (no free Menzen Tsumo).
    #[serde(default = "default_true")]
    pub realistic_ron: bool,
    /// Realistic 4P: apply Tenhou Houou opponent-win round cutoff hazard per turn.
    #[serde(default = "default_true")]
    pub realistic_cutoff: bool,
    /// Realistic 4P: effective draw factor on Riichi (default `2.2` ≈ 45% Tsumo / 55% Ron).
    #[serde(default = "default_realistic_k_riichi")]
    pub realistic_k_riichi: f64,
    /// Realistic 4P: effective draw factor on Dama (default `3.0` ≈ 33% Tsumo / 67% Ron).
    #[serde(default = "default_realistic_k_dama")]
    pub realistic_k_dama: f64,
    /// Realistic 4P: fraction of turn-1 Riichi wins that keep Ippatsu unbroken by calls (default `0.85`).
    #[serde(default = "default_realistic_ippatsu_keep")]
    pub realistic_ippatsu_keep: f64,
}

impl Default for EvOptions {
    fn default() -> Self {
        Self {
            evaluate_backtrack_at_root: true,
            allow_tegawari: false,
            improve_1shanten: false,
            max_ev_shanten: 3,
            max_cache_states: 350_000,
            ev_model: EvModel::Solo,
            furiten_mode: FuritenMode::Ignore,
            furiten_k: DEFAULT_FURITEN_K,
            realistic_furiten: true,
            realistic_ron: true,
            realistic_cutoff: true,
            realistic_k_riichi: DEFAULT_REALISTIC_K_RIICHI,
            realistic_k_dama: DEFAULT_REALISTIC_K_DAMA,
            realistic_ippatsu_keep: DEFAULT_REALISTIC_IPPATSU_KEEP,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardAnalysis {
    pub discard: Tile,
    pub shanten: i8,
    pub ukeire_tiles: Vec<u8>,
    pub ukeire_count: u8,
    pub is_furiten: bool,
    /// Conditional probability (0.0..=1.0) that optimal tenpai paths from this discard end in furiten.
    pub furiten_prob: f64,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandAnalysisResult {
    pub current_shanten: i8,
    pub turn: u8,
    pub max_turns: u8,
    pub best_ev: f64,
    pub candidates: Vec<DiscardAnalysis>,
    pub states_visited: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiichiDecisionResult {
    pub is_tenpai: bool,
    pub is_furiten: bool,
    pub riichi_ev: f64,
    pub riichi_win_prob: f64,
    pub riichi_avg_win_score: f64,
    pub dama_ev: f64,
    pub dama_win_prob: f64,
    pub dama_avg_win_score: f64,
    pub recommend_riichi: bool,
    pub ev_diff: f64,
}

/// Computes remaining unseen wall tile counts for a given hand, visible outside counts, and mode.
pub fn build_wall_remaining(
    hand: &HandCounts,
    visible_outside: &[u8; NUM_TILES],
    rules: &Rules,
) -> [u8; NUM_TILES] {
    let mut wall = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if !rules.mode.allows_kind(k) {
            continue;
        }
        wall[k] = 4u8
            .saturating_sub(hand.counts[k])
            .saturating_sub(visible_outside[k]);
    }
    wall
}

/// Builds the base unseen pool (excluding visible dora indicators & discards, BEFORE subtracting hand).
fn build_base_pool(visible_outside: &[u8; NUM_TILES], rules: &Rules) -> [u8; NUM_TILES] {
    let mut base = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if rules.mode.allows_kind(k) {
            base[k] = 4u8.saturating_sub(visible_outside[k]);
        }
    }
    base
}

struct EvSolver<'a> {
    rules: &'a Rules,
    options: &'a EvOptions,
    dora_indicators: &'a [u8],
    base_pool: [u8; NUM_TILES],
    /// Bitmask of red fives already visible outside the hand (e.g. dora indicator or discards)
    visible_akadora: u8,
    max_turns: usize,
    cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    cancel: Option<&'a AtomicBool>,
    truncated: bool,
}

impl<'a> EvSolver<'a> {
    fn new(
        rules: &'a Rules,
        options: &'a EvOptions,
        dora_indicators: &'a [u8],
        visible_outside: &[u8; NUM_TILES],
        visible_akadora: u8,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
        Self {
            rules,
            options,
            dora_indicators,
            base_pool: build_base_pool(visible_outside, rules),
            visible_akadora,
            max_turns,
            cache: FxHashMap::default(),
            cancel,
            truncated: false,
        }
    }

    #[inline]
    fn is_cancelled(&self) -> bool {
        self.cancel.is_some_and(|flag| flag.load(Ordering::Relaxed))
    }

    #[inline]
    fn is_realistic(&self) -> bool {
        self.options.ev_model == EvModel::Realistic4p
    }

    #[inline]
    fn tracks_furiten(&self) -> bool {
        if self.is_realistic() {
            self.options.realistic_furiten
        } else {
            self.options.furiten_mode == FuritenMode::Penalize
        }
    }

    #[inline]
    fn use_cutoff(&self) -> bool {
        self.is_realistic() && self.options.realistic_cutoff
    }

    #[inline]
    fn wall_for_hand(&self, hand: &HandCounts) -> ([u8; NUM_TILES], u32) {
        let mut wall = [0u8; NUM_TILES];
        let mut total = 0u32;
        for k in 0..NUM_TILES {
            let r = self.base_pool[k].saturating_sub(hand.counts[k]);
            wall[k] = r;
            total += r as u32;
        }
        (wall, total)
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in
    /// for all `rem_draws` in `0..=max_turns` (plus optional `is_daburi_on_rem` when turn 1).
    fn eval_tenpai_riichi(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let is_furiten_now =
            self.tracks_furiten() && is_tenpai_furiten(&hand.counts, discarded_mask);
        let fur_tp = if is_furiten_now { 1.0f32 } else { 0.0f32 };
        // At rem_draws == 0, still tenpai (1.0) but 0 draws left to win
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
            furiten_tenpai_prob: fur_tp,
        };

        let (wall, total_unseen) = self.wall_for_hand(hand);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire(&hand.counts, &wall);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;

        // Weighted average uradora-expected score over winning tiles for 4 situational combinations:
        // [0] normal, [1] ippatsu, [2] haitei/houtei, [3] ippatsu + haitei/houtei
        let mut avg_tsumo = [0.0f64; 4];
        let mut avg_tsumo_daburi = [0.0f64; 4];
        let mut avg_ron = [0.0f64; 4];
        let mut avg_ron_daburi = [0.0f64; 4];

        let realistic_ron = self.is_realistic() && self.options.realistic_ron;

        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora(&win_counts, self.dora_indicators);
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let branches: [(u8, u8); 2] = if can_draw_red {
                [
                    (1, hand.akadora_count() + 1),
                    (rem_c - 1, hand.akadora_count()),
                ]
            } else {
                [(rem_c, hand.akadora_count()), (0, 0)]
            };

            for &(weight, aka_cnt) in &branches {
                if weight == 0 {
                    continue;
                }
                let p_tile = (weight as f64) * inv_u;
                for mask in 0..4usize {
                    let is_ippatsu = (mask & 1) != 0;
                    let is_haitei = (mask & 2) != 0;
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: true,
                        is_double_riichi: false,
                        is_ippatsu,
                        is_haitei,
                        is_tenhou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                    };
                    if let Some(ev) =
                        expected_score_with_uradora(&win_counts, &win_wall, &ctx, self.rules, 1)
                    {
                        avg_tsumo[mask] += p_tile * ev;
                    }
                    if realistic_ron {
                        let mut ctx_r = ctx;
                        ctx_r.is_tsumo = false;
                        if let Some(ev_r) = expected_score_with_uradora(
                            &win_counts,
                            &win_wall,
                            &ctx_r,
                            self.rules,
                            1,
                        ) {
                            avg_ron[mask] += p_tile * ev_r;
                        }
                    }
                    if is_turn1_daburi && self.rules.double_riichi {
                        let mut ctx_d = ctx;
                        ctx_d.is_double_riichi = true;
                        if let Some(ev_d) = expected_score_with_uradora(
                            &win_counts,
                            &win_wall,
                            &ctx_d,
                            self.rules,
                            1,
                        ) {
                            avg_tsumo_daburi[mask] += p_tile * ev_d;
                        }
                        if realistic_ron {
                            let mut ctx_dr = ctx_d;
                            ctx_dr.is_tsumo = false;
                            if let Some(ev_dr) = expected_score_with_uradora(
                                &win_counts,
                                &win_wall,
                                &ctx_dr,
                                self.rules,
                                1,
                            ) {
                                avg_ron_daburi[mask] += p_tile * ev_dr;
                            }
                        }
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        let is_furiten = self.tracks_furiten()
            && (uk
                .tiles
                .iter()
                .any(|ut| (discarded_mask & (1u64 << ut.kind)) != 0)
                || is_tenpai_furiten(&hand.counts, discarded_mask));

        let r_f = total_unseen as f64;
        if self.is_realistic() {
            let k_riichi = if self.options.realistic_k_riichi.is_finite() {
                self.options.realistic_k_riichi.clamp(1.0, 4.0)
            } else {
                DEFAULT_REALISTIC_K_RIICHI
            };
            let ron_mult = if !realistic_ron || is_furiten {
                0.0
            } else {
                (k_riichi - 1.0).max(0.0)
            };
            let ippatsu_keep = if self.options.realistic_ippatsu_keep.is_finite() {
                self.options.realistic_ippatsu_keep.clamp(0.0, 1.0)
            } else {
                DEFAULT_REALISTIC_IPPATSU_KEEP
            };
            let use_cutoff = self.use_cutoff();

            for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
                let use_daburi =
                    is_turn1_daburi && self.rules.double_riichi && rem + 1 == self.max_turns;
                let s_t_arr = if use_daburi {
                    &avg_tsumo_daburi
                } else {
                    &avg_tsumo
                };
                let s_r_arr = if use_daburi {
                    &avg_ron_daburi
                } else {
                    &avg_ron
                };

                let mut win_prob = 0.0f64;
                let mut ev_score = 0.0f64;
                let mut surv = 1.0f64;

                for j in 1..=rem {
                    let p_t = if self.rules.tenpai_exact_without_replacement {
                        let denom = (total_unseen as isize) - ((j - 1) as isize);
                        if denom <= 0 {
                            break;
                        }
                        (u_total / (denom as f64)).min(1.0)
                    } else {
                        (u_total / r_f).min(1.0)
                    };

                    let (p_hit, w_tsumo, w_ron) = if ron_mult > 1e-9 && p_t > 0.0 {
                        let p_h = 1.0 - (1.0 - p_t).powf(1.0 + ron_mult);
                        // Since u_ron == u_tsumo for Riichi, exact hazard split is simply 1 / (1 + ron_mult)
                        let wt = 1.0 / (1.0 + ron_mult);
                        (p_h, wt, 1.0 - wt)
                    } else {
                        (p_t, 1.0, 0.0)
                    };

                    let haitei_bit = if j == rem { 2 } else { 0 };
                    let (score_t, score_r) = if j == 1 {
                        (
                            ippatsu_keep * s_t_arr[haitei_bit | 1]
                                + (1.0 - ippatsu_keep) * s_t_arr[haitei_bit],
                            ippatsu_keep * s_r_arr[haitei_bit | 1]
                                + (1.0 - ippatsu_keep) * s_r_arr[haitei_bit],
                        )
                    } else {
                        (s_t_arr[haitei_bit], s_r_arr[haitei_bit])
                    };

                    let p_j = surv * p_hit;
                    win_prob += p_j;
                    ev_score += p_j * (w_tsumo * score_t + w_ron * score_r);
                    surv *= 1.0 - p_hit;
                    if use_cutoff {
                        let table_turn = self.max_turns.saturating_sub(rem) + j;
                        surv *= 1.0 - houou_opponent_cutoff_hazard(table_turn);
                    }
                    if surv <= 1e-12 {
                        break;
                    }
                }

                // If realistic_ron is OFF while realistic_furiten is ON, fall back to saturation-aware penalty
                if !realistic_ron && is_furiten {
                    let scale = furiten_penalty_ratio(win_prob, k_riichi);
                    win_prob *= scale;
                    ev_score *= scale;
                }

                *slot = TurnEval {
                    tenpai_prob: 1.0,
                    win_prob: win_prob as f32,
                    expected_score: ev_score as f32,
                    furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                };
            }

            return out;
        }

        // Classic Solo Tsumo-only mode (with optional saturation-aware furiten penalty)
        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let scores = if is_turn1_daburi && self.rules.double_riichi && rem + 1 == self.max_turns
            {
                &avg_tsumo_daburi
            } else {
                &avg_tsumo
            };

            let mut win_prob = 0.0f64;
            let mut ev_score = 0.0f64;
            let mut surv = 1.0f64;

            for j in 1..=rem {
                let p_hit = if self.rules.tenpai_exact_without_replacement {
                    let denom = (total_unseen as isize) - ((j - 1) as isize);
                    if denom <= 0 {
                        break;
                    }
                    (u_total / (denom as f64)).min(1.0)
                } else {
                    (u_total / r_f).min(1.0)
                };
                let p_j = surv * p_hit;
                let mask = (if j == 1 { 1 } else { 0 }) | (if j == rem { 2 } else { 0 });
                win_prob += p_j;
                ev_score += p_j * scores[mask];
                surv *= 1.0 - p_hit;
                if surv <= 1e-12 {
                    break;
                }
            }

            if is_furiten {
                let scale = furiten_penalty_ratio(win_prob, self.options.furiten_k);
                win_prob *= scale;
                ev_score *= scale;
            }

            *slot = TurnEval {
                tenpai_prob: 1.0,
                win_prob: win_prob as f32,
                expected_score: ev_score as f32,
                furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
            };
        }

        out
    }

    /// Recursive vectorized DP for a 13-tile hand `hand` with known `cur_shanten >= 0`.
    fn eval_hand_13(
        &mut self,
        hand: HandCounts,
        cur_shanten: i8,
        tegawari_budget: u8,
        discarded_mask: u64,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        if cur_shanten <= 0 {
            return self.eval_tenpai_riichi(&hand, false, discarded_mask);
        }

        let track_fur = self.tracks_furiten();
        let mask_key = if track_fur {
            discarded_mask & relevant_wait_mask(&hand.counts, cur_shanten)
        } else {
            0
        };
        let key = (hand.to_u128_key(tegawari_budget), mask_key);
        if let Some(cached) = self.cache.get(&key) {
            return *cached;
        }

        if self.is_cancelled() || self.cache.len() >= self.options.max_cache_states {
            self.truncated = true;
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let (wall, total_unseen) = self.wall_for_hand(&hand);
        if total_unseen == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let uk = ukeire(&hand.counts, &wall);
        if uk.total_count == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        // Collect all (weight, best_child_vec_per_rem) for effective draws
        // Note: For each effective draw c (split by red 5), we examine all candidate discards d
        // that keep shanten == cur_shanten - 1.
        struct DrawBranches {
            weight: f32,
            candidates: Vec<(u8, [TurnEval; MAX_TURNS_CAP + 1])>,
        }

        let mut draw_list: Vec<DrawBranches> = Vec::with_capacity(uk.tiles.len() + 3);
        let mut eff_kind_mask = 0u64;
        let mut accounted_weight_sum = 0u32;

        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            eff_kind_mask |= 1u64 << c;
            accounted_weight_sum += rem_c as u32;

            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let splits: [(u8, bool); 2] = if can_draw_red {
                [(1, true), (rem_c - 1, false)]
            } else {
                [(rem_c, false), (0, false)]
            };

            for &(w, is_red_draw) in &splits {
                if w == 0 {
                    continue;
                }
                let mut h14 = hand;
                h14.counts[c] += 1;
                if is_red_draw {
                    h14.akadora |= aka_bit;
                }

                let target_sh = cur_shanten - 1;
                let mut cand_vecs = Vec::with_capacity(8);

                for d in 0..NUM_TILES {
                    if h14.counts[d] == 0 {
                        continue;
                    }
                    let mut h13 = h14;
                    h13.counts[d] -= 1;
                    // Dominance pruning: if discarding a 5 and only 1 copy existed (and it was red), clear red bit;
                    // if >= 2 copies existed, always keep the red 5!
                    let d_aka = kind_akadora_bit(d);
                    if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                        h13.akadora &= !d_aka;
                    }

                    if shanten(&h13.counts) == target_sh {
                        let next_budget = if self.options.allow_tegawari {
                            if target_sh >= 1 {
                                tegawari_budget
                            } else {
                                0
                            }
                        } else if target_sh == 1 && self.options.improve_1shanten {
                            tegawari_budget
                        } else {
                            0
                        };
                        let next_mask = if track_fur {
                            discarded_mask | (1u64 << d)
                        } else {
                            0
                        };
                        let v = self.eval_hand_13(h13, target_sh, next_budget, next_mask);
                        cand_vecs.push((d as u8, v));
                    }
                }

                if !cand_vecs.is_empty() {
                    draw_list.push(DrawBranches {
                        weight: w as f32,
                        candidates: cand_vecs,
                    });
                }
            }
        }

        // Same-shanten improvement (tegawari):
        // - Always enabled at cur_shanten == 1 when tegawari_budget > 0 (1-step by default; 2-step with allow_tegawari).
        // - With deep `allow_tegawari`, also evaluates 1-step shape/dora upgrades at cur_shanten == 2.
        let mut tegawari_list: Vec<DrawBranches> = Vec::new();
        let run_tegawari_here = tegawari_budget > 0
            && !self.truncated
            && !self.is_cancelled()
            && (cur_shanten == 1 || (cur_shanten == 2 && self.options.allow_tegawari));
        if run_tegawari_here {
            let base_uk_total = if cur_shanten == 2 { uk.total_count } else { 0 };
            let base_dora_total = if cur_shanten == 2 {
                count_dora(&hand.counts, self.dora_indicators) + hand.akadora_count()
            } else {
                0
            };
            let mut conn_mask = connected_tiles_mask(&hand.counts, cur_shanten) & !eff_kind_mask;
            while conn_mask != 0 {
                let c = conn_mask.trailing_zeros() as usize;
                conn_mask &= conn_mask - 1;
                let rem_c = wall[c];
                if rem_c == 0 || hand.counts[c] >= 4 {
                    continue;
                }

                let aka_bit = kind_akadora_bit(c);
                let can_draw_red = self.rules.akadora
                    && self.rules.mode.allows_akadora(c)
                    && aka_bit != 0
                    && (hand.akadora & aka_bit) == 0
                    && (self.visible_akadora & aka_bit) == 0;

                let splits: [(u8, bool); 2] = if can_draw_red {
                    [(1, true), (rem_c - 1, false)]
                } else {
                    [(rem_c, false), (0, false)]
                };

                let mut added_w = 0u32;
                for &(w, is_red_draw) in &splits {
                    if w == 0 {
                        continue;
                    }
                    let mut h14 = hand;
                    h14.counts[c] += 1;
                    if is_red_draw {
                        h14.akadora |= aka_bit;
                    }

                    let mut cand_vecs = Vec::with_capacity(6);
                    for d in 0..NUM_TILES {
                        if d == c || h14.counts[d] == 0 {
                            continue;
                        }
                        let mut h13 = h14;
                        h13.counts[d] -= 1;
                        let d_aka = kind_akadora_bit(d);
                        if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                            h13.akadora &= !d_aka;
                        }
                        if shanten(&h13.counts) == cur_shanten {
                            if cur_shanten == 2 {
                                let (w13, _) = self.wall_for_hand(&h13);
                                let uk13 = ukeire(&h13.counts, &w13);
                                let dora13 = count_dora(&h13.counts, self.dora_indicators)
                                    + h13.akadora_count();
                                if uk13.total_count <= base_uk_total && dora13 <= base_dora_total {
                                    continue;
                                }
                            }
                            let next_mask = if track_fur {
                                discarded_mask | (1u64 << d)
                            } else {
                                0
                            };
                            let v =
                                self.eval_hand_13(h13, cur_shanten, tegawari_budget - 1, next_mask);
                            cand_vecs.push((d as u8, v));
                        }
                    }

                    if !cand_vecs.is_empty() {
                        added_w += w as u32;
                        tegawari_list.push(DrawBranches {
                            weight: w as f32,
                            candidates: cand_vecs,
                        });
                    }
                }
                accounted_weight_sum += added_w;
            }
        }

        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let inv_r = 1.0f32 / (total_unseen as f32);
        let non_eff_w = (total_unseen.saturating_sub(accounted_weight_sum)) as f32;
        let use_cutoff = self.use_cutoff();

        for rem in 1..=self.max_turns {
            let prev_rem = rem - 1;
            let stay_eval = out[prev_rem];
            let mut sum_tp = non_eff_w * stay_eval.tenpai_prob;
            let mut sum_wp = non_eff_w * stay_eval.win_prob;
            let mut sum_ev = non_eff_w * stay_eval.expected_score;
            let mut sum_ftp = non_eff_w * stay_eval.furiten_tenpai_prob;

            for br in &draw_list {
                let mut best_eval = TurnEval::default();
                let mut best_tie = u8::MAX;
                let mut initialized = false;

                for &(disc_kind, ref vec) in &br.candidates {
                    let e = vec[prev_rem];
                    let tie = TIE_BREAK_ORDER[disc_kind as usize];
                    let better = if !initialized {
                        true
                    } else if (e.expected_score - best_eval.expected_score).abs() > 1e-4 {
                        e.expected_score > best_eval.expected_score
                    } else if (e.win_prob - best_eval.win_prob).abs() > 1e-6 {
                        e.win_prob > best_eval.win_prob
                    } else if (e.tenpai_prob - best_eval.tenpai_prob).abs() > 1e-6 {
                        e.tenpai_prob > best_eval.tenpai_prob
                    } else {
                        tie < best_tie
                    };
                    if better {
                        best_eval = e;
                        best_tie = tie;
                        initialized = true;
                    }
                }

                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
                sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
            }

            // Same-shanten improvement draws: baseline is tsumogiri (`stay_eval`),
            // upgrading only when a tegawari discard strictly improves EV / win_prob / tenpai_prob.
            for br in &tegawari_list {
                let mut best_eval = stay_eval;
                for &(_disc_kind, ref vec) in &br.candidates {
                    let e = vec[prev_rem];
                    let better = if (e.expected_score - best_eval.expected_score).abs() > 1e-4 {
                        e.expected_score > best_eval.expected_score
                    } else if (e.win_prob - best_eval.win_prob).abs() > 1e-6 {
                        e.win_prob > best_eval.win_prob
                    } else if (e.tenpai_prob - best_eval.tenpai_prob).abs() > 1e-6 {
                        e.tenpai_prob > best_eval.tenpai_prob
                    } else {
                        false
                    };
                    if better {
                        best_eval = e;
                    }
                }
                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
                sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
            }

            let opp_surv = if use_cutoff {
                let table_turn = self.max_turns.saturating_sub(rem) + 1;
                (1.0 - houou_opponent_cutoff_hazard(table_turn)) as f32
            } else {
                1.0f32
            };

            out[rem] = TurnEval {
                tenpai_prob: sum_tp * inv_r * opp_surv,
                win_prob: sum_wp * inv_r * opp_surv,
                expected_score: sum_ev * inv_r * opp_surv,
                furiten_tenpai_prob: sum_ftp * inv_r * opp_surv,
            };
        }

        if !self.truncated {
            self.cache.insert(key, out);
        }
        out
    }
}

/// Evaluates all distinct candidate discards for a 14-tile hand at `turn` (1..=max_turns).
/// `discarded_mask` is a 34-bit bitmask of tile kinds previously discarded by the player
/// (excluding dora indicators), used for furiten detection and optional EV penalty.
#[allow(clippy::too_many_arguments)]
pub fn analyze_discards(
    hand14: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    rules: &Rules,
    options: &EvOptions,
    cancel: Option<&AtomicBool>,
) -> HandAnalysisResult {
    let max_turns = rules.effective_max_turns();
    let cur_sh = shanten(&hand14.counts);
    let rem_draws = (max_turns.saturating_sub(turn) as usize).min(MAX_TURNS_CAP);
    let river_mask = discarded_mask & ALL_TILES_MASK;

    let mut solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        visible_outside,
        visible_akadora,
        cancel,
    );

    // Collect distinct tile discard options (handling red 5 vs normal 5 separately if user wants to see both,
    // or preferring normal 5 when both exist; here we emit each distinct Tile variant present in hand14)
    let mut discard_tiles: Vec<Tile> = Vec::with_capacity(14);
    for k in 0..NUM_TILES {
        let c = hand14.counts[k];
        if c == 0 {
            continue;
        }
        let aka_bit = kind_akadora_bit(k);
        let has_red = aka_bit != 0 && (hand14.akadora & aka_bit) != 0;
        if has_red {
            if c > 1 {
                discard_tiles.push(Tile::normal(k as u8));
            }
            discard_tiles.push(Tile::new(k as u8, true));
        } else {
            discard_tiles.push(Tile::normal(k as u8));
        }
    }

    let mut candidates = Vec::with_capacity(discard_tiles.len());
    let mut best_ev = 0.0f64;

    for disc in discard_tiles {
        let mut h13 = *hand14;
        let _ = h13.remove_tile(disc);
        let sh13 = shanten(&h13.counts);
        let (wall, _) = solver.wall_for_hand(&h13);
        let uk = ukeire(&h13.counts, &wall);
        let cand_discarded_mask = river_mask | (1u64 << disc.kind);
        let is_furiten = sh13 == 0 && is_tenpai_furiten(&h13.counts, cand_discarded_mask);

        let allow_ev = sh13 <= options.max_ev_shanten
            && (options.evaluate_backtrack_at_root || sh13 <= cur_sh);

        let (ev_computed, ev_val, wp_val, tp_val, dp_fur_tp) = if allow_ev && !solver.is_cancelled()
        {
            let vec = if sh13 == 0 {
                solver.eval_tenpai_riichi(&h13, turn == 1, cand_discarded_mask)
            } else {
                let budget = if options.allow_tegawari {
                    if sh13 == 1 {
                        2
                    } else {
                        1
                    }
                } else if sh13 <= 2 && options.improve_1shanten {
                    1
                } else {
                    0
                };
                solver.eval_hand_13(h13, sh13, budget, cand_discarded_mask)
            };
            let te = vec[rem_draws];
            (
                true,
                te.expected_score as f64,
                te.win_prob as f64,
                te.tenpai_prob as f64,
                te.furiten_tenpai_prob as f64,
            )
        } else {
            (false, 0.0, 0.0, if sh13 == 0 { 1.0 } else { 0.0 }, 0.0)
        };

        let furiten_prob = if is_furiten {
            1.0
        } else if ev_computed && solver.tracks_furiten() {
            if tp_val > 1e-6 {
                (dp_fur_tp / tp_val).clamp(0.0, 1.0)
            } else {
                0.0
            }
        } else if sh13 == 1 {
            estimate_1shanten_furiten_prob(&h13, &wall, &uk, cand_discarded_mask)
        } else {
            0.0
        };

        if ev_computed && ev_val > best_ev {
            best_ev = ev_val;
        }

        let avg_win_score = if wp_val > 1e-9 { ev_val / wp_val } else { 0.0 };

        candidates.push(DiscardAnalysis {
            discard: disc,
            shanten: sh13,
            ukeire_tiles: uk.tiles.iter().map(|t| t.kind).collect(),
            ukeire_count: uk.total_count,
            is_furiten,
            furiten_prob,
            ev_computed,
            expected_score: ev_val,
            win_prob: wp_val,
            tenpai_prob: tp_val,
            avg_win_score,
            ev_loss: 0.0,
            grade: AssistGrade::Optimal,
        });
    }

    // Assign EV loss and HMR assist grades
    for cand in &mut candidates {
        if cand.ev_computed {
            cand.ev_loss = (best_ev - cand.expected_score).max(0.0);
            cand.grade = AssistGrade::from_ratio(cand.expected_score, best_ev);
        } else {
            cand.ev_loss = 0.0;
            cand.grade = AssistGrade::Fair;
        }
    }

    // Sort: EV computed first (desc EV), then shanten asc, then ukeire desc, then classic HMR tie-break
    candidates.sort_by(|a, b| {
        b.ev_computed
            .cmp(&a.ev_computed)
            .then_with(|| {
                if a.ev_computed && (b.expected_score - a.expected_score).abs() > 1e-4 {
                    b.expected_score
                        .partial_cmp(&a.expected_score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.shanten.cmp(&b.shanten))
            .then_with(|| b.ukeire_count.cmp(&a.ukeire_count))
            .then_with(|| {
                TIE_BREAK_ORDER[a.discard.kind as usize]
                    .cmp(&TIE_BREAK_ORDER[b.discard.kind as usize])
            })
            .then_with(|| a.discard.is_red.cmp(&b.discard.is_red))
    });

    HandAnalysisResult {
        current_shanten: cur_sh,
        turn,
        max_turns,
        best_ev,
        candidates,
        states_visited: solver.cache.len(),
        truncated: solver.truncated,
    }
}

/// Evaluates **Riichi Judgment (リーチ？)** on a 13-tile Tenpai hand at `turn`:
/// compares immediate Riichi EV against staying Dama (open to tegawari & optional later Riichi).
#[allow(clippy::too_many_arguments)]
pub fn evaluate_riichi_decision(
    hand13: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    rules: &Rules,
    options: &EvOptions,
) -> RiichiDecisionResult {
    if shanten(&hand13.counts) != 0 {
        return RiichiDecisionResult {
            is_tenpai: false,
            is_furiten: false,
            riichi_ev: 0.0,
            riichi_win_prob: 0.0,
            riichi_avg_win_score: 0.0,
            dama_ev: 0.0,
            dama_win_prob: 0.0,
            dama_avg_win_score: 0.0,
            recommend_riichi: false,
            ev_diff: 0.0,
        };
    }

    let river_mask = discarded_mask & ALL_TILES_MASK;
    let hand_is_furiten = is_tenpai_furiten(&hand13.counts, river_mask);

    let solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        visible_outside,
        visible_akadora,
        None,
    );
    let max_turns = solver.max_turns;
    let rem_draws = (max_turns.saturating_sub(turn as usize)).min(MAX_TURNS_CAP);

    let riichi_vec = solver.eval_tenpai_riichi(hand13, turn == 1, river_mask);
    let r_eval = riichi_vec[rem_draws];

    // Turn-layered DP for Dama (may win Dama Tsumo/Ron, or improve tenpai / escape furiten & choose Riichi vs Dama)
    let mut dama_cache: FxHashMap<(u128, u64), (f64, f64)> = FxHashMap::default();
    // Pre-cache riichi evals per (tenpai hand, discarded_mask) for speed
    let mut riichi_cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]> =
        FxHashMap::default();

    fn eval_dama(
        solver: &EvSolver<'_>,
        hand: HandCounts,
        rem: usize,
        discarded_mask: u64,
        dama_cache: &mut FxHashMap<(u128, u64), (f64, f64)>,
        riichi_cache: &mut FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    ) -> (f64, f64) {
        if rem == 0 {
            return (0.0, 0.0);
        }
        let track_fur = solver.tracks_furiten();
        let mask_key = if track_fur { discarded_mask } else { 0 };
        let key = (hand.to_u128_key(rem as u8), mask_key);
        if let Some(&res) = dama_cache.get(&key) {
            return res;
        }
        if dama_cache.len() >= 60_000 {
            // Bound memory on extreme chinitsu tegawari trees
            let r_key = (hand.to_u128_key(0), mask_key);
            let rvec = riichi_cache
                .entry(r_key)
                .or_insert_with(|| solver.eval_tenpai_riichi(&hand, false, discarded_mask));
            return (rvec[rem].expected_score as f64, rvec[rem].win_prob as f64);
        }

        let (wall, total_unseen) = solver.wall_for_hand(&hand);
        if total_unseen == 0 {
            return (0.0, 0.0);
        }

        let is_haitei = rem == 1;
        let next_rem = rem - 1;
        let inv_r = 1.0 / (total_unseen as f64);
        let is_realistic = solver.is_realistic();
        let realistic_ron = is_realistic && solver.options.realistic_ron;
        let is_furiten = track_fur && is_tenpai_furiten(&hand.counts, discarded_mask);
        let opp_surv = if solver.use_cutoff() {
            let table_turn = solver.max_turns.saturating_sub(rem) + 1;
            1.0 - houou_opponent_cutoff_hazard(table_turn)
        } else {
            1.0
        };

        // In Realistic 4P with Ron enabled, compute opponent Ron win chance on Dama this turn.
        // Only tiles that yield a valid yaku on closed Ron (`score_hand(..., is_tsumo: false)`) count!
        let mut ron_turn_prob = 0.0f64;
        let mut ron_turn_ev = 0.0f64;
        if realistic_ron && !is_furiten {
            let k_dama = if solver.options.realistic_k_dama.is_finite() {
                solver.options.realistic_k_dama.clamp(1.0, 4.0)
            } else {
                DEFAULT_REALISTIC_K_DAMA
            };
            let ron_mult = (k_dama - 1.0).max(0.0);
            if ron_mult > 1e-9 {
                let uk = ukeire(&hand.counts, &wall);
                let mut u_ron = 0.0f64;
                let mut weighted_ron_pts = 0.0f64;
                for ut in &uk.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    let aka_bit = kind_akadora_bit(c);
                    let can_draw_red = solver.rules.akadora
                        && solver.rules.mode.allows_akadora(c)
                        && aka_bit != 0
                        && (hand.akadora & aka_bit) == 0
                        && (solver.visible_akadora & aka_bit) == 0;
                    let splits: [(u8, bool); 2] = if can_draw_red {
                        [(1, true), (rem_c - 1, false)]
                    } else {
                        [(rem_c, false), (0, false)]
                    };
                    for &(w, is_red) in &splits {
                        if w == 0 {
                            continue;
                        }
                        let mut h14 = hand;
                        h14.counts[c] += 1;
                        if is_red {
                            h14.akadora |= aka_bit;
                        }
                        let dora = count_dora(&h14.counts, solver.dora_indicators);
                        let ctx_r = WinContext {
                            win_tile: c as u8,
                            is_tsumo: false,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei,
                            is_tenhou: false,
                            dora,
                            akadora: h14.akadora_count(),
                            uradora: 0,
                        };
                        if let Some(s) = score_hand(&h14.counts, &ctx_r, solver.rules) {
                            u_ron += w as f64;
                            weighted_ron_pts += (w as f64) * (s.points as f64);
                        }
                    }
                }
                if u_ron > 0.0 {
                    let p_r_single = (u_ron * inv_r).min(1.0);
                    ron_turn_prob = 1.0 - (1.0 - p_r_single).powf(ron_mult);
                    ron_turn_ev = ron_turn_prob * (weighted_ron_pts / u_ron);
                }
            }
        }

        // In Solo furiten mode (or Realistic4p with Ron OFF + Furiten ON), scale direct Dama Tsumo
        // wins with the same saturation-aware ratio used for furiten Riichi.
        let dama_win_scale = if !realistic_ron && is_furiten {
            let uk = ukeire(&hand.counts, &wall);
            let p_stay = if uk.total_count == 0 {
                0.0
            } else {
                let p_step = ((uk.total_count as f64) * inv_r).min(1.0);
                1.0 - (1.0 - p_step).powi(rem as i32)
            };
            let k_val = if is_realistic {
                solver.options.realistic_k_riichi
            } else {
                solver.options.furiten_k
            };
            furiten_penalty_ratio(p_stay, k_val)
        } else {
            1.0
        };

        let mut draw_ev = 0.0f64;
        let mut draw_wp = 0.0f64;

        // Baseline tsumogiri staying dama
        let (stay_ev, stay_wp) = eval_dama(
            solver,
            hand,
            next_rem,
            discarded_mask,
            dama_cache,
            riichi_cache,
        );

        for c in 0..NUM_TILES {
            let rem_c = wall[c];
            if rem_c == 0 || hand.counts[c] >= 4 {
                continue;
            }
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = solver.rules.akadora
                && solver.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (solver.visible_akadora & aka_bit) == 0;

            let splits: [(u8, bool); 2] = if can_draw_red {
                [(1, true), (rem_c - 1, false)]
            } else {
                [(rem_c, false), (0, false)]
            };

            for &(w, is_red) in &splits {
                if w == 0 {
                    continue;
                }
                let mut h14 = hand;
                h14.counts[c] += 1;
                if is_red {
                    h14.akadora |= aka_bit;
                }

                let sh14 = shanten(&h14.counts);
                if sh14 == -1 {
                    // Win by Dama Tsumo!
                    let dora = count_dora(&h14.counts, solver.dora_indicators);
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei,
                        is_tenhou: false,
                        dora,
                        akadora: h14.akadora_count(),
                        uradora: 0,
                    };
                    if let Some(s) = score_hand(&h14.counts, &ctx, solver.rules) {
                        draw_ev += (w as f64) * inv_r * (s.points as f64) * dama_win_scale;
                        draw_wp += (w as f64) * inv_r * dama_win_scale;
                    }
                    continue;
                }

                // Non-winning draw: consider tsumogiri (stay dama or declare riichi) AND tegawari discards keeping tenpai
                let mut best_ev = stay_ev;
                let mut best_wp = stay_wp;

                // Also check declaring riichi on the same hand (tsumogiri -> riichi)
                let self_r_key = (hand.to_u128_key(0), mask_key);
                let r_self = riichi_cache
                    .entry(self_r_key)
                    .or_insert_with(|| solver.eval_tenpai_riichi(&hand, false, discarded_mask));
                if (r_self[next_rem].expected_score as f64) > best_ev {
                    best_ev = r_self[next_rem].expected_score as f64;
                    best_wp = r_self[next_rem].win_prob as f64;
                }

                // Check tegawari discards (discard d != c keeping tenpai)
                if next_rem > 0 {
                    for d in 0..NUM_TILES {
                        if d == c || h14.counts[d] == 0 {
                            continue;
                        }
                        let mut h13 = h14;
                        h13.counts[d] -= 1;
                        let d_aka = kind_akadora_bit(d);
                        if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                            h13.akadora &= !d_aka;
                        }
                        if shanten(&h13.counts) == 0 {
                            let next_mask = if track_fur {
                                discarded_mask | (1u64 << d)
                            } else {
                                0
                            };
                            let next_mask_key = if track_fur { next_mask } else { 0 };
                            // Option 1: Riichi after tegawari
                            let rk = (h13.to_u128_key(0), next_mask_key);
                            let rv = riichi_cache.entry(rk).or_insert_with(|| {
                                solver.eval_tenpai_riichi(&h13, false, next_mask)
                            });
                            let r_ev = rv[next_rem].expected_score as f64;
                            let r_wp = rv[next_rem].win_prob as f64;
                            if r_ev > best_ev {
                                best_ev = r_ev;
                                best_wp = r_wp;
                            }
                            // Option 2: Stay Dama after tegawari (allow up to 6 rem steps deep to keep instant)
                            if next_rem <= 6 {
                                let (d_ev, d_wp) = eval_dama(
                                    solver,
                                    h13,
                                    next_rem,
                                    next_mask,
                                    dama_cache,
                                    riichi_cache,
                                );
                                if d_ev > best_ev {
                                    best_ev = d_ev;
                                    best_wp = d_wp;
                                }
                            }
                        }
                    }
                }

                draw_ev += (w as f64) * inv_r * best_ev * opp_surv;
                draw_wp += (w as f64) * inv_r * best_wp * opp_surv;
            }
        }

        let total_ev = ron_turn_ev + (1.0 - ron_turn_prob) * draw_ev;
        let total_wp = ron_turn_prob + (1.0 - ron_turn_prob) * draw_wp;

        dama_cache.insert(key, (total_ev, total_wp));
        (total_ev, total_wp)
    }

    let (dama_ev, dama_wp) = eval_dama(
        &solver,
        *hand13,
        rem_draws,
        river_mask,
        &mut dama_cache,
        &mut riichi_cache,
    );
    let riichi_ev = r_eval.expected_score as f64;
    let riichi_wp = r_eval.win_prob as f64;

    RiichiDecisionResult {
        is_tenpai: true,
        is_furiten: hand_is_furiten,
        riichi_ev,
        riichi_win_prob: riichi_wp,
        riichi_avg_win_score: if riichi_wp > 1e-9 {
            riichi_ev / riichi_wp
        } else {
            0.0
        },
        dama_ev,
        dama_win_prob: dama_wp,
        dama_avg_win_score: if dama_wp > 1e-9 {
            dama_ev / dama_wp
        } else {
            0.0
        },
        recommend_riichi: riichi_ev >= dama_ev,
        ev_diff: riichi_ev - dama_ev,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tile::HandCounts;
    use rand::rngs::SmallRng;
    use rand::{Rng, SeedableRng};

    #[test]
    fn test_tenpai_exact_closed_form_and_boundary() {
        // Turn 18 (0 draws left) on a tenpai hand: tenpai_prob = 1.0, win_prob = 0.0, ev = 0.0
        let h14 = HandCounts::from_mpsz("123m456p789s23p551z").unwrap();
        let rules = Rules::classic_hmr();
        let opts = EvOptions::default();

        let res_end = analyze_discards(&h14, &[0], &[0; NUM_TILES], 0, 0, 18, &rules, &opts, None);
        let best_end = &res_end.candidates[0];
        assert_eq!(best_end.shanten, 0);
        assert!((best_end.tenpai_prob - 1.0).abs() < 1e-6);
        assert!((best_end.win_prob - 0.0).abs() < 1e-6);

        // Turn 17 (1 draw left): discard 1z leaves 23456p sanmenchan (1p/4p/7p -> 4+3+4 = 11 waits out of 122 unseen tiles)
        let mut vis = [0u8; NUM_TILES];
        vis[0] = 1; // 1m dora indicator visible
        let res_17 = analyze_discards(&h14, &[0], &vis, 0, 0, 17, &rules, &opts, None);
        let best_17 = &res_17.candidates[0];
        assert_eq!(best_17.discard.kind, 27); // 1z
        assert_eq!(best_17.ukeire_count, 11);
        assert!((best_17.win_prob - (11.0 / 122.0)).abs() < 1e-6);
    }

    #[test]
    fn test_1_shanten_boundary_turn_17() {
        // 1-shanten after discarding 7z: 123m 456p 23s 78s 5p 11z + 7z
        let h14 = HandCounts::from_mpsz("123m456p5p2378s117z").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[26] = 1; // 9s dora indicator
        let rules = Rules::classic_hmr();
        let opts = EvOptions::default();

        // At turn 17 (1 draw left): tenpai_prob = ukeire / 122, win_prob = 0
        let res = analyze_discards(&h14, &[26], &vis, 0, 0, 17, &rules, &opts, None);
        let best = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 33)
            .unwrap();
        assert_eq!(best.shanten, 1);
        let expected_tp = (best.ukeire_count as f64) / 122.0;
        assert!((best.tenpai_prob - expected_tp).abs() < 1e-6);
        assert!((best.win_prob - 0.0).abs() < 1e-6);
    }

    #[test]
    fn test_ev_converges_to_monte_carlo() {
        // Verify 1-shanten analytical EV matches with-replacement Monte Carlo within 3 sigma
        let h14 = HandCounts::from_mpsz("123m456p2378s45p88m").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[33] = 1; // Red dragon indicator (dora = White dragon, irrelevant to hand)
        let mut rules = Rules::classic_hmr();
        rules.tenpai_exact_without_replacement = false; // match with-replacement MC exactly
        let opts = EvOptions::default();

        let turn = 10u8;
        let res = analyze_discards(&h14, &[33], &vis, 0, 0, turn, &rules, &opts, None);
        // Pick a clear candidate discard (e.g., discard 4p or 5p? Wait 45p + 23s + 78s + 88m is 1-shanten!)
        // Wait: 123m (meld) + 456p (meld) + 45p (taatsu) + 23s (taatsu) + 78s (taatsu) + 88m (pair) = 14 tiles, 1-shanten!
        // Discard 2s -> 123m 456p 45p 78s 88m 3s (1-shanten, waits 3p/6p/6s/9s)
        let cand = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 19)
            .unwrap(); // 2s
        assert_eq!(cand.shanten, 1);

        let mut h13 = h14;
        h13.remove_tile(Tile::normal(19)).unwrap();

        // Build unseen pool
        let mut pool_tiles = Vec::new();
        for k in 0..NUM_TILES {
            let cnt = 4u8.saturating_sub(h13.counts[k]).saturating_sub(vis[k]);
            for _ in 0..cnt {
                pool_tiles.push(k as u8);
            }
        }
        let r_len = pool_tiles.len();

        let mut rng = SmallRng::seed_from_u64(9999);
        let trials = 120_000usize;
        let mut tp_hits = 0usize;
        let mut win_hits = 0usize;
        let rem_draws = (rules.max_turns - turn) as usize;

        for _ in 0..trials {
            let mut cur = h13;
            let mut in_tenpai = false;
            let mut won = false;
            for step in 0..rem_draws {
                let draw_k = if !in_tenpai {
                    pool_tiles[rng.gen_range(0..r_len)]
                } else {
                    // Draw from unseen of cur
                    let mut p = Vec::with_capacity(122);
                    for k in 0..NUM_TILES {
                        let c = 4u8.saturating_sub(cur.counts[k]).saturating_sub(vis[k]);
                        for _ in 0..c {
                            p.push(k as u8);
                        }
                    }
                    p[rng.gen_range(0..p.len())]
                };

                let mut h_next = cur;
                h_next.counts[draw_k as usize] += 1;
                if in_tenpai {
                    if shanten(&h_next.counts) == -1 {
                        won = true;
                        break;
                    }
                } else if shanten(&h_next.counts) == 0 {
                    // Discard 3s (kind 20) to enter tenpai
                    h_next.counts[20] -= 1;
                    if shanten(&h_next.counts) == 0 {
                        cur = h_next;
                        in_tenpai = true;
                    }
                }
                let _ = step;
            }
            if in_tenpai {
                tp_hits += 1;
            }
            if won {
                win_hits += 1;
            }
        }

        let mc_tp = (tp_hits as f64) / (trials as f64);
        let mc_wp = (win_hits as f64) / (trials as f64);
        // Note: DP can also discard 8m or other tile on certain draws (e.g. drawing 3s -> pair!),
        // so DP tenpai_prob >= naive fixed-discard-3s MC, and for win_prob very close.
        assert!(
            cand.tenpai_prob >= mc_tp - 0.01 && (cand.tenpai_prob - mc_tp).abs() < 0.04,
            "DP tp={:.4}, MC tp={:.4}",
            cand.tenpai_prob,
            mc_tp
        );
        assert!(
            (cand.win_prob - mc_wp).abs() < 0.03,
            "DP wp={:.4}, MC wp={:.4}",
            cand.win_prob,
            mc_wp
        );
    }

    #[test]
    fn test_riichi_vs_dama_decision() {
        // Tenpai hand: 234m 456p 678s 23s 55p (ryanmen 1s/4s, pinfu tanyao) at turn 6
        let h13 = HandCounts::from_mpsz("234m45556p23678s").unwrap();
        let res = evaluate_riichi_decision(
            &h13,
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            6,
            &Rules::mahjong_soul(),
            &EvOptions::default(),
        );
        assert!(res.is_tenpai);
        assert!(!res.is_furiten);
        assert!(res.riichi_ev > 0.0);
        assert!(res.dama_ev > 0.0);
        // With 12 draws left and no yakuman/haneman already locked in, Riichi should beat Dama
        assert!(res.recommend_riichi);
    }

    #[test]
    fn test_furiten_penalty_ratio_bounds() {
        // Limit as p -> 0 approaches 1/k
        assert!((furiten_penalty_ratio(1e-10, 4.0) - 0.25).abs() < 1e-6);
        assert!((furiten_penalty_ratio(1e-10, 3.0) - (1.0 / 3.0)).abs() < 1e-6);
        // Wide waits saturate upward (0.65 / (1 - 0.35^4) ≈ 0.66)
        let wide = furiten_penalty_ratio(0.65, 4.0);
        assert!(wide > 0.64 && wide < 0.68, "wide={}", wide);
        // Narrow waits stay near 1/k (0.10 / (1 - 0.90^4) ≈ 0.29)
        let narrow = furiten_penalty_ratio(0.10, 4.0);
        assert!(narrow > 0.28 && narrow < 0.31, "narrow={}", narrow);
        // Monotonic in p
        assert!(furiten_penalty_ratio(0.50, 3.0) > furiten_penalty_ratio(0.20, 3.0));
    }

    #[test]
    fn test_furiten_river_and_dora_distinction() {
        // Symmetric tenpai choice: 23m + 23p + 456s + 789s + 55s -> discard 2m/3m? Better:
        // 123s 789s 55s + 23m + 67p -> Wait: 14 tiles with choice of 23m (wait 1m/4m) vs 23p (wait 1p/4p):
        // Hand: 234m 234p 789s 55s + 3m + 3p? No, simplest tenpai choice:
        // 23m 456s 789s 55s 67p + 1z -> 14 tiles (1-shanten). Instead give tenpai choice:
        // 2345m 567s 789s 23p 88p? No, 3456m gives choice of discarding 3m (wait 4m/7m? no 3m leaves 456m).
        // Use 23m (wait 1m/4m) vs 67m (wait 5m/8m): 234567m 456p 789s 88p -> wait:
        // 2345m 678s 456p 88p + 2m + 7m -> 14 tiles!
        // Actually easiest exact tenpai hand with 2 symmetric discards:
        // 123s 456s 88p + 234m + 567p -> completed! Replace 4m,7p:
        // 123s 456s 88p + 23m + 5p + 6p + 7p? Wait: 2345m (discard 2m -> wait 3/6m; discard 5m -> wait 1/4m)
        // Hand14 = 2345m 456p 789s 234s 88p? Count = 4+3+3+3+2 = 15. Drop 1 tile:
        // Hand14 = 2345m 456p 789s 88p + 1z? No, 2345m + 456p + 789s + 88p = 12 tiles!
        // Add 123p? 15 tiles. Wait: 3 melds (9) + 1 pair (2) + 3 tiles? No, 14 tiles = 3 melds (9) + 5 tiles (pair + 3).
        // Nobetan: 2345m + 456p + 789s + 234s = 13 tiles + 8p = 14! No, 4+3+3+3=13, add 2m -> 22345m 456p 789s 234s!
        // Check 22345m:
        // - Discard 2m -> 2345m (wait 2m/5m tanki, 4 tiles each -> 6 tiles)
        // - Discard 5m -> 2234m (wait 2m/5m? No, 22 + 34 -> wait 2m/5m)
        // Even better: 1234m 456p 789s 22s + 5p? Wait:
        // 456p 789s 222s 23m 67p -> 13 tiles, add 9z? No!
        // To have TWO distinct tenpai waits from 14 tiles:
        // 3 melds (9) + 5 tiles that can form pair+taatsu two ways:
        // e.g. 22m + 34m + 5p (no) -> 22m + 33p + 45p? Wait: 3345p + 22m = 6 tiles.
        // 2 melds (6) + 8 tiles = 14 tiles: 23m (2) + 23p (2) + 55s (2) + ... no, that's 1-shanten.
        // 3 melds (9) + 5 tiles: `23456m` = 5 tiles? Discard 2m -> 3456m (tanki 3m/6m); discard 6m -> 2345m (tanki 2m/5m)!
        // Let's verify `23456m 456p 789s 234s`: 5 + 3 + 3 + 3 = 14 tiles!
        // - Discard 2m (kind 1) -> `3456m 456p 789s 234s` -> tenpai waiting 3m (kind 2) / 6m (kind 5)!
        // - Discard 6m (kind 5) -> `2345m 456p 789s 234s` -> tenpai waiting 2m (kind 1) / 5m (kind 4)!
        //Wait: 2m is wait of 2345m, and 6m is wait of 3456m, so discarding 2m leaves 3m/6m (NOT 2m), clean!
        // And discarding 6m leaves 2m/5m (NOT 6m), clean!
        let h14 = HandCounts::from_mpsz("23456m456p789s234s").unwrap();
        let mut rules = Rules::classic_hmr();
        rules.akadora = false;

        // Put 3m (kind 2) in dora indicator ONLY (visible_outside[2] = 1, discarded_mask = 0)
        // -> must NOT be flagged as furiten!
        let mut vis_dora = [0u8; NUM_TILES];
        vis_dora[2] = 1;
        let opts_pen = EvOptions {
            furiten_mode: FuritenMode::Penalize,
            furiten_k: 3.0,
            ..EvOptions::default()
        };
        let res_dora = analyze_discards(&h14, &[2], &vis_dora, 0, 0, 6, &rules, &opts_pen, None);
        let c_disc_2m = res_dora
            .candidates
            .iter()
            .find(|c| c.discard.kind == 1)
            .unwrap();
        assert_eq!(c_disc_2m.shanten, 0);
        assert!(
            !c_disc_2m.is_furiten,
            "dora indicator must not trigger furiten"
        );

        // Now put 3m (kind 2) in player's river (discarded_mask = 1 << 2)
        // -> discarding 2m (waiting 3m/6m) IS furiten and loses badly to discarding 6m (waiting 2m/5m)!
        let river_3m = 1u64 << 2;
        let res_fur = analyze_discards(
            &h14,
            &[33],
            &vis_dora,
            0,
            river_3m,
            6,
            &rules,
            &opts_pen,
            None,
        );
        let c_fur = res_fur
            .candidates
            .iter()
            .find(|c| c.discard.kind == 1)
            .unwrap(); // discard 2m -> wait 3m/6m
        let c_clean = res_fur
            .candidates
            .iter()
            .find(|c| c.discard.kind == 5)
            .unwrap(); // discard 6m -> wait 2m/5m
        assert!(c_fur.is_furiten);
        assert!(!c_clean.is_furiten);
        assert!(
            c_clean.expected_score > c_fur.expected_score * 1.5,
            "clean EV ({:.1}) should strongly beat furiten EV ({:.1})",
            c_clean.expected_score,
            c_fur.expected_score
        );

        // Even if all 4 copies of 3m are dead (3 in visible_outside + 1 in hand -> 0 remaining),
        // waiting on 3m/6m with 3m in river is STILL furiten!
        let mut h13_dead = h14;
        h13_dead.remove_tile(Tile::normal(1)).unwrap(); // 3456m 456p 789s 234s (1 copy of 3m in hand)
        assert!(is_tenpai_furiten(&h13_dead.counts, river_3m));
    }

    #[test]
    fn test_furiten_future_branch_and_riichi_escape() {
        // 1-shanten hand where discarding 6m poisons future 45m -> 3m/6m tenpai branches:
        // Compare EV of discarding 6m (kind 5) with FuritenMode::Ignore vs FuritenMode::Penalize
        let h14 = HandCounts::from_mpsz("4566m23p789s234s88p").unwrap();
        let rules = Rules::classic_hmr();
        let opts_ign = EvOptions {
            furiten_mode: FuritenMode::Ignore,
            ..EvOptions::default()
        };
        let opts_pen = EvOptions {
            furiten_mode: FuritenMode::Penalize,
            furiten_k: 3.0,
            ..EvOptions::default()
        };
        let res_ign = analyze_discards(
            &h14,
            &[33],
            &[0; NUM_TILES],
            0,
            0,
            5,
            &rules,
            &opts_ign,
            None,
        );
        let res_pen = analyze_discards(
            &h14,
            &[33],
            &[0; NUM_TILES],
            0,
            0,
            5,
            &rules,
            &opts_pen,
            None,
        );

        // Discard 3m/6m vs 4m: actually with 4566m 23p 789s 234s 88p -> 456m+6m + 23p + 88p -> 1-shanten (wait 1p/4p for tenpai, or 6m).
        // Let's use 456m + 23p -> wait: if we discard 4p (kind 12) from `45m 234p 789s 234s 88p 1p`...
        // Better: with 1p (kind 9) ALREADY in river, 23p wait (1p/4p) is furiten!
        // 14-tile hand: 23p 45m 789s 234s 88p 12z -> discard 1z leaves 13-tile 1-shanten.
        let river_1p = 1u64 << 9;
        let h14_1sh = HandCounts::from_mpsz("23p45m789s234s88p12z").unwrap();
        let r_ign = analyze_discards(
            &h14_1sh,
            &[33],
            &[0; NUM_TILES],
            0,
            river_1p,
            5,
            &rules,
            &opts_ign,
            None,
        );
        let r_pen = analyze_discards(
            &h14_1sh,
            &[33],
            &[0; NUM_TILES],
            0,
            river_1p,
            5,
            &rules,
            &opts_pen,
            None,
        );
        let ev_ign = r_ign
            .candidates
            .iter()
            .find(|c| c.discard.kind == 27)
            .unwrap()
            .expected_score;
        let ev_pen = r_pen
            .candidates
            .iter()
            .find(|c| c.discard.kind == 27)
            .unwrap()
            .expected_score;
        assert!(
            ev_pen < ev_ign * 0.85,
            "1-shanten EV with furiten 23p branch should drop significantly: pen={:.1}, ign={:.1}",
            ev_pen,
            ev_ign
        );
        let _ = (res_ign, res_pen);

        // Riichi vs Dama on a furiten tenpai with easy tegawari out of furiten:
        // Hand13: 23m 456p 789s 234s 55p (tenpai on 1m/4m), with 1m in river -> furiten!
        // Drawing 2m/3m/5m/6m/4p/6p/etc. can escape furiten via tegawari in Dama!
        let h13_fur = HandCounts::from_mpsz("23m45556p789s234s").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[0] = 1; // 1m in river
        let opts_riichi_pen = EvOptions {
            furiten_mode: FuritenMode::Penalize,
            furiten_k: 3.0,
            ..EvOptions::default()
        };
        let dec_pen = evaluate_riichi_decision(
            &h13_fur,
            &[33],
            &vis,
            0,
            1u64 << 0,
            4,
            &Rules::mahjong_soul(),
            &opts_riichi_pen,
        );
        assert!(dec_pen.is_tenpai);
        assert!(dec_pen.is_furiten);
        // Immediate Riichi EV should be lower than Ignore mode
        let dec_ign = evaluate_riichi_decision(
            &h13_fur,
            &[33],
            &vis,
            0,
            1u64 << 0,
            4,
            &Rules::mahjong_soul(),
            &EvOptions::default(),
        );
        assert!(dec_pen.riichi_ev < dec_ign.riichi_ev * 0.8);
    }

    #[test]
    fn test_1shanten_shape_improvement_24m_beats_12m() {
        // User-reported hand: 124m 12367p 67s 3346z
        // Discarding 1m leaves 24m (can draw 5m -> 45m ryanmen!), whereas discarding 4m leaves 12m.
        let h14 = HandCounts::from_mpsz("124m12367p67s3346z").unwrap();
        let rules = Rules::mahjong_soul();
        let opts = EvOptions {
            improve_1shanten: true,
            ..EvOptions::default()
        };
        let res = analyze_discards(&h14, &[33], &[0; NUM_TILES], 0, 0, 5, &rules, &opts, None);
        let c_1m = res.candidates.iter().find(|c| c.discard.kind == 0).unwrap();
        let c_4m = res.candidates.iter().find(|c| c.discard.kind == 3).unwrap();
        assert_eq!(c_1m.shanten, 2);
        assert_eq!(c_4m.shanten, 2);
        assert!(
            c_1m.expected_score > c_4m.expected_score + 50.0,
            "24m (discard 1m: {:.1}) should beat 12m (discard 4m: {:.1}) due to 5m improvement",
            c_1m.expected_score,
            c_4m.expected_score
        );
        assert!(c_1m.win_prob > c_4m.win_prob);
    }

    #[test]
    fn test_realistic_4p_houou_ron_furiten_and_cutoff() {
        let rules = Rules::mahjong_soul();
        // 1. Furiten in Realistic4p drops to Tsumo-only (strictly lower EV than clean symmetric wait)
        let h14 = HandCounts::from_mpsz("23456m456p789s234s").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[2] = 1; // 3m in river
        let opts_r4p = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        };
        let res = analyze_discards(&h14, &[33], &vis, 0, 1u64 << 2, 6, &rules, &opts_r4p, None);
        let c_fur = res.candidates.iter().find(|c| c.discard.kind == 1).unwrap(); // discard 2m -> wait 3m/6m
        let c_clean = res.candidates.iter().find(|c| c.discard.kind == 5).unwrap(); // discard 6m -> wait 2m/5m
        assert!(c_fur.is_furiten);
        assert!(!c_clean.is_furiten);
        assert!(c_clean.expected_score > c_fur.expected_score * 1.4);

        // 2. Cutoff hazard lowers win_prob compared to realistic_cutoff: false
        let opts_no_cut = EvOptions {
            ev_model: EvModel::Realistic4p,
            realistic_cutoff: false,
            ..EvOptions::default()
        };
        let res_no_cut = analyze_discards(
            &h14,
            &[33],
            &vis,
            0,
            1u64 << 2,
            6,
            &rules,
            &opts_no_cut,
            None,
        );
        let c_clean_nc = res_no_cut
            .candidates
            .iter()
            .find(|c| c.discard.kind == 5)
            .unwrap();
        assert!(c_clean.win_prob < c_clean_nc.win_prob * 0.85);

        // 3. Yakuless Dama hand in Realistic4p cannot Ron -> Riichi strongly beats Dama
        let h13_noyaku = HandCounts::from_mpsz("123m456p789s13s88p").unwrap(); // kanchan 2s, no yaku
        let dec = evaluate_riichi_decision(
            &h13_noyaku,
            &[33],
            &[0; NUM_TILES],
            0,
            0,
            6,
            &rules,
            &opts_r4p,
        );
        assert!(dec.recommend_riichi);
        assert!(
            dec.riichi_ev > dec.dama_ev + 50.0,
            "riichi={:.1}, dama={:.1}",
            dec.riichi_ev,
            dec.dama_ev
        );
        // On turn 17 (last draw, no delayed Riichi option), Riichi beats yakuless Dama by > 2x
        let dec_last = evaluate_riichi_decision(
            &h13_noyaku,
            &[33],
            &[0; NUM_TILES],
            0,
            0,
            17,
            &rules,
            &opts_r4p,
        );
        assert!(dec_last.recommend_riichi);
        assert!(
            dec_last.riichi_ev > dec_last.dama_ev * 2.0,
            "last turn riichi={:.1}, dama={:.1}",
            dec_last.riichi_ev,
            dec_last.dama_ev
        );
    }
}
