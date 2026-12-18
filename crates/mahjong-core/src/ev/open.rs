//! Open-hand dynamic-programming EV solver and Chii / Pon / Daiminkan call judgment.
//!
//! Responsibilities & invariants:
//! - Evaluates open hands (`1..=4` called melds) and call-enabled closed hands (`0` called melds)
//!   using a 4-substep per-turn Bellman transition (Shimocha Pon -> Toimen Pon -> Kamicha
//!   Pon/Chi -> Self Draw in 4P; Shimocha Pon -> Kamicha Pon -> Self Draw in 3P Sanma).
//! - Enforces exact open-hand scoring (`score_hand_with_melds`: kuisagari `-1` han, Kuitan,
//!   open fu + 30-fu floor, closed-only yaku excluded, yakunashi waits score `0`).
//! - Enforces `kuikae` (swap-calling) discard restrictions under `rules.kuikae_allowed`.
//! - Never runs under `EvModel::Solo` (Classic Solo remains 100% isolated).

use super::calibration::{
    competing_risks_split, effective_cutoff_hazard, furiten_penalty_ratio, wait_ron_weight,
    EvModelConfig,
};
use super::furiten::{connected_tiles_mask, is_tenpai_furiten_with_melds, yaochuu_count};
use super::solver::{build_base_pool, EvSolver};
use super::{EvOptions, FuritenMode, TurnEval, ALL_TILES_MASK, MAX_TURNS_CAP};
use crate::meld::{pack_melds_dp_key, CallFrom, CalledMeld};
use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_melds, expected_score_with_unknown_indicators_and_melds, WinContext,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{
    indicator_to_dora_for, kind_akadora_bit, tile_rank, HandCounts, Tile, NUM_TILES,
    TIE_BREAK_ORDER, TILE_NORTH,
};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

/// Published Tenhou Houou 4P (2016–2020, NPMahjong log analysis) Turn-8 open-hand tenpai
/// probability indexed by visible open meld count (`0..=4`).
///
/// - 0 calls: `0.000` (silent Dama; no visible call signal)
/// - 1 call:  `0.268` (Turn 6: 15.8%, Turn 8: 26.8%, Turn 12: 45.8%)
/// - 2 calls: `0.533` (Turn 6: 40.9%, Turn 8: 53.3%, Turn 12: 69.0%)
/// - 3 calls: `0.885` (Turn 6: 83.4%, Turn 8: 88.5%, Turn 12: 91.9%)
/// - 4 calls: `0.950` (near-certain naked tanki tenpai; bounded below 1.0 for 0-shanten vs karaten)
pub const HOUOU_OPEN_TENPAI_PROB_T8: [f64; 5] = [0.0, 0.268, 0.533, 0.885, 0.950];

/// Published Tenhou Houou 4P (2016–2020) ratio of non-dealer open-hand average win value
/// (`3,788 pts`) to non-dealer Riichi average win value (`6,650 pts`), used to weight opponent
/// folding intensity against visible open hands relative to declared Riichi.
pub const HOUOU_OPEN_TO_RIICHI_VALUE_RATIO: f64 = 3788.0 / 6650.0;

/// Cumulative defensive hand-shrinkage penalty (pts) indexed by open meld count (`0..=4`),
/// anchored to published Tenhou Houou 4P (2016–2020) Riichi-defense deal-in statistics:
///
/// - Published anchor (`0 -> 2` calls): facing an opponent Riichi, 0-call players deal in
///   `8.3%` vs. `14.7%` for 2-call players (`+6.4%`). Multiplying by 3-opponent Riichi exposure
///   (`~0.43`, from published `~18.5%` per-player Riichi rate) and weighted Houou Riichi payout
///   (`0.75 * 6650 + 0.25 * 9975 ≈ 7481 pts`) gives `+206 pts` Riichi-only risk, plus `~94 pts`
///   from non-Riichi open-hand opponent wins (`~33%` call rate, `~4260` weighted payout) ≈ `300 pts`.
/// - Convex shape (`[0, 120, 300, 520, 780]`, marginal `120 / 180 / 220 / 260`): matches Houou
///   analyses showing 1 call (`10` closed tiles) preserves most safe-tile flexibility whereas
///   2–4 calls (`7 -> 4 -> 1` tiles) sharply deplete safe tiles (`1 / 3 / 4`-call points are
///   convexly bridged around the published 2-call anchor until Phase 3 self-play measures all 5).
pub const DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY: [f64; 5] = [0.0, 120.0, 300.0, 520.0, 780.0];

/// Default maximum shanten for live open-hand DP search.
pub const DEFAULT_MAX_OPEN_SHANTEN: i8 = 2;

/// Default cache cap for open-hand DP states.
pub const DEFAULT_MAX_OPEN_STATES: usize = 30_000;

/// Options controlling open-hand DP and call judgment evaluation.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct CallEvalOptions {
    /// Maximum shanten to run open-hand DP on (default `2`).
    pub max_open_shanten: i8,
    /// Hard state cap on the open DP cache (default `30_000`).
    pub max_open_states: usize,
    /// Optional explicit defense shrinkage penalty (pts) for opening/shrinking the hand.
    /// When `None`, uses the marginal delta from `DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY`.
    pub defense_penalty_override: Option<f64>,
}

impl Default for CallEvalOptions {
    fn default() -> Self {
        Self {
            max_open_shanten: DEFAULT_MAX_OPEN_SHANTEN,
            max_open_states: DEFAULT_MAX_OPEN_STATES,
            defense_penalty_override: None,
        }
    }
}

/// Summary EV metrics for an open (or call-enabled) hand.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct OpenEvalSummary {
    pub ev_computed: bool,
    pub shanten: i8,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    /// Expected cumulative future open-call defense shrinkage cost subtracted from `expected_score`.
    #[serde(default)]
    pub call_defense_cost: f64,
    pub is_furiten: bool,
    pub states_visited: usize,
    pub truncated: bool,
}

/// Evaluation of a single legal call option (`Chi`, `Pon`, or `Daiminkan`) plus its post-call discard.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallOptionAnalysis {
    pub meld: CalledMeld,
    /// Required post-call discard for `Chi` / `Pon`; `None` for `Daiminkan` (draws Rinshan instead).
    pub discard: Option<Tile>,
    pub shanten_after: i8,
    /// Pure offensive EV before subtracting defensive hand-shrinkage penalty.
    pub raw_ev: f64,
    /// Hand-shrinkage defensive penalty subtracted from `raw_ev`.
    pub defense_penalty: f64,
    /// Net EV (`raw_ev - defense_penalty`).
    pub net_ev: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_diff_vs_pass: f64,
}

/// Ranked comparison between Passing and every legal open call on an offered opponent discard.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallDecisionResult {
    pub pass_ev: f64,
    pub pass_win_prob: f64,
    pub pass_tenpai_prob: f64,
    pub pass_avg_win_score: f64,
    pub options: Vec<CallOptionAnalysis>,
    pub recommend_call: bool,
    pub best_option_index: Option<usize>,
    pub ev_diff: f64,
}

/// Marginal hand-shrinkage defense penalty (pts) when adding one open meld to a hand that
/// currently has `existing_open_melds` open melds (`0..=3`).
#[inline]
pub fn marginal_call_defense_penalty(
    existing_open_melds: usize,
    call_opts: &CallEvalOptions,
) -> f64 {
    if let Some(ov) = call_opts.defense_penalty_override {
        return if ov.is_finite() { ov.max(0.0) } else { 0.0 };
    }
    let cur = existing_open_melds.min(4);
    let next = (existing_open_melds + 1).min(4);
    (DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY[next] - DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY[cur]).max(0.0)
}

/// Effective draw multiplier `k_open` for an open tenpai hand, derived from published Tenhou
/// Houou Turn-8 open-tenpai probabilities (`HOUOU_OPEN_TENPAI_PROB_T8`) and open-vs-Riichi
/// value ratio (`HOUOU_OPEN_TO_RIICHI_VALUE_RATIO = 3788 / 6650`), interpolating linearly
/// between `k_dama` (silent tenpai) and `k_riichi` (declared Riichi):
///
/// `k_open(m) = k_dama - p_tenpai_T8(m) * (3788 / 6650) * max(0, k_dama - k_riichi)`
///
/// At 4P defaults (`k_dama = 3.0`, `k_riichi = 2.2`):
/// - 1 call: `2.88` (~65.3% Ron / 34.7% Tsumo)
/// - 2 calls: `2.76` (~63.8% Ron / 36.2% Tsumo)
/// - 3 calls: `2.60` (~61.5% Ron / 38.5% Tsumo)
///
/// In 3P Sanma, both `k_dama` and `k_riichi` scale their `(k - 1)` opponent terms by `2/3`.
#[inline]
pub fn effective_k_open(
    raw_k_dama: f64,
    raw_k_riichi: f64,
    open_meld_count: usize,
    rules: &Rules,
) -> f64 {
    let base_dama = if raw_k_dama.is_finite() {
        raw_k_dama.clamp(1.0, 4.0)
    } else {
        super::DEFAULT_REALISTIC_K_DAMA
    };
    let base_riichi = if raw_k_riichi.is_finite() {
        raw_k_riichi.clamp(1.0, 4.0)
    } else {
        super::DEFAULT_REALISTIC_K_RIICHI
    };
    let (k_d, k_r) = if rules.sanma {
        (
            (1.0 + (base_dama - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0),
            (1.0 + (base_riichi - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0),
        )
    } else {
        (base_dama, base_riichi)
    };
    let p_tenpai = HOUOU_OPEN_TENPAI_PROB_T8[open_meld_count.min(4)];
    let fold_frac = (p_tenpai * HOUOU_OPEN_TO_RIICHI_VALUE_RATIO).clamp(0.0, 1.0);
    let fold_gap = (k_d - k_r).max(0.0);
    (k_d - fold_frac * fold_gap).clamp(1.0, if rules.sanma { 3.0 } else { 4.0 })
}

/// Enumerates all legal calls (`Pon`, `Daiminkan`, and `Chi` from `Kamicha` in 4P) on
/// `offered_tile` from `from_seat`, returning `(CalledMeld, remaining_closed_hand)` pairs.
///
/// Notes:
/// - For `Chi` and `Pon`, `remaining_closed_hand` has `14 - 3 * new_melds.len()` tiles? No:
///   starting from `13 - 3 * called_melds.len()`, removing 2 tiles from hand leaves
///   `11 - 3 * called_melds.len() == 14 - 3 * (called_melds.len() + 1)` tiles, ready for 1 discard!
/// - For `Daiminkan`, removing 3 tiles from hand leaves `10 - 3 * called_melds.len() ==
///   13 - 3 * (called_melds.len() + 1)` tiles, ready for a Rinshan replacement draw!
pub fn enumerate_legal_calls(
    hand13: &HandCounts,
    called_melds: &[CalledMeld],
    offered_tile: Tile,
    from_seat: CallFrom,
    rules: &Rules,
) -> Vec<(CalledMeld, HandCounts)> {
    let mut out = Vec::new();
    let k = offered_tile.kind as usize;
    if k >= NUM_TILES || called_melds.len() >= 4 || matches!(from_seat, CallFrom::SelfSeat) {
        return out;
    }
    if !rules.allows_kind(k) {
        return out;
    }

    let aka_bit = kind_akadora_bit(k);
    let hand_has_red_k = aka_bit != 0 && (hand13.akadora & aka_bit) != 0;
    let offered_red = if rules.akadora && offered_tile.is_red && aka_bit != 0 {
        1u8
    } else {
        0u8
    };

    // 1. Pon (any opponent, requires >= 2 copies in hand)
    if hand13.counts[k] >= 2 {
        // Option A: consume red 5 from hand (if present and not already offered red)
        if hand_has_red_k && offered_red == 0 {
            let mut rem = *hand13;
            let _ = rem.remove_tile(Tile::new(k as u8, true));
            let _ = rem.remove_tile(Tile::normal(k as u8));
            out.push((
                CalledMeld::Pon {
                    tile: k as u8,
                    from: from_seat,
                    red_count: 1,
                },
                rem,
            ));
            // Option B: if holding >= 3 copies (1 red + 2 normal), also allow Pon with 2 normal 5s
            if hand13.counts[k] >= 3 {
                let mut rem_norm = *hand13;
                let _ = rem_norm.remove_tile(Tile::normal(k as u8));
                let _ = rem_norm.remove_tile(Tile::normal(k as u8));
                out.push((
                    CalledMeld::Pon {
                        tile: k as u8,
                        from: from_seat,
                        red_count: 0,
                    },
                    rem_norm,
                ));
            }
        } else {
            let mut rem = *hand13;
            let _ = rem.remove_tile(Tile::normal(k as u8));
            let _ = rem.remove_tile(Tile::normal(k as u8));
            out.push((
                CalledMeld::Pon {
                    tile: k as u8,
                    from: from_seat,
                    red_count: offered_red,
                },
                rem,
            ));
        }
    }

    // 2. Daiminkan (any opponent, requires 3 copies in hand)
    if hand13.counts[k] == 3 {
        let mut rem = *hand13;
        let mut red_cnt = offered_red;
        if hand_has_red_k {
            let _ = rem.remove_tile(Tile::new(k as u8, true));
            red_cnt = red_cnt.saturating_add(1);
            let _ = rem.remove_tile(Tile::normal(k as u8));
            let _ = rem.remove_tile(Tile::normal(k as u8));
        } else {
            let _ = rem.remove_tile(Tile::normal(k as u8));
            let _ = rem.remove_tile(Tile::normal(k as u8));
            let _ = rem.remove_tile(Tile::normal(k as u8));
        }
        out.push((
            CalledMeld::Daiminkan {
                tile: k as u8,
                from: from_seat,
                red_count: red_cnt,
            },
            rem,
        ));
    }

    // 3. Chi (4P only, Kamicha only, suited tiles 0..27)
    if !rules.sanma && matches!(from_seat, CallFrom::Kamicha) && k < 27 {
        let suit_base = (k / 9) * 9;
        let r = tile_rank(k);
        // Possible sequence offsets containing rank `r`: start_r in [r-2..=r] clamped to [0..=6]
        let min_sr = r.saturating_sub(2);
        let max_sr = r.min(6);
        for sr in min_sr..=max_sr {
            let s = suit_base + sr;
            let mut partners = [0usize; 2];
            let mut p_idx = 0usize;
            for off in 0..3 {
                let tk = s + off;
                if tk != k {
                    partners[p_idx] = tk;
                    p_idx += 1;
                }
            }
            let p0 = partners[0];
            let p1 = partners[1];
            if hand13.counts[p0] == 0 || hand13.counts[p1] == 0 {
                continue;
            }
            if !rules.allows_kind(p0) || !rules.allows_kind(p1) {
                continue;
            }

            let base_red_mask = if offered_red > 0 { 1u8 << (k - s) } else { 0u8 };
            // Check if either partner is a 5-tile where we hold a red five
            let p0_aka = kind_akadora_bit(p0);
            let p1_aka = kind_akadora_bit(p1);
            let p0_has_red = p0_aka != 0 && (hand13.akadora & p0_aka) != 0;
            let p1_has_red = p1_aka != 0 && (hand13.akadora & p1_aka) != 0;

            let p0_choices: [(bool, bool); 2] = if p0_has_red {
                if hand13.counts[p0] > 1 {
                    [(true, true), (true, false)]
                } else {
                    [(true, true), (false, false)]
                }
            } else {
                [(true, false), (false, false)]
            };
            let p1_choices: [(bool, bool); 2] = if p1_has_red {
                if hand13.counts[p1] > 1 {
                    [(true, true), (true, false)]
                } else {
                    [(true, true), (false, false)]
                }
            } else {
                [(true, false), (false, false)]
            };

            for &(use0, red0) in &p0_choices {
                if !use0 {
                    continue;
                }
                for &(use1, red1) in &p1_choices {
                    if !use1 {
                        continue;
                    }
                    let mut rem = *hand13;
                    let _ = rem.remove_tile(Tile::new(p0 as u8, red0));
                    let _ = rem.remove_tile(Tile::new(p1 as u8, red1));
                    let mut mask = base_red_mask;
                    if red0 {
                        mask |= 1u8 << (p0 - s);
                    }
                    if red1 {
                        mask |= 1u8 << (p1 - s);
                    }
                    let meld = CalledMeld::Chi {
                        start: s as u8,
                        called_tile: Tile::new(k as u8, offered_red > 0),
                        red_mask: mask,
                    };
                    if meld.is_valid() {
                        out.push((meld, rem));
                    }
                }
            }
        }
    }

    out
}

/// Root same-shanten open-hand tegawari budget (`0..=2`), preserving monotone dominance across
/// adjacent root shantens (`B_1 >= B_2 + 1`):
/// - Standard mode: `1` at 1-shanten (allows 1 same-shanten Pon/Chi or connected/Dora draw pivot,
///   e.g. Ponning `3s` on `44m 223345s 33z + [5z]` to convert a 1-shanten Haku hand into Toitoi),
///   `0` at 2-shanten.
/// - Deep Tegawari (`allow_tegawari`): `2` at 1-shanten, `1` at 2-shanten.
#[inline]
pub(super) fn root_open_tegawari_budget(options: &EvOptions, cur_sh: i8) -> u8 {
    match cur_sh {
        1 => {
            if options.allow_tegawari {
                2
            } else {
                1
            }
        }
        2 => u8::from(options.allow_tegawari),
        _ => 0,
    }
}

/// Same-shanten tegawari budget carried across a shanten advance (`cur_sh -> target_sh`).
#[inline]
fn advance_open_tegawari_budget(options: &EvOptions, target_sh: i8, cur_budget: u8) -> u8 {
    if target_sh == 1 && options.allow_tegawari {
        cur_budget.min(1)
    } else {
        0
    }
}

/// Core open-hand DP solver supporting `0..=4` called melds and future Pon/Chi transitions.
pub(super) struct OpenEvSolver<'a> {
    rules: &'a Rules,
    options: &'a EvOptions,
    model: EvModelConfig,
    dora_indicators: &'a [u8],
    base_pool: [u8; NUM_TILES],
    visible_akadora: u8,
    base_kita_dora: u8,
    extra_unknown_kandora: u8,
    max_turns: usize,
    max_open_shanten: i8,
    max_cache_states: usize,
    defense_penalty_override: Option<f64>,
    cache: FxHashMap<(u128, u64, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    cancel: Option<&'a AtomicBool>,
    pub(super) truncated: bool,
}

impl<'a> OpenEvSolver<'a> {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        rules: &'a Rules,
        options: &'a EvOptions,
        call_opts: &CallEvalOptions,
        dora_indicators: &'a [u8],
        visible_outside: &[u8; NUM_TILES],
        visible_akadora: u8,
        base_kita_dora: u8,
        extra_unknown_kandora: u8,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
        Self {
            rules,
            options,
            model: EvModelConfig::from_options(options),
            dora_indicators,
            base_pool: build_base_pool(visible_outside, rules),
            visible_akadora,
            base_kita_dora: base_kita_dora.min(4),
            extra_unknown_kandora: extra_unknown_kandora.min(1),
            max_turns,
            max_open_shanten: call_opts.max_open_shanten.clamp(0, 2),
            max_cache_states: call_opts.max_open_states.max(1_000),
            defense_penalty_override: call_opts.defense_penalty_override,
            cache: FxHashMap::default(),
            cancel,
            truncated: false,
        }
    }

    #[inline]
    pub(super) fn renchan_bonus(&self) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                seat_adjustments: true,
                ..
            } if self.options.table_renchan_bonus.is_finite() => {
                self.options.table_renchan_bonus.clamp(0.0, 3_000.0)
            }
            _ => 0.0,
        }
    }

    #[inline]
    fn next_call_defense_penalty(&self, existing_open_melds: usize) -> f64 {
        let opts = CallEvalOptions {
            max_open_shanten: self.max_open_shanten,
            max_open_states: self.max_cache_states,
            defense_penalty_override: self.defense_penalty_override,
        };
        marginal_call_defense_penalty(existing_open_melds, &opts)
    }

    #[inline]
    pub(super) fn states_visited(&self) -> usize {
        self.cache.len()
    }

    #[inline]
    fn is_cancelled(&self) -> bool {
        self.cancel.is_some_and(|flag| flag.load(Ordering::Relaxed))
    }

    #[inline]
    fn tracks_furiten(&self) -> bool {
        match self.model {
            EvModelConfig::Realistic { furiten, .. } => furiten,
            EvModelConfig::ClassicSolo { furiten_mode, .. } => {
                furiten_mode == FuritenMode::Penalize
            }
        }
    }

    #[inline]
    fn use_realistic_ron(&self) -> bool {
        matches!(self.model, EvModelConfig::Realistic { ron: true, .. })
    }

    #[inline]
    fn use_cutoff(&self) -> bool {
        matches!(self.model, EvModelConfig::Realistic { cutoff: true, .. })
    }

    #[inline]
    fn use_wait_weights(&self) -> bool {
        matches!(
            self.model,
            EvModelConfig::Realistic {
                wait_weights: true,
                ..
            }
        )
    }

    #[inline]
    fn cutoff_hazard(&self, table_turn: usize) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                seat_adjustments, ..
            } => {
                let base = effective_cutoff_hazard(table_turn, self.rules, seat_adjustments);
                let bonus = if self.options.table_cutoff_bonus.is_finite() {
                    self.options.table_cutoff_bonus.clamp(0.0, 0.30)
                } else {
                    0.0
                };
                (base + bonus).clamp(0.0, 0.45)
            }
            EvModelConfig::ClassicSolo { .. } => 0.0,
        }
    }

    #[inline]
    fn effective_wait_ron_weight(&self, kind: usize) -> f64 {
        let base = wait_ron_weight(kind, self.rules);
        let mult = self
            .options
            .table_ron_weights
            .and_then(|w| w.get(kind).copied())
            .filter(|x| x.is_finite())
            .map(|x| x.clamp(0.1, 4.0))
            .unwrap_or(1.0);
        base * mult
    }

    #[inline]
    fn k_open(&self, open_meld_count: usize) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                k_dama, k_riichi, ..
            } => effective_k_open(k_dama, k_riichi, open_meld_count, self.rules),
            EvModelConfig::ClassicSolo { furiten_k, .. } => furiten_k,
        }
    }

    /// Remaining unseen tiles in the wall given `closed_hand` and `called_melds`.
    /// Note: `base_pool` already subtracts `visible_outside` (which includes any tiles already
    /// in the player's pre-existing `called_melds`? No — callers pass `visible_outside` excluding
    /// tiles currently inside `closed_hand` AND excluding any NEW melds formed during the search.
    /// Pre-existing `called_melds` are accounted for cleanly by subtracting `new_melds` tiles only,
    /// OR by having `base_pool` exclude pre-existing melds? To eliminate any double-counting bug,
    /// `OpenEvSolver` expects `visible_outside` to EXCLUDE the player's own `closed_hand` and
    /// `called_melds`, and subtracts BOTH `closed_hand` and `called_melds` here!).
    #[inline]
    fn wall_for_state(
        &self,
        closed_hand: &HandCounts,
        called_melds: &[CalledMeld],
        kita_dora: u8,
    ) -> ([u8; NUM_TILES], u32) {
        let mut meld_counts = [0u8; NUM_TILES];
        for m in called_melds {
            m.add_tile_counts(&mut meld_counts);
        }
        let mut wall = [0u8; NUM_TILES];
        let mut total = 0u32;
        let extra_kita = kita_dora.saturating_sub(self.base_kita_dora);
        for k in 0..NUM_TILES {
            let used = closed_hand.counts[k].saturating_add(meld_counts[k]);
            let mut r = self.base_pool[k].saturating_sub(used);
            if k == TILE_NORTH && extra_kita > 0 {
                r = r.saturating_sub(extra_kita);
            }
            wall[k] = r;
            total += r as u32;
        }
        (wall, total)
    }

    #[inline]
    fn red_five_splits(
        &self,
        closed_hand: &HandCounts,
        called_melds: &[CalledMeld],
        kind: usize,
        rem_c: u8,
    ) -> [(u8, bool); 2] {
        let aka_bit = kind_akadora_bit(kind);
        let meld_aka: u8 = called_melds
            .iter()
            .fold(0u8, |acc, m| acc | m.akadora_bitmask());
        let can_draw_red = self.rules.akadora
            && self.rules.allows_akadora(kind)
            && aka_bit != 0
            && (closed_hand.akadora & aka_bit) == 0
            && (meld_aka & aka_bit) == 0
            && (self.visible_akadora & aka_bit) == 0;
        if can_draw_red {
            [(1, true), (rem_c.saturating_sub(1), false)]
        } else {
            [(rem_c, false), (0, false)]
        }
    }

    /// Evaluates an open (or static non-Riichi) tenpai hand across all remaining horizons `1..=max_turns`.
    /// Enforces exact open-hand yaku on every wait tile (yakunashi tiles contribute 0 win/EV on normal turns).
    pub(super) fn eval_tenpai_open(
        &self,
        closed_hand: &HandCounts,
        called_melds: &[CalledMeld],
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        for slot in out.iter_mut() {
            slot.tenpai_prob = 1.0;
        }

        let locked_cnt = called_melds.len() as u8;
        let open_cnt = called_melds.iter().filter(|m| m.is_open()).count();
        let (wall, total_unseen) = self.wall_for_state(closed_hand, called_melds, kita_dora);
        if total_unseen == 0 {
            return out;
        }

        let uk = ukeire_with_melds(&closed_hand.counts, &wall, locked_cnt);
        let is_furiten = self.tracks_furiten()
            && is_tenpai_furiten_with_melds(&closed_hand.counts, discarded_mask, locked_cnt);
        if is_furiten {
            for slot in out.iter_mut() {
                slot.furiten_tenpai_prob = 1.0;
            }
        }
        if uk.total_count == 0 {
            return out;
        }

        let realistic_ron = self.use_realistic_ron();
        let use_cutoff = self.use_cutoff();
        let use_wait_weights = self.use_wait_weights();
        let k_open = self.k_open(open_cnt);
        let ron_mult = if realistic_ron && !is_furiten {
            (k_open - 1.0).max(0.0)
        } else {
            0.0
        };
        let extra_kandora = self.extra_unknown_kandora;
        let meld_aka: u8 = called_melds
            .iter()
            .fold(0u8, |acc, m| acc.saturating_add(m.akadora_count()));

        // Separate normal-turn (idx 0) and Haitei/Houtei final-turn (idx 1) valid outs & weighted scores
        let mut u_tsumo = [0.0f64; 2];
        let mut sum_tsumo_pts = [0.0f64; 2];
        let mut u_ron_weighted = [0.0f64; 2];
        let mut sum_ron_pts = [0.0f64; 2];

        let mut win_counts = closed_hand.counts;
        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            if rem_c == 0 {
                continue;
            }
            let ron_wt = if use_wait_weights {
                self.effective_wait_ron_weight(c)
            } else {
                1.0
            };
            win_counts[c] += 1;
            let dora = count_dora_for_with_melds(
                &win_counts,
                called_melds,
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            );
            let mut wall_after = wall;
            wall_after[c] = wall_after[c].saturating_sub(1);
            let splits = self.red_five_splits(closed_hand, called_melds, c, rem_c);

            for &(w_u8, is_red) in &splits {
                if w_u8 == 0 {
                    continue;
                }
                let w = w_u8 as f64;
                let aka = closed_hand
                    .akadora_count()
                    .saturating_add(meld_aka)
                    .saturating_add(u8::from(is_red));

                for haitei_idx in 0..2usize {
                    let is_haitei = haitei_idx == 1 && self.rules.haitei;
                    let ctx_t = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei,
                        is_rinshan: false,
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora,
                        akadora: aka,
                        uradora: 0,
                        kita_dora,
                        ankans: [0; 4],
                        ankan_count: 0,
                    };
                    if let Some(pts_t) = expected_score_with_unknown_indicators_and_melds(
                        &win_counts,
                        called_melds,
                        &wall_after,
                        &ctx_t,
                        self.rules,
                        extra_kandora,
                    ) {
                        u_tsumo[haitei_idx] += w;
                        sum_tsumo_pts[haitei_idx] += w * pts_t;
                    }
                    if ron_mult > 0.0 {
                        let ctx_r = WinContext {
                            is_tsumo: false,
                            ..ctx_t
                        };
                        if let Some(pts_r) = expected_score_with_unknown_indicators_and_melds(
                            &win_counts,
                            called_melds,
                            &wall_after,
                            &ctx_r,
                            self.rules,
                            extra_kandora,
                        ) {
                            let rw = w * ron_wt;
                            u_ron_weighted[haitei_idx] += rw;
                            sum_ron_pts[haitei_idx] += rw * pts_r;
                        }
                    }
                }
            }
            win_counts[c] -= 1;
        }

        if u_tsumo[0] == 0.0
            && u_tsumo[1] == 0.0
            && u_ron_weighted[0] == 0.0
            && u_ron_weighted[1] == 0.0
        {
            return out;
        }

        let avg_tsumo = [
            if u_tsumo[0] > 0.0 {
                sum_tsumo_pts[0] / u_tsumo[0]
            } else {
                0.0
            },
            if u_tsumo[1] > 0.0 {
                sum_tsumo_pts[1] / u_tsumo[1]
            } else {
                0.0
            },
        ];
        let avg_ron = [
            if u_ron_weighted[0] > 0.0 {
                sum_ron_pts[0] / u_ron_weighted[0]
            } else {
                0.0
            },
            if u_ron_weighted[1] > 0.0 {
                sum_ron_pts[1] / u_ron_weighted[1]
            } else {
                0.0
            },
        ];

        let r_f = total_unseen as f64;
        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let mut surv = 1.0f64;
            let mut wp = 0.0f64;
            let mut ev = 0.0f64;

            for j in 1..=rem {
                let denom_f = if self.rules.tenpai_exact_without_replacement {
                    let d = (total_unseen as isize) - ((j - 1) as isize);
                    if d <= 0 {
                        break;
                    }
                    d as f64
                } else {
                    r_f
                };
                let haitei_idx = usize::from(j == rem);
                let p_t = (u_tsumo[haitei_idx] / denom_f).min(1.0);
                let p_r_unit = (u_ron_weighted[haitei_idx] / denom_f).min(0.999999);
                let (p_hit, w_tsumo, w_ron) = competing_risks_split(p_t, p_r_unit, ron_mult);

                let p_j = surv * p_hit;
                wp += p_j;
                ev += p_j * (w_tsumo * avg_tsumo[haitei_idx] + w_ron * avg_ron[haitei_idx]);

                let turn_cutoff_surv = if use_cutoff {
                    let table_turn = self.max_turns.saturating_sub(rem) + j;
                    1.0 - self.cutoff_hazard(table_turn)
                } else {
                    1.0
                };
                surv *= (1.0 - p_hit) * turn_cutoff_surv;
                if surv <= 1e-12 {
                    break;
                }
            }

            if !realistic_ron && is_furiten {
                let scale = furiten_penalty_ratio(wp, k_open);
                wp *= scale;
                ev *= scale;
            }

            let renchan = self.renchan_bonus();
            let total_ev = ev + wp * renchan;

            *slot = TurnEval {
                tenpai_prob: 1.0,
                win_prob: wp as f32,
                expected_score: total_ev as f32,
                furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                riichi_stick_cost: 0.0,
            };
        }

        out
    }

    /// Evaluates a `(13 - 3 * called_melds.len())`-tile hand allowing future open calls
    /// (Pon from any opponent, Chi from Kamicha in 4P), bounded same-shanten tegawari
    /// (`tegawari_budget`), and normal draws, deducting marginal multi-meld defense shrinkage
    /// (`marginal_call_defense_penalty`) on every future open call transition.
    pub(super) fn eval_hand_open(
        &mut self,
        closed_hand: HandCounts,
        called_melds: &[CalledMeld],
        cur_shanten: i8,
        tegawari_budget: u8,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        if cur_shanten <= 0 {
            return self.eval_tenpai_open(&closed_hand, called_melds, discarded_mask, kita_dora);
        }
        if cur_shanten > self.max_open_shanten || self.is_cancelled() {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let melds_key = pack_melds_dp_key(called_melds);
        let mask_key = if self.tracks_furiten() {
            discarded_mask & ALL_TILES_MASK
        } else {
            0
        };
        let extra_tag = (kita_dora & 0x07) | ((tegawari_budget & 0x03) << 3);
        let key = (closed_hand.to_u128_key(extra_tag), melds_key, mask_key);
        if let Some(&cached) = self.cache.get(&key) {
            return cached;
        }
        if self.cache.len() >= self.max_cache_states {
            self.truncated = true;
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let locked_cnt = called_melds.len() as u8;
        let existing_open_cnt = called_melds.iter().filter(|m| m.is_open()).count();
        let next_call_pen = self.next_call_defense_penalty(existing_open_cnt) as f32;
        let (wall, total_unseen) = self.wall_for_state(&closed_hand, called_melds, kita_dora);
        if total_unseen == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let uk = ukeire_with_melds(&closed_hand.counts, &wall, locked_cnt);
        let target_sh = cur_shanten - 1;
        let adv_budget = advance_open_tegawari_budget(self.options, target_sh, tegawari_budget);

        // Build draw masks so every unseen tile kind `c` is evaluated at most once in self-draw:
        // advancing draws (`uk.tiles`) PLUS connected / Dora / red-5 same-shanten tegawari draws.
        let mut eff_mask = 0u64;
        for ut in &uk.tiles {
            if ut.remaining > 0 {
                eff_mask |= 1u64 << ut.kind;
            }
        }
        let mut tegawari_draw_mask = 0u64;
        if tegawari_budget > 0 && cur_shanten <= 2 {
            tegawari_draw_mask = connected_tiles_mask(&closed_hand.counts, cur_shanten);
            for &ind in self.dora_indicators {
                let dk = indicator_to_dora_for(ind as usize, self.rules.sanma);
                if dk < NUM_TILES {
                    tegawari_draw_mask |= 1u64 << dk;
                }
            }
            if self.rules.akadora {
                for aka_k in [4usize, 13, 22] {
                    if self.rules.allows_akadora(aka_k) {
                        tegawari_draw_mask |= 1u64 << aka_k;
                    }
                }
            }
        }
        let active_draw_mask = eff_mask | tegawari_draw_mask;

        // Baseline hand features for lightweight dominance filtering on deep open tegawari
        // (`tegawari_budget >= 2 || cur_shanten >= 2`); single-step 1-shanten tegawari is exact.
        let use_deep_filter = tegawari_budget >= 2 || cur_shanten >= 2;
        let base_dora = if tegawari_budget > 0 && use_deep_filter {
            count_dora_for_with_melds(
                &closed_hand.counts,
                called_melds,
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            ) + closed_hand.akadora_count()
        } else {
            0
        };
        let base_pairs_trips = if tegawari_budget > 0 && use_deep_filter {
            count_pairs_and_triplets(&closed_hand.counts)
        } else {
            (0, 0)
        };
        let base_yaochuu = if tegawari_budget > 0 && use_deep_filter {
            yaochuu_count(&closed_hand.counts)
        } else {
            0
        };
        let base_min_off_suit = if tegawari_budget > 0 && use_deep_filter {
            min_off_suit_count(&closed_hand.counts, called_melds)
        } else {
            0
        };

        // 1. Precompute self-draw continuation vectors (advancing + bounded same-shanten tegawari)
        struct DrawBranch {
            weight: f32,
            candidates: Vec<[TurnEval; MAX_TURNS_CAP + 1]>,
        }
        let mut draw_branches: Vec<DrawBranch> = Vec::with_capacity(uk.tiles.len() + 8);
        let mut eff_weight_sum = 0u32;

        for c in 0..NUM_TILES {
            if (active_draw_mask & (1u64 << c)) == 0 {
                continue;
            }
            let rem_c = wall[c];
            if rem_c == 0 {
                continue;
            }
            let is_adv = (eff_mask & (1u64 << c)) != 0;
            let is_teg = tegawari_budget > 0 && (tegawari_draw_mask & (1u64 << c)) != 0;
            let splits = self.red_five_splits(&closed_hand, called_melds, c, rem_c);
            for &(w_u8, is_red) in &splits {
                if w_u8 == 0 {
                    continue;
                }
                let mut h14 = closed_hand;
                let _ = h14.add_tile(Tile::new(c as u8, is_red));
                let mut candidates = Vec::new();
                for &dk_u8 in &TIE_BREAK_ORDER {
                    let dk = dk_u8 as usize;
                    if h14.counts[dk] == 0 {
                        continue;
                    }
                    // Prefer discarding non-red 5 if holding both red and normal 5
                    let aka_bit = kind_akadora_bit(dk);
                    let disc_red =
                        aka_bit != 0 && (h14.akadora & aka_bit) != 0 && h14.counts[dk] == 1;
                    let disc_tile = Tile::new(dk_u8, disc_red);
                    let mut h13 = h14;
                    let _ = h13.remove_tile(disc_tile);
                    let sh_after = shanten_with_melds(&h13.counts, locked_cnt);
                    if is_adv && sh_after == target_sh {
                        let next_mask = if self.tracks_furiten() {
                            discarded_mask | (1u64 << dk)
                        } else {
                            0
                        };
                        let vec = self.eval_hand_open(
                            h13,
                            called_melds,
                            target_sh,
                            adv_budget,
                            next_mask,
                            kita_dora,
                        );
                        candidates.push(vec);
                    } else if is_teg && sh_after == cur_shanten && dk != c {
                        if use_deep_filter {
                            let dora_after = count_dora_for_with_melds(
                                &h13.counts,
                                called_melds,
                                self.dora_indicators,
                                self.rules.sanma,
                                kita_dora,
                            ) + h13.akadora_count();
                            let pt_after = count_pairs_and_triplets(&h13.counts);
                            let keep = dora_after > base_dora
                                || pt_after.1 > base_pairs_trips.1
                                || pt_after.0 > base_pairs_trips.0
                                || yaochuu_count(&h13.counts) < base_yaochuu
                                || min_off_suit_count(&h13.counts, called_melds)
                                    < base_min_off_suit
                                || ukeire_with_melds(&h13.counts, &wall, locked_cnt).total_count
                                    >= uk.total_count;
                            if !keep {
                                continue;
                            }
                        }
                        let next_mask = if self.tracks_furiten() {
                            discarded_mask | (1u64 << dk)
                        } else {
                            0
                        };
                        let vec = self.eval_hand_open(
                            h13,
                            called_melds,
                            cur_shanten,
                            tegawari_budget - 1,
                            next_mask,
                            kita_dora,
                        );
                        candidates.push(vec);
                    }
                }
                if !candidates.is_empty() {
                    eff_weight_sum += w_u8 as u32;
                    draw_branches.push(DrawBranch {
                        weight: w_u8 as f32,
                        candidates,
                    });
                }
            }
        }

        // 2. Precompute opponent call continuation vectors (Pon on any opponent; Chi on Kamicha in 4P)
        let mut offers: Vec<OfferEntry> = Vec::new();

        if called_melds.len() < 4 {
            // Exact probability-conserving opponent discard distribution over unseen tiles:
            // `p_opp(k) = (wall[k] * w_ron(k)) / sum_j(wall[j] * w_ron(j))`, guaranteeing
            // `sum_k p_opp(k) == 1.0` per opponent turn with zero arbitrary scaling constants.
            let mut total_weighted_wall = 0.0f64;
            for (k, &rem_k) in wall.iter().enumerate() {
                if rem_k > 0 {
                    total_weighted_wall += (rem_k as f64) * self.effective_wait_ron_weight(k);
                }
            }
            let inv_weighted_wall = if total_weighted_wall > 1e-9 {
                1.0 / total_weighted_wall
            } else {
                0.0
            };
            let mut next_melds_buf = [CalledMeld::Ankan {
                tile: 0,
                red_count: 0,
            }; 4];
            let cur_len = called_melds.len();
            next_melds_buf[..cur_len].copy_from_slice(called_melds);
            let next_locked = (cur_len + 1) as u8;

            for k in 0..NUM_TILES {
                let rem_k = wall[k];
                if rem_k == 0 {
                    continue;
                }
                let can_pon = closed_hand.counts[k] >= 2;
                let can_chi = !self.rules.sanma
                    && k < 27
                    && has_chi_partners(&closed_hand.counts, k, self.rules);
                if !can_pon && !can_chi {
                    continue;
                }

                let splits = self.red_five_splits(&closed_hand, called_melds, k, rem_k);
                let wt = self.effective_wait_ron_weight(k);

                for &(w_u8, is_red) in &splits {
                    if w_u8 == 0 {
                        continue;
                    }
                    let offered = Tile::new(k as u8, is_red);
                    let mut pon_vecs = Vec::new();
                    let mut chi_vecs = Vec::new();

                    // Pon (use Toimen as canonical non-self seat; DP key ignores CallFrom)
                    if can_pon {
                        let calls = enumerate_legal_calls(
                            &closed_hand,
                            called_melds,
                            offered,
                            CallFrom::Toimen,
                            self.rules,
                        );
                        for (cm, rem_hand) in calls {
                            if !matches!(cm, CalledMeld::Pon { .. }) {
                                continue;
                            }
                            let kuikae_mask = cm.kuikae_forbidden_mask(self.rules.kuikae_allowed);
                            next_melds_buf[cur_len] = cm;
                            let next_melds = &next_melds_buf[..cur_len + 1];
                            for &dk_u8 in &TIE_BREAK_ORDER {
                                let dk = dk_u8 as usize;
                                if rem_hand.counts[dk] == 0 || (kuikae_mask & (1u64 << dk)) != 0 {
                                    continue;
                                }
                                let aka_bit = kind_akadora_bit(dk);
                                let disc_red = aka_bit != 0
                                    && (rem_hand.akadora & aka_bit) != 0
                                    && rem_hand.counts[dk] == 1;
                                let mut h_after = rem_hand;
                                let _ = h_after.remove_tile(Tile::new(dk_u8, disc_red));
                                let sh_after = shanten_with_melds(&h_after.counts, next_locked);
                                let next_budget = if sh_after == target_sh {
                                    adv_budget
                                } else if tegawari_budget > 0 && sh_after == cur_shanten {
                                    tegawari_budget - 1
                                } else {
                                    continue;
                                };
                                let next_mask = if self.tracks_furiten() {
                                    discarded_mask | (1u64 << dk)
                                } else {
                                    0
                                };
                                let v = self.eval_hand_open(
                                    h_after,
                                    next_melds,
                                    sh_after,
                                    next_budget,
                                    next_mask,
                                    kita_dora,
                                );
                                pon_vecs.push(v);
                            }
                        }
                    }

                    // Chi (4P Kamicha only)
                    if can_chi {
                        let calls = enumerate_legal_calls(
                            &closed_hand,
                            called_melds,
                            offered,
                            CallFrom::Kamicha,
                            self.rules,
                        );
                        for (cm, rem_hand) in calls {
                            if !matches!(cm, CalledMeld::Chi { .. }) {
                                continue;
                            }
                            let kuikae_mask = cm.kuikae_forbidden_mask(self.rules.kuikae_allowed);
                            next_melds_buf[cur_len] = cm;
                            let next_melds = &next_melds_buf[..cur_len + 1];
                            for &dk_u8 in &TIE_BREAK_ORDER {
                                let dk = dk_u8 as usize;
                                if rem_hand.counts[dk] == 0 || (kuikae_mask & (1u64 << dk)) != 0 {
                                    continue;
                                }
                                let aka_bit = kind_akadora_bit(dk);
                                let disc_red = aka_bit != 0
                                    && (rem_hand.akadora & aka_bit) != 0
                                    && rem_hand.counts[dk] == 1;
                                let mut h_after = rem_hand;
                                let _ = h_after.remove_tile(Tile::new(dk_u8, disc_red));
                                let sh_after = shanten_with_melds(&h_after.counts, next_locked);
                                let next_budget = if sh_after == target_sh {
                                    adv_budget
                                } else if tegawari_budget > 0 && sh_after == cur_shanten {
                                    tegawari_budget - 1
                                } else {
                                    continue;
                                };
                                let next_mask = if self.tracks_furiten() {
                                    discarded_mask | (1u64 << dk)
                                } else {
                                    0
                                };
                                let v = self.eval_hand_open(
                                    h_after,
                                    next_melds,
                                    sh_after,
                                    next_budget,
                                    next_mask,
                                    kita_dora,
                                );
                                chi_vecs.push(v);
                            }
                        }
                    }

                    if !pon_vecs.is_empty() || !chi_vecs.is_empty() {
                        let p_opp = ((w_u8 as f64) * wt * inv_weighted_wall).clamp(0.0, 1.0);
                        offers.push(OfferEntry {
                            p_opp,
                            pon_vecs,
                            chi_vecs,
                        });
                    }
                }
            }
        }

        // Guard against floating-point overshoot beyond 1.0 (sum across all 34 kinds is <= 1.0 by construction)
        let offer_prob_sum: f64 = offers.iter().map(|o| o.p_opp).sum();
        if offer_prob_sum > 1.0 {
            let scale = 1.0 / offer_prob_sum;
            for o in &mut offers {
                o.p_opp *= scale;
            }
        }

        let non_eff_w = total_unseen.saturating_sub(eff_weight_sum) as f32;
        let inv_r = 1.0 / (total_unseen as f32);
        let use_cutoff = self.use_cutoff();
        let opp_pon_only_steps: usize = if self.rules.sanma { 1 } else { 2 };

        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        for rem in 1..=self.max_turns {
            let prev_rem = rem - 1;
            let opp_surv = if use_cutoff {
                let table_turn = self.max_turns.saturating_sub(rem) + 1;
                (1.0 - self.cutoff_hazard(table_turn)) as f32
            } else {
                1.0f32
            };

            // Substep 4: Self Draw (always permits tsumogiri `stay_eval` so tegawari is strictly monotone)
            let stay_eval = out[prev_rem];
            let mut sum_tp = non_eff_w * stay_eval.tenpai_prob;
            let mut sum_wp = non_eff_w * stay_eval.win_prob;
            let mut sum_ev = non_eff_w * stay_eval.expected_score;
            let mut sum_ftp = non_eff_w * stay_eval.furiten_tenpai_prob;
            let mut sum_cost = non_eff_w * stay_eval.riichi_stick_cost;

            for br in &draw_branches {
                let best_eval = pick_best_turn_eval(&br.candidates, prev_rem, stay_eval);
                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
                sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
                sum_cost += br.weight * best_eval.riichi_stick_cost;
            }

            let mut cur_val = TurnEval {
                tenpai_prob: sum_tp * opp_surv * inv_r,
                win_prob: sum_wp * opp_surv * inv_r,
                expected_score: sum_ev * opp_surv * inv_r,
                furiten_tenpai_prob: sum_ftp * opp_surv * inv_r,
                riichi_stick_cost: sum_cost * opp_surv * inv_r,
            };

            // Substep 3: Kamicha discard (Pon + Chi in 4P; Pon only in 3P)
            if !offers.is_empty() {
                cur_val = apply_opponent_call_substep(
                    cur_val,
                    &offers,
                    prev_rem,
                    opp_surv,
                    next_call_pen,
                    !self.rules.sanma,
                );
                // Substeps 2 & 1: Toimen (4P) + Shimocha (4P/3P) discards (Pon only)
                for _ in 0..opp_pon_only_steps {
                    cur_val = apply_opponent_call_substep(
                        cur_val,
                        &offers,
                        prev_rem,
                        opp_surv,
                        next_call_pen,
                        false,
                    );
                }
            }

            out[rem] = cur_val;
        }

        if !self.truncated {
            self.cache.insert(key, out);
        }
        out
    }
}

/// Counts `(pairs_or_more, triplets_or_more)` in closed tiles for Toitoi tegawari retention.
#[inline]
fn count_pairs_and_triplets(counts: &[u8; NUM_TILES]) -> (u8, u8) {
    let mut pairs = 0u8;
    let mut trips = 0u8;
    for &c in counts {
        if c >= 2 {
            pairs += 1;
        }
        if c >= 3 {
            trips += 1;
        }
    }
    (pairs, trips)
}

/// Counts minimum suited tiles outside the dominant suit (including existing melds) for Honitsu retention.
#[inline]
fn min_off_suit_count(counts: &[u8; NUM_TILES], called_melds: &[CalledMeld]) -> u8 {
    let mut suit_cnt = [0u8; 3];
    for (s, slot) in suit_cnt.iter_mut().enumerate() {
        let base = s * 9;
        let mut sum = 0u8;
        for &c in &counts[base..base + 9] {
            sum += c;
        }
        *slot = sum;
    }
    let mut meld_counts = [0u8; NUM_TILES];
    for m in called_melds {
        m.add_tile_counts(&mut meld_counts);
    }
    for (s, slot) in suit_cnt.iter_mut().enumerate() {
        let base = s * 9;
        for &c in &meld_counts[base..base + 9] {
            *slot = slot.saturating_add(c);
        }
    }
    let total_suited = suit_cnt[0] + suit_cnt[1] + suit_cnt[2];
    let best_suit = suit_cnt[0].max(suit_cnt[1]).max(suit_cnt[2]);
    total_suited.saturating_sub(best_suit)
}

#[inline]
fn has_chi_partners(counts: &[u8; NUM_TILES], k: usize, rules: &Rules) -> bool {
    let suit_base = (k / 9) * 9;
    let r = tile_rank(k);
    let min_sr = r.saturating_sub(2);
    let max_sr = r.min(6);
    for sr in min_sr..=max_sr {
        let s = suit_base + sr;
        let mut ok = true;
        for off in 0..3 {
            let tk = s + off;
            if tk != k && (!rules.allows_kind(tk) || counts[tk] == 0) {
                ok = false;
                break;
            }
        }
        if ok {
            return true;
        }
    }
    false
}

#[inline]
fn is_better_turn_eval(cand: TurnEval, best: TurnEval) -> bool {
    if (cand.expected_score - best.expected_score).abs() > 1e-4 {
        cand.expected_score > best.expected_score
    } else if (cand.win_prob - best.win_prob).abs() > 1e-6 {
        cand.win_prob > best.win_prob
    } else {
        cand.tenpai_prob > best.tenpai_prob + 1e-6
    }
}

#[inline]
fn pick_best_turn_eval(
    candidates: &[[TurnEval; MAX_TURNS_CAP + 1]],
    rem: usize,
    stay_eval: TurnEval,
) -> TurnEval {
    let mut best = stay_eval;
    for vec in candidates {
        let e = vec[rem];
        if is_better_turn_eval(e, best) {
            best = e;
        }
    }
    best
}

#[inline]
fn scale_turn_eval(e: TurnEval, s: f32) -> TurnEval {
    TurnEval {
        tenpai_prob: e.tenpai_prob * s,
        win_prob: e.win_prob * s,
        expected_score: e.expected_score * s,
        furiten_tenpai_prob: e.furiten_tenpai_prob * s,
        riichi_stick_cost: e.riichi_stick_cost * s,
    }
}

/// Applies one opponent discard substep using exact Bellman optimality:
/// `V_before = (1 - sum_{beneficial} p_k) * V_pass + sum_{beneficial} p_k * ((V_call(k) - pen) * opp_surv)`,
/// deducting marginal hand-shrinkage defense cost `next_call_pen` on every future open call while
/// tracking the exact expected defense cost in `riichi_stick_cost` so gross hand `avg_win_score`
/// stays algebraically exact.
fn apply_opponent_call_substep(
    pass_val: TurnEval,
    offers: &[OfferEntry],
    prev_rem: usize,
    opp_surv: f32,
    next_call_pen: f32,
    allow_chi: bool,
) -> TurnEval {
    let mut p_taken = 0.0f64;
    let mut add_tp = 0.0f64;
    let mut add_wp = 0.0f64;
    let mut add_ev = 0.0f64;
    let mut add_ftp = 0.0f64;
    let mut add_cost = 0.0f64;
    let scaled_pen = next_call_pen * opp_surv;

    for offer in offers {
        let mut best_call = pass_val;
        let mut improved = false;
        for vec in &offer.pon_vecs {
            let mut e = scale_turn_eval(vec[prev_rem], opp_surv);
            e.expected_score -= scaled_pen;
            e.riichi_stick_cost += scaled_pen;
            if is_better_turn_eval(e, best_call) {
                best_call = e;
                improved = true;
            }
        }
        if allow_chi {
            for vec in &offer.chi_vecs {
                let mut e = scale_turn_eval(vec[prev_rem], opp_surv);
                e.expected_score -= scaled_pen;
                e.riichi_stick_cost += scaled_pen;
                if is_better_turn_eval(e, best_call) {
                    best_call = e;
                    improved = true;
                }
            }
        }
        if improved {
            let p = offer.p_opp;
            p_taken += p;
            add_tp += p * (best_call.tenpai_prob as f64);
            add_wp += p * (best_call.win_prob as f64);
            add_ev += p * (best_call.expected_score as f64);
            add_ftp += p * (best_call.furiten_tenpai_prob as f64);
            add_cost += p * (best_call.riichi_stick_cost as f64);
        }
    }

    if p_taken <= 0.0 {
        return pass_val;
    }
    let p_pass = (1.0 - p_taken).max(0.0);
    TurnEval {
        tenpai_prob: (p_pass * (pass_val.tenpai_prob as f64) + add_tp) as f32,
        win_prob: (p_pass * (pass_val.win_prob as f64) + add_wp) as f32,
        expected_score: (p_pass * (pass_val.expected_score as f64) + add_ev) as f32,
        furiten_tenpai_prob: (p_pass * (pass_val.furiten_tenpai_prob as f64) + add_ftp) as f32,
        riichi_stick_cost: (p_pass * (pass_val.riichi_stick_cost as f64) + add_cost) as f32,
    }
}

/// Evaluates an open (or call-enabled closed) `(13 - 3 * called_melds.len())`-tile hand at `turn`.
/// `visible_outside` should contain all visible tiles outside the player's own `closed_hand` and `called_melds`.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_open_hand(
    closed_hand: &HandCounts,
    called_melds: &[CalledMeld],
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    rules: &Rules,
    options: &EvOptions,
    call_opts: &CallEvalOptions,
    cancel: Option<&AtomicBool>,
) -> OpenEvalSummary {
    let locked_cnt = called_melds.len().min(4) as u8;
    let cur_sh = shanten_with_melds(&closed_hand.counts, locked_cnt);
    let river_mask = discarded_mask & ALL_TILES_MASK;
    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };
    let is_furiten =
        cur_sh == 0 && is_tenpai_furiten_with_melds(&closed_hand.counts, river_mask, locked_cnt);

    if cur_sh > call_opts.max_open_shanten {
        return OpenEvalSummary {
            ev_computed: false,
            shanten: cur_sh,
            expected_score: 0.0,
            win_prob: 0.0,
            tenpai_prob: 0.0,
            avg_win_score: 0.0,
            call_defense_cost: 0.0,
            is_furiten,
            states_visited: 0,
            truncated: false,
        };
    }

    let mut solver = OpenEvSolver::new(
        rules,
        options,
        call_opts,
        dora_indicators,
        visible_outside,
        visible_akadora,
        clamped_kita,
        0,
        cancel,
    );
    let turn = turn.max(1);
    let rem_draws = (solver.max_turns.saturating_sub(turn as usize)).min(MAX_TURNS_CAP);
    let root_budget = root_open_tegawari_budget(options, cur_sh);
    let vec = solver.eval_hand_open(
        *closed_hand,
        called_melds,
        cur_sh,
        root_budget,
        river_mask,
        clamped_kita,
    );
    let te = vec[rem_draws];
    let ev = te.expected_score as f64;
    let wp = te.win_prob as f64;
    let call_defense_cost = (te.riichi_stick_cost as f64).max(0.0);
    let renchan = solver.renchan_bonus();
    let gross_hand_ev = ev + call_defense_cost - wp * renchan;
    let avg = if wp > 1e-9 {
        (gross_hand_ev / wp).max(0.0)
    } else {
        0.0
    };

    OpenEvalSummary {
        ev_computed: true,
        shanten: cur_sh,
        expected_score: ev,
        win_prob: wp,
        tenpai_prob: te.tenpai_prob as f64,
        avg_win_score: avg,
        call_defense_cost,
        is_furiten,
        states_visited: solver.states_visited(),
        truncated: solver.truncated,
    }
}

/// Evaluates whether to Pass or Call (`Chi` / `Pon` / `Daiminkan`) when `from_seat` discards
/// `offered_tile` against our `(13 - 3 * called_melds.len())`-tile hand at `turn`.
///
/// Notes:
/// - `visible_outside` should include all visible tiles on the table (rivers, dora indicators,
///   opponents' melds) EXCLUDING our own `hand13`, our own `called_melds`, and `offered_tile`
///   (this function accounts for `offered_tile` cleanly on both the Pass and Call branches).
/// - When our hand is currently closed (0 open melds), `pass_ev` uses the exact closed-hand
///   `EvSolver` (Riichi / Dama / Menzen Tsumo / Uradora) so opening a closed hand must beat
///   staying closed plus the defensive hand-shrinkage penalty.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_call_decision(
    hand13: &HandCounts,
    called_melds: &[CalledMeld],
    offered_tile: Tile,
    from_seat: CallFrom,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    rules: &Rules,
    options: &EvOptions,
    call_opts: &CallEvalOptions,
    cancel: Option<&AtomicBool>,
) -> CallDecisionResult {
    let river_mask = discarded_mask & ALL_TILES_MASK;
    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };
    let turn = turn.max(1);
    let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
    let rem_draws = max_turns.saturating_sub(turn as usize).min(MAX_TURNS_CAP);

    let is_currently_open = called_melds.iter().any(|m| m.is_open());
    let existing_open_cnt = called_melds.iter().filter(|m| m.is_open()).count();
    let locked_cnt = called_melds.len().min(4) as u8;
    let cur_sh = shanten_with_melds(&hand13.counts, locked_cnt);

    // On Pass, `offered_tile` lands in the opponent's river (visible outside).
    let mut vis_pass = *visible_outside;
    let ok = offered_tile.kind as usize;
    if ok < NUM_TILES {
        vis_pass[ok] = vis_pass[ok].saturating_add(1).min(4);
    }
    let vis_aka_pass = visible_akadora | offered_tile.akadora_bit();

    // 1. Evaluate Pass EV
    let (pass_ev, pass_wp, pass_tp, pass_avg) = if !is_currently_open {
        // Currently closed (0 open melds, possibly some closed Ankans): compare against closed EvSolver
        let mut ankans = [0u8; 4];
        let mut ankan_len = 0usize;
        for m in called_melds {
            if let CalledMeld::Ankan { tile, .. } = *m {
                if ankan_len < 4 {
                    ankans[ankan_len] = tile;
                    ankan_len += 1;
                }
            }
        }
        let mut closed_solver = EvSolver::new(
            rules,
            options,
            dora_indicators,
            &vis_pass,
            vis_aka_pass,
            clamped_kita,
            &ankans[..ankan_len],
            0,
            cancel,
        );
        let vec = if cur_sh == 0 {
            closed_solver.eval_tenpai_best(hand13, false, river_mask, clamped_kita)
        } else if cur_sh <= options.max_ev_shanten {
            let budget = super::furiten::root_tegawari_budget(options, cur_sh);
            closed_solver.eval_hand_13(*hand13, cur_sh, budget, river_mask, clamped_kita)
        } else {
            [TurnEval::default(); MAX_TURNS_CAP + 1]
        };
        let te = vec[rem_draws];
        let net = te.expected_score as f64;
        let wp = te.win_prob as f64;
        let renchan = closed_solver.renchan_bonus();
        let gross = net + (te.riichi_stick_cost as f64) - wp * renchan;
        let avg = if wp > 1e-9 {
            (gross / wp).max(0.0)
        } else {
            0.0
        };
        (net, wp, te.tenpai_prob as f64, avg)
    } else {
        let sum = evaluate_open_hand(
            hand13,
            called_melds,
            dora_indicators,
            &vis_pass,
            vis_aka_pass,
            river_mask,
            turn,
            clamped_kita,
            rules,
            options,
            call_opts,
            cancel,
        );
        (
            sum.expected_score,
            sum.win_prob,
            sum.tenpai_prob,
            sum.avg_win_score,
        )
    };

    // 2. Enumerate every legal call + legal non-kuikae discard
    let legal_calls = enumerate_legal_calls(hand13, called_melds, offered_tile, from_seat, rules);
    if legal_calls.is_empty() {
        return CallDecisionResult {
            pass_ev,
            pass_win_prob: pass_wp,
            pass_tenpai_prob: pass_tp,
            pass_avg_win_score: pass_avg,
            options: Vec::new(),
            recommend_call: false,
            best_option_index: None,
            ev_diff: 0.0,
        };
    }

    let defense_penalty = marginal_call_defense_penalty(existing_open_cnt, call_opts);
    let mut call_options: Vec<CallOptionAnalysis> = Vec::new();
    let mut next_melds_buf = [CalledMeld::Ankan {
        tile: 0,
        red_count: 0,
    }; 4];
    let cur_len = called_melds.len().min(3);
    next_melds_buf[..cur_len].copy_from_slice(&called_melds[..cur_len]);

    for (cm, rem_hand) in legal_calls {
        next_melds_buf[cur_len] = cm;
        let next_melds = &next_melds_buf[..cur_len + 1];
        let next_locked = (cur_len + 1) as u8;

        if matches!(cm, CalledMeld::Daiminkan { .. }) {
            // Daiminkan draws an immediate Rinshan replacement tile + flips 1 new Kandora
            if rem_draws == 0 {
                continue;
            }
            let sh_kan = shanten_with_melds(&rem_hand.counts, next_locked);
            if sh_kan > call_opts.max_open_shanten {
                continue;
            }
            let mut kan_solver = OpenEvSolver::new(
                rules,
                options,
                call_opts,
                dora_indicators,
                visible_outside,
                visible_akadora,
                clamped_kita,
                1, // 1 unflipped Kandora
                cancel,
            );
            let (k_wall, k_total) = kan_solver.wall_for_state(&rem_hand, next_melds, clamped_kita);
            let kan_renchan = kan_solver.renchan_bonus();
            let (raw_ev, wp, tp, future_cost) = if k_total == 0 {
                (0.0, 0.0, if sh_kan == 0 { 1.0 } else { 0.0 }, 0.0)
            } else if sh_kan == 0 {
                // Immediate Rinshan Tsumo (+1 han RinshanKaihou) or continue from tenpai
                let uk_k = ukeire_with_melds(&rem_hand.counts, &k_wall, next_locked);
                let inv_r = 1.0 / (k_total as f64);
                let mut rin_wp = 0.0f64;
                let mut rin_ev = 0.0f64;
                let mut win_c = rem_hand.counts;
                let meld_aka: u8 = next_melds
                    .iter()
                    .fold(0u8, |acc, m| acc.saturating_add(m.akadora_count()));
                for ut in &uk_k.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    win_c[c] += 1;
                    let dora_k = count_dora_for_with_melds(
                        &win_c,
                        next_melds,
                        dora_indicators,
                        rules.sanma,
                        clamped_kita,
                    );
                    let mut wall_after = k_wall;
                    wall_after[c] = wall_after[c].saturating_sub(1);
                    let splits = kan_solver.red_five_splits(&rem_hand, next_melds, c, rem_c);
                    for &(w_u8, is_red) in &splits {
                        if w_u8 == 0 {
                            continue;
                        }
                        let aka = rem_hand
                            .akadora_count()
                            .saturating_add(meld_aka)
                            .saturating_add(u8::from(is_red));
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: true,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei: false,
                            is_rinshan: true,
                            is_chankan: false,
                            is_tenhou: false,
                            is_chiihou: false,
                            dora: dora_k,
                            akadora: aka,
                            uradora: 0,
                            kita_dora: clamped_kita,
                            ankans: [0; 4],
                            ankan_count: 0,
                        };
                        if let Some(pts) = expected_score_with_unknown_indicators_and_melds(
                            &win_c,
                            next_melds,
                            &wall_after,
                            &ctx,
                            rules,
                            1,
                        ) {
                            let p = (w_u8 as f64) * inv_r;
                            rin_wp += p;
                            rin_ev += p * (pts + kan_renchan);
                        }
                    }
                    win_c[c] -= 1;
                }
                let cont_vec =
                    kan_solver.eval_tenpai_open(&rem_hand, next_melds, river_mask, clamped_kita);
                let cont_te = cont_vec[rem_draws];
                let p_miss = (1.0 - rin_wp).max(0.0);
                (
                    rin_ev + p_miss * (cont_te.expected_score as f64),
                    rin_wp + p_miss * (cont_te.win_prob as f64),
                    1.0,
                    p_miss * (cont_te.riichi_stick_cost as f64),
                )
            } else {
                // Non-tenpai Daiminkan: draw 1 immediate replacement tile + discard -> `rem_draws`
                let uk_k = ukeire_with_melds(&rem_hand.counts, &k_wall, next_locked);
                let inv_r = 1.0 / (k_total as f64);
                let mut eff_w = 0u32;
                let mut sum_ev = 0.0f64;
                let mut sum_wp = 0.0f64;
                let mut sum_tp = 0.0f64;
                let mut sum_cost = 0.0f64;
                let target_sh = sh_kan - 1;
                let target_budget = root_open_tegawari_budget(options, target_sh);
                let stay_budget = root_open_tegawari_budget(options, sh_kan);
                for ut in &uk_k.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    eff_w += rem_c as u32;
                    let splits = kan_solver.red_five_splits(&rem_hand, next_melds, c, rem_c);
                    for &(w_u8, is_red) in &splits {
                        if w_u8 == 0 {
                            continue;
                        }
                        let mut h14 = rem_hand;
                        let _ = h14.add_tile(Tile::new(c as u8, is_red));
                        let mut best_e = TurnEval::default();
                        let mut has_best = false;
                        for &dk_u8 in &TIE_BREAK_ORDER {
                            let dk = dk_u8 as usize;
                            if h14.counts[dk] == 0 {
                                continue;
                            }
                            let aka_bit = kind_akadora_bit(dk);
                            let disc_red =
                                aka_bit != 0 && (h14.akadora & aka_bit) != 0 && h14.counts[dk] == 1;
                            let mut h13 = h14;
                            let _ = h13.remove_tile(Tile::new(dk_u8, disc_red));
                            if shanten_with_melds(&h13.counts, next_locked) != target_sh {
                                continue;
                            }
                            let next_mask = river_mask | (1u64 << dk);
                            let v = kan_solver.eval_hand_open(
                                h13,
                                next_melds,
                                target_sh,
                                target_budget,
                                next_mask,
                                clamped_kita,
                            );
                            let e = v[rem_draws];
                            if !has_best || is_better_turn_eval(e, best_e) {
                                best_e = e;
                                has_best = true;
                            }
                        }
                        if has_best {
                            let p = (w_u8 as f64) * inv_r;
                            sum_ev += p * (best_e.expected_score as f64);
                            sum_wp += p * (best_e.win_prob as f64);
                            sum_tp += p * (best_e.tenpai_prob as f64);
                            sum_cost += p * (best_e.riichi_stick_cost as f64);
                        }
                    }
                }
                let miss_p = (k_total.saturating_sub(eff_w) as f64) * inv_r;
                let stay_v = kan_solver.eval_hand_open(
                    rem_hand,
                    next_melds,
                    sh_kan,
                    stay_budget,
                    river_mask,
                    clamped_kita,
                );
                let se = stay_v[rem_draws];
                (
                    sum_ev + miss_p * (se.expected_score as f64),
                    sum_wp + miss_p * (se.win_prob as f64),
                    sum_tp + miss_p * (se.tenpai_prob as f64),
                    sum_cost + miss_p * (se.riichi_stick_cost as f64),
                )
            };

            let net_ev = raw_ev - defense_penalty;
            let gross_hand_ev = raw_ev + future_cost - wp * kan_renchan;
            let avg = if wp > 1e-9 {
                (gross_hand_ev / wp).max(0.0)
            } else {
                0.0
            };
            call_options.push(CallOptionAnalysis {
                meld: cm,
                discard: None,
                shanten_after: sh_kan,
                raw_ev,
                defense_penalty,
                net_ev,
                win_prob: wp,
                tenpai_prob: tp,
                avg_win_score: avg,
                ev_diff_vs_pass: net_ev - pass_ev,
            });
            continue;
        }

        // Chi / Pon: evaluate every legal non-kuikae discard
        let kuikae_mask = cm.kuikae_forbidden_mask(rules.kuikae_allowed);
        let mut best_for_meld: Option<CallOptionAnalysis> = None;

        for k in 0..NUM_TILES {
            let cnt = rem_hand.counts[k];
            if cnt == 0 || (kuikae_mask & (1u64 << k)) != 0 {
                continue;
            }
            let aka_bit = kind_akadora_bit(k);
            let has_red = aka_bit != 0 && (rem_hand.akadora & aka_bit) != 0;
            let disc_variants: [(bool, bool); 2] = if has_red {
                if cnt > 1 {
                    [(true, false), (true, true)]
                } else {
                    [(true, true), (false, false)]
                }
            } else {
                [(true, false), (false, false)]
            };

            for &(active, disc_red) in &disc_variants {
                if !active {
                    continue;
                }
                let disc_tile = Tile::new(k as u8, disc_red);
                let mut h_after = rem_hand;
                let _ = h_after.remove_tile(disc_tile);
                let sh_after = shanten_with_melds(&h_after.counts, next_locked);
                if sh_after > call_opts.max_open_shanten {
                    continue;
                }
                let next_mask = river_mask | (1u64 << k);
                // Mark the post-call discard visible in `vis_after` so the DP never redraws it.
                let mut vis_after = *visible_outside;
                vis_after[k] = vis_after[k].saturating_add(1).min(4);
                let vis_aka_after = if disc_red {
                    visible_akadora | aka_bit
                } else {
                    visible_akadora
                };
                let mut disc_solver = OpenEvSolver::new(
                    rules,
                    options,
                    call_opts,
                    dora_indicators,
                    &vis_after,
                    vis_aka_after,
                    clamped_kita,
                    0,
                    cancel,
                );
                let disc_budget = root_open_tegawari_budget(options, sh_after);
                let v = disc_solver.eval_hand_open(
                    h_after,
                    next_melds,
                    sh_after,
                    disc_budget,
                    next_mask,
                    clamped_kita,
                );
                let te = v[rem_draws];

                let raw_ev = te.expected_score as f64;
                let wp = te.win_prob as f64;
                let tp = te.tenpai_prob as f64;
                let future_cost = (te.riichi_stick_cost as f64).max(0.0);
                let disc_renchan = disc_solver.renchan_bonus();
                let net_ev = raw_ev - defense_penalty;
                let gross_hand_ev = raw_ev + future_cost - wp * disc_renchan;
                let avg = if wp > 1e-9 {
                    (gross_hand_ev / wp).max(0.0)
                } else {
                    0.0
                };
                let cand = CallOptionAnalysis {
                    meld: cm,
                    discard: Some(disc_tile),
                    shanten_after: sh_after,
                    raw_ev,
                    defense_penalty,
                    net_ev,
                    win_prob: wp,
                    tenpai_prob: tp,
                    avg_win_score: avg,
                    ev_diff_vs_pass: net_ev - pass_ev,
                };
                if best_for_meld
                    .as_ref()
                    .is_none_or(|b| cand.net_ev > b.net_ev + 1e-4)
                {
                    best_for_meld = Some(cand);
                }
            }
        }

        if let Some(best_opt) = best_for_meld {
            call_options.push(best_opt);
        }
    }

    call_options.sort_by(|a, b| {
        b.net_ev
            .partial_cmp(&a.net_ev)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let (recommend_call, best_option_index, ev_diff) = match call_options.first() {
        Some(best) => (best.net_ev > pass_ev + 1e-4, Some(0), best.net_ev - pass_ev),
        None => (false, None, 0.0),
    };

    CallDecisionResult {
        pass_ev,
        pass_win_prob: pass_wp,
        pass_tenpai_prob: pass_tp,
        pass_avg_win_score: pass_avg,
        options: call_options,
        recommend_call,
        best_option_index,
        ev_diff,
    }
}

struct OfferEntry {
    p_opp: f64,
    pon_vecs: Vec<[TurnEval; MAX_TURNS_CAP + 1]>,
    chi_vecs: Vec<[TurnEval; MAX_TURNS_CAP + 1]>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ev::EvModel;
    use crate::rules::Wind;

    fn realistic_opts() -> EvOptions {
        EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        }
    }

    #[test]
    fn test_yakunashi_open_tenpai_scores_zero_except_haitei() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;
        rules.haitei = false; // Pure yakunashi test (no Haitei/Houtei)
        let opts = realistic_opts();

        // Open hand with 1m (breaks Tanyao, no Yakuhai, no flush):
        // Open Chi 123m + Closed 234m 456p 78s 55p (10 closed tiles -> tenpai waiting on 6s/9s)
        let hand = HandCounts::from_mpsz("234m45655p78s").unwrap();
        let chi_123m = CalledMeld::Chi {
            start: 0,
            called_tile: Tile::normal(0),
            red_mask: 0,
        };
        let res = evaluate_open_hand(
            &hand,
            &[chi_123m],
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        assert!(res.ev_computed);
        assert_eq!(res.shanten, 0);
        assert_eq!(
            res.win_prob, 0.0,
            "Yakunashi open tenpai must have 0 win prob"
        );
        assert_eq!(res.expected_score, 0.0);

        // With Haitei enabled, only the final turn can win via Haitei/Houtei (tiny non-zero EV)
        rules.haitei = true;
        let res_h = evaluate_open_hand(
            &hand,
            &[chi_123m],
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            17, // 1 draw left -> Haitei/Houtei turn
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        assert!(res_h.win_prob > 0.0);
        assert!(res_h.expected_score > 0.0);
    }

    #[test]
    fn test_open_call_decision_yakuhai_pon_plus_ev_vs_cheap_closed_hand_pass() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;
        let opts = realistic_opts();

        // Case 1: High-value openable hand (Haku pair + 2 dora + 1-shanten) offered Haku (31) on turn 9
        // Closed 13 tiles: 234m 5567p 34s 55z 99s (dora indicator 4p -> 5p is dora -> 2 dora!)
        // Calling Pon on Haku (5z) puts us in immediate 1-han Haku + 2-dora + red = Mangan-ish Tenpai (25s/58p)!
        let hand_yakuhai = HandCounts::from_mpsz("234m0567p3488s55z").unwrap();
        let res_pon = evaluate_call_decision(
            &hand_yakuhai,
            &[],
            Tile::normal(31), // Haku
            CallFrom::Toimen,
            &[12], // 4p -> 5p dora
            &[0; NUM_TILES],
            0,
            0,
            9,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        assert!(!res_pon.options.is_empty());
        assert!(
            res_pon.recommend_call,
            "Pon Haku into 3-dora immediate Tenpai on turn 9 must be +EV (pass={:.1}, best={:.1})",
            res_pon.pass_ev, res_pon.options[0].net_ev
        );
        assert!(res_pon.ev_diff > 0.0);
        assert_eq!(res_pon.options[0].shanten_after, 0);

        // Case 2: Strong closed Pinfu/Riichi-ready 1-shanten hand offered a cheap 1-han Tanyao Chi on turn 3
        // Closed 13 tiles: 234m 567m 23p 67p 456s (beautiful double ryanmen Pinfu + Tanyao + Riichi + Ippatsu + Ura!)
        // Offered 4p from Kamicha: calling Chi destroys Riichi/Pinfu/MenzenTsumo for a bare 1000-pt open Tanyao!
        let hand_pinfu = HandCounts::from_mpsz("234567m2367p456s").unwrap();
        let res_cheap = evaluate_call_decision(
            &hand_pinfu,
            &[],
            Tile::normal(12), // 4p
            CallFrom::Kamicha,
            &[0], // 1m -> 2m dora (1 dora)
            &[0; NUM_TILES],
            0,
            0,
            3,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        assert!(!res_cheap.options.is_empty());
        assert!(
            !res_cheap.recommend_call,
            "Cheap 1-han Chi breaking a fast closed Riichi+Pinfu hand on turn 3 must Pass (pass={:.1}, best={:.1})",
            res_cheap.pass_ev,
            res_cheap.options[0].net_ev
        );
    }

    #[test]
    fn test_call_decision_enforces_kuikae_restriction() {
        let rules = Rules::mahjong_soul(); // kuikae_allowed = false
        let opts = realistic_opts();

        // Hand: 234m 567p 4567s 56s 8s? Specifically 56s in hand + 7s in hand, offered 4s from Kamicha.
        // Calling 4s with 56s forbids discarding 4s or 7s!
        let hand = HandCounts::from_mpsz("234m567p567s888p2p").unwrap();
        let res = evaluate_call_decision(
            &hand,
            &[],
            Tile::normal(21), // 4s
            CallFrom::Kamicha,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            8,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        for opt in &res.options {
            if let CalledMeld::Chi {
                start: 21,
                called_tile,
                ..
            } = opt.meld
            {
                if called_tile.kind == 21 {
                    let disc = opt.discard.expect("Chi requires discard");
                    assert_ne!(disc.kind, 21, "Kuikae forbids discarding 4s");
                    assert_ne!(disc.kind, 24, "Kuikae forbids discarding suji-swap 7s");
                }
            }
        }
    }

    #[test]
    fn test_sanma_forbids_chi_and_allows_pon() {
        let mut sanma = Rules::mahjong_soul();
        sanma.sanma = true;
        let hand = HandCounts::from_mpsz("234p567s88p11z999s").unwrap();
        // Offered 1p from Kamicha: cannot Chi in 3P Sanma
        let calls_chi =
            enumerate_legal_calls(&hand, &[], Tile::normal(9), CallFrom::Kamicha, &sanma);
        assert!(calls_chi.is_empty(), "3P Sanma must never allow Chi");

        // Offered East (27) from Kamicha: Pon IS legal in 3P Sanma
        let calls_pon =
            enumerate_legal_calls(&hand, &[], Tile::normal(27), CallFrom::Kamicha, &sanma);
        assert_eq!(calls_pon.len(), 1);
        assert!(matches!(calls_pon[0].0, CalledMeld::Pon { tile: 27, .. }));
    }

    #[test]
    fn test_open_ev_probability_conservation_and_accounting() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;
        let opts = realistic_opts();

        // Open 1-shanten Tanyao + Dora hand: Open Pon 5s (with red) + 23m 45p 67p 33m 88s (10 closed tiles)
        let hand = HandCounts::from_mpsz("2333m4567p88s").unwrap();
        let pon_5s = CalledMeld::Pon {
            tile: 22,
            from: CallFrom::Shimocha,
            red_count: 1,
        };
        let res = evaluate_open_hand(
            &hand,
            &[pon_5s],
            &[21], // 4s -> 5s dora (4 dora!)
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        assert!(res.ev_computed);
        assert_eq!(res.shanten, 1);
        assert!(res.tenpai_prob >= 0.0 && res.tenpai_prob <= 1.0 + 1e-6);
        assert!(res.win_prob >= 0.0 && res.win_prob <= res.tenpai_prob + 1e-6);
        assert!(res.expected_score > 0.0);
        // Accounting identity: win_prob * avg_win_score - call_defense_cost == expected_score
        let net_check = res.win_prob * res.avg_win_score - res.call_defense_cost;
        assert!(
            (net_check - res.expected_score).abs() < 1e-2,
            "Open accounting mismatch: {:.4} vs {:.4} (cost={:.2})",
            net_check,
            res.expected_score,
            res.call_defense_cost
        );
    }

    #[test]
    fn test_open_defense_shrinkage_tegawari_and_dealer_renchan_on_4s_vs_2m_case() {
        // Exact user-reported East 1 Dealer position (Turn 5, Dora indicator 2m -> 3m Dora):
        // Open [5z5z5z] (Haku Pon), Closed 11 tiles: 244m 223345s 33z.
        // Compares cutting 4s (2-shanten Toitoi chase) vs 1-shanten discards (4m, 2s, 5s, 2m).
        let mut rules = Rules::mahjong_soul();
        rules.round_wind = Wind::East;
        rules.seat_wind = Wind::East; // Dealer
        let pon_haku = CalledMeld::Pon {
            tile: 31,
            from: CallFrom::Toimen,
            red_count: 0,
        };
        let dora_inds = [1u8]; // 2m -> 3m Dora
                               // Rivers from `#t4=1&w=e1&sc=250,250,250,250&d=2m&h=244m22345s33z3s&r0=7z9m19p&m0=p5z-a&r1=2z9s1z9p&r2=9m15z~9p&r3=6z7s3p`
        let mut vis_base = [0u8; NUM_TILES];
        for k in [
            1usize, // dora indicator 2m
            33, 8, 9, 17, // r0: 7z 9m 1p 9p
            28, 26, 27, 17, // r1: 2z 9s 1z 9p
            8, 27, 17, // r2: 9m 1z 9p (5z is inside own meld!)
            32, 24, 11, // r3: 6z 7s 3p
        ] {
            vis_base[k] += 1;
        }
        let river_mask = (1u64 << 33) | (1u64 << 8) | (1u64 << 9) | (1u64 << 17);

        let eval_cut =
            |hand_mpsz: &str, cut_kind: usize, opts: &EvOptions, call_opts: &CallEvalOptions| {
                let h = HandCounts::from_mpsz(hand_mpsz).unwrap();
                let mut vis = vis_base;
                vis[cut_kind] = vis[cut_kind].saturating_add(1).min(4);
                evaluate_open_hand(
                    &h,
                    &[pon_haku],
                    &dora_inds,
                    &vis,
                    0,
                    river_mask | (1u64 << cut_kind),
                    5,
                    0,
                    &rules,
                    opts,
                    call_opts,
                    None,
                )
            };

        let std_no_renchan = realistic_opts();
        let deep_no_renchan = EvOptions {
            allow_tegawari: true,
            ..realistic_opts()
        };
        let std_dealer_renchan = EvOptions {
            table_renchan_bonus: 1_000.0,
            ..realistic_opts()
        };
        let zero_pen_call = CallEvalOptions {
            defense_penalty_override: Some(0.0),
            ..CallEvalOptions::default()
        };
        let default_call = CallEvalOptions::default();

        // 1. Multi-meld defense shrinkage penalty strictly lowers 2-shanten Toitoi (`4s`) EV
        let cut_4s_zero_pen = eval_cut("244m22335s33z", 21, &std_no_renchan, &zero_pen_call);
        let cut_4s_pen = eval_cut("244m22335s33z", 21, &std_no_renchan, &default_call);
        assert!(
            cut_4s_pen.call_defense_cost > 100.0,
            "2-shanten open Toitoi chase must incur material future multi-meld defense cost, got {:.2}",
            cut_4s_pen.call_defense_cost
        );
        assert!(
            cut_4s_pen.expected_score < cut_4s_zero_pen.expected_score - 100.0,
            "Multi-meld defense shrinkage must meaningfully lower 4s EV ({:.1} vs zero-pen {:.1})",
            cut_4s_pen.expected_score,
            cut_4s_zero_pen.expected_score
        );
        assert!(!cut_4s_pen.truncated);

        // 2. Bounded same-shanten open tegawari is strictly monotone and improves 1-shanten `2m`
        //    (`44m 223345s 33z` can Pon `3s` or draw Dora `3m` without breaking 1-shanten!)
        let cut_2m_std = eval_cut("44m223345s33z", 1, &std_no_renchan, &default_call);
        let cut_2m_deep = eval_cut("44m223345s33z", 1, &deep_no_renchan, &default_call);
        let mut s_no_teg = OpenEvSolver::new(
            &rules,
            &std_no_renchan,
            &default_call,
            &dora_inds,
            &{
                let mut v = vis_base;
                v[1] += 1;
                v
            },
            0,
            0,
            0,
            None,
        );
        let h_2m = HandCounts::from_mpsz("44m223345s33z").unwrap();
        let rem5 = (rules.effective_max_turns() as usize).saturating_sub(5);
        let no_teg_ev =
            s_no_teg.eval_hand_open(h_2m, &[pon_haku], 1, 0, river_mask | (1u64 << 1), 0)[rem5]
                .expected_score as f64;
        assert!(
            cut_2m_std.expected_score > no_teg_ev + 50.0,
            "Same-shanten open tegawari (Pon 3s / Dora 3m) must improve 2m cut ({:.1} > no-teg {:.1})",
            cut_2m_std.expected_score,
            no_teg_ev
        );
        assert!(
            cut_2m_deep.expected_score >= cut_2m_std.expected_score - 1e-2,
            "Deep Tegawari must be monotone vs Standard ({:.1} >= {:.1})",
            cut_2m_deep.expected_score,
            cut_2m_std.expected_score
        );
        assert!(!cut_2m_std.truncated);
        assert!(!cut_2m_deep.truncated);

        // 3. Match-aware Dealer renchan equity (+1,000/win) preserves exact pure hand avg_win_score
        //    and exact accounting identity, and lifts fast 1-shanten Dealer discards above 2-shanten `4s`!
        let cut_4s_ren = eval_cut("244m22335s33z", 21, &std_dealer_renchan, &default_call);
        let cut_4m_ren = eval_cut("24m223345s33z", 3, &std_dealer_renchan, &default_call);
        let cut_2s_ren = eval_cut("244m23345s33z", 19, &std_dealer_renchan, &default_call);
        let cut_2m_ren = eval_cut("44m223345s33z", 1, &std_dealer_renchan, &default_call);

        for (label, r_no_ren, r_ren) in [
            (
                "4s",
                eval_cut("244m22335s33z", 21, &std_no_renchan, &default_call),
                cut_4s_ren,
            ),
            (
                "4m",
                eval_cut("24m223345s33z", 3, &std_no_renchan, &default_call),
                cut_4m_ren,
            ),
            (
                "2s",
                eval_cut("244m23345s33z", 19, &std_no_renchan, &default_call),
                cut_2s_ren,
            ),
            ("2m", cut_2m_std, cut_2m_ren),
        ] {
            let expected_identity =
                r_ren.win_prob * (r_ren.avg_win_score + 1_000.0) - r_ren.call_defense_cost;
            assert!(
                (expected_identity - r_ren.expected_score).abs() < 1.0,
                "Exact Dealer renchan + defense accounting failed on {}: {:.2} vs {:.2}",
                label,
                expected_identity,
                r_ren.expected_score
            );
            // Dealer renchan bonus must NOT artificially inflate pure hand avg_win_score by +1000
            assert!(
                r_ren.avg_win_score <= r_no_ren.avg_win_score + 100.0,
                "Dealer renchan bonus must not inflate pure hand avg_win_score on {} (ren={:.1} vs no_ren={:.1})",
                label,
                r_ren.avg_win_score,
                r_no_ren.avg_win_score
            );
        }
        assert!(
            cut_4m_ren.expected_score > cut_4s_ren.expected_score + 500.0,
            "1-shanten 4m ({:.1}) keeping Dora 3m + Souzu Honitsu must decisively beat 2-shanten 4s ({:.1})",
            cut_4m_ren.expected_score,
            cut_4s_ren.expected_score
        );
        assert!(
            cut_2m_ren.expected_score > cut_4s_ren.expected_score + 500.0,
            "1-shanten 2m ({:.1}) keeping Souzu Honitsu + Toitoi backup must decisively beat 2-shanten 4s ({:.1})",
            cut_2m_ren.expected_score,
            cut_4s_ren.expected_score
        );
        assert!(
            cut_4m_ren.expected_score > cut_2s_ren.expected_score + 500.0,
            "Shedding manzu (4m={:.1}) must decisively beat breaking Souzu Honitsu (2s={:.1})",
            cut_4m_ren.expected_score,
            cut_2s_ren.expected_score
        );
    }

    #[test]
    fn test_analyze_discards_with_compute_open_ev_and_daiminkan_call_decision() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;
        let mut opts = realistic_opts();
        opts.compute_open_ev = true;

        // 14-tile hand with Haku pair + 2 dora (1-shanten): analyze_discards_full populates open_* fields
        let h14 = HandCounts::from_mpsz("234m0567p3488s551z").unwrap();
        let res = crate::ev::analyze_discards_full(
            &h14,
            &[12], // 4p -> 5p dora
            &[0; NUM_TILES],
            0,
            0,
            7,
            0,
            &[],
            &rules,
            &opts,
            None,
        );
        let computed_open: Vec<_> = res
            .candidates
            .iter()
            .filter(|c| c.open_ev_computed)
            .collect();
        assert!(
            !computed_open.is_empty(),
            "Realistic mode with compute_open_ev must populate open_* stats"
        );
        for c in &computed_open {
            assert!(c.open_tenpai_prob >= 0.0 && c.open_tenpai_prob <= 1.0 + 1e-6);
            assert!(c.open_win_prob >= 0.0 && c.open_win_prob <= c.open_tenpai_prob + 1e-6);
            let net_check = c.open_win_prob * c.open_avg_win_score - c.open_call_defense_cost;
            assert!(
                (net_check - c.open_expected_score).abs() < 1e-1,
                "open_win_prob * open_avg_win_score - open_call_defense_cost must match open_expected_score ({:.2} vs {:.2})",
                net_check,
                c.open_expected_score
            );
        }

        // Daiminkan evaluation: 3 Haku + tenpai shape offered 4th Haku
        let h13_kan = HandCounts::from_mpsz("234m456p78s99p555z").unwrap();
        let kan_res = evaluate_call_decision(
            &h13_kan,
            &[],
            Tile::normal(31), // 4th Haku
            CallFrom::Toimen,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            8,
            0,
            &rules,
            &opts,
            &CallEvalOptions::default(),
            None,
        );
        let daiminkan_opt = kan_res
            .options
            .iter()
            .find(|o| matches!(o.meld, CalledMeld::Daiminkan { tile: 31, .. }));
        assert!(
            daiminkan_opt.is_some(),
            "Holding 3 copies offered 4th must include a Daiminkan option"
        );
        let dk = daiminkan_opt.unwrap();
        assert!(dk.discard.is_none());
        assert_eq!(dk.shanten_after, 0);
        assert!(dk.raw_ev > 0.0);
    }
}
