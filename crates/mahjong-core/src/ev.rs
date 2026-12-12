use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_ankans, expected_score_with_unknown_indicators, is_valid_riichi_ankan,
    pack_ankans, score_hand, WinContext, Yaku, ALL_YAKU, NUM_YAKU,
};
use crate::shanten::{kokushi_shanten, shanten_with_melds, ukeire_with_melds};
use crate::tile::{
    is_dragon, is_honor, kind_akadora_bit, tile_rank, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER,
    TILE_NORTH,
};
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
    /// Expected forfeited Riichi deposit stick cost (`1000 * P(riichi_and_no_win)`).
    /// Zero for Classic Solo mode and for Realistic Dama branches.
    riichi_stick_cost: f32,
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

/// Official Riichi declaration deposit stick cost (1,000 pts).
///
/// Methodology: In Realistic mode, declaring Riichi forfeits 1,000 pts whenever the hand fails
/// to win (`-1000 * (1 - P(win))`); winning recovers your own stick (net 0 stick change).
pub const RIICHI_STICK_COST: f64 = 1000.0;

/// Default effective draw multiplier `k` for Classic Solo saturation-aware furiten penalty.
///
/// Methodology: Heuristic parameter approximating opponent discard defense when only solo Tsumo
/// probabilities are computed (`4.0` = 3 opponents with zero folding, `3.0` = typical defense,
/// `2.0` = heavy Riichi folding). User-tunable in Settings.
pub const DEFAULT_FURITEN_K: f64 = 3.0;

/// Default Realistic 4P effective draw factor `k` under Riichi (`2.2`).
///
/// Source & Methodology: Calibrated to published Tenhou Houou (鳳凰卓, 7-dan+) 4-player Riichi
/// win splits (~45% Tsumo / ~55% Ron). Under our competing-risks hazard split `Tsumo = 1/k`,
/// `Ron = (k - 1)/k`, `k = 2.2` yields `45.5%` Tsumo / `54.5%` Ron (vs. `k = 4.0` with zero
/// opponent folding). In 3P (Sanma, 2 opponents), the opponent-draw portion `(k - 1)` is scaled
/// by `2/3` (`1 + 1.2 * 2/3 = 1.8`, yielding `55.6%` Tsumo / `44.4%` Ron), aligning with
/// published Tenhou Houou Sanma (~50–55% Tsumo-leaning Riichi split).
pub const DEFAULT_REALISTIC_K_RIICHI: f64 = 2.2;

/// Default Realistic 4P effective draw factor `k` under Dama (`3.0`).
///
/// Source & Methodology: Calibrated to published Tenhou Houou 4-player Dama win splits
/// (~33% Tsumo / ~67% Ron, since opponents do not fold against an undeclared tenpai as heavily
/// as against Riichi). With `k = 3.0`, `1/k = 33.3%` Tsumo / `66.7%` Ron. In 3P (Sanma, 2
/// opponents), scaling `(k - 1)` by `2/3` yields `k = 2.33` (`42.9%` Tsumo / `57.1%` Ron).
pub const DEFAULT_REALISTIC_K_DAMA: f64 = 3.0;

/// Default fraction of turn-1 Riichi wins that retain Ippatsu unbroken by opponent calls (`0.85`).
///
/// Source & Methodology: Calibrated to published Tenhou Houou 4P statistics (~15–20% Ippatsu
/// occurrence on Riichi wins, corresponding to ~15% single-orbit call disruption probability).
/// Shared as the default in 3P (Sanma) because Houou Sanma-specific Ippatsu-break survival data
/// is scarce; self-Kita canceling Ippatsu is modeled explicitly by exact rules. User-tunable.
pub const DEFAULT_REALISTIC_IPPATSU_KEEP: f64 = 0.85;

/// Oya (Dealer) vs. Ko (Non-Dealer) multiplier on the opponent-Ron portion `(k_riichi - 1)` in 4P.
///
/// Source & Methodology: Calibrated to a 2.5M-hanchan Tenhou Houou 4P Riichi dataset showing Oya
/// Riichi wins `48.5%` (`25.6%` Tsumo / `22.9%` Ron => `52.8%` Tsumo share => `k ≈ 1.90`), while
/// Ko Riichi wins `50.1%` (`~43.1%` Tsumo share => `k ≈ 2.30`, preserving the `2.20` table mean:
/// `0.25 * 0.75 + 0.75 * (13/12) = 1.00`). Opponents fold tighter against `1.5x` dealer Riichi.
/// Applied in 4P only (`3P` remains seat-agnostic until verified 3P Houou Oya/Ko splits exist).
pub const OYA_K_RIICHI_OPP_SCALE: f64 = 0.75;
pub const KO_K_RIICHI_OPP_SCALE: f64 = 13.0 / 12.0;

/// Oya (Dealer) vs. Ko (Non-Dealer) multiplier on 4P per-turn opponent-win cutoff hazard.
///
/// Source & Methodology: In Tenhou Houou 4P, Oya wins ~26% of hands vs. Ko ~20%. Consequently,
/// Oya faces 3 Ko opponents (~60% combined opponent win share => `0.90x` baseline hazard), whereas
/// Ko faces 1 Oya + 2 Ko (~66% combined opponent win share => `31/30 ≈ 1.033x` baseline hazard),
/// preserving the exact table average (`0.25 * 0.90 + 0.75 * (31/30) = 1.00`).
pub const OYA_CUTOFF_SCALE: f64 = 0.90;
pub const KO_CUTOFF_SCALE: f64 = 31.0 / 30.0;

/// Computes the active Realistic-mode Riichi draw factor `k_riichi`, applying 3P 2-opponent scaling
/// or 4P Oya/Ko seat calibration when enabled.
#[inline]
pub fn effective_realistic_k_riichi(raw_k: f64, rules: &Rules, seat_adjustments: bool) -> f64 {
    let raw = if raw_k.is_finite() {
        raw_k.clamp(1.0, 4.0)
    } else {
        DEFAULT_REALISTIC_K_RIICHI
    };
    if rules.sanma {
        // Scale 3-opponent draw multiplier (raw - 1) by 2/3 for 2 opponents, capped at 3.0
        (1.0 + (raw - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0)
    } else if seat_adjustments {
        let scale = if rules.is_dealer() {
            OYA_K_RIICHI_OPP_SCALE
        } else {
            KO_K_RIICHI_OPP_SCALE
        };
        (1.0 + (raw - 1.0) * scale).clamp(1.0, 4.0)
    } else {
        raw
    }
}

/// Computes the active per-turn opponent-win cutoff hazard for `table_turn` (`1..=18`), applying
/// 3P Sanma calibration or 4P Oya/Ko seat calibration when enabled.
#[inline]
pub fn effective_cutoff_hazard(table_turn: usize, rules: &Rules, seat_adjustments: bool) -> f64 {
    if rules.sanma {
        houou_sanma_opponent_cutoff_hazard(table_turn)
    } else {
        let base = houou_opponent_cutoff_hazard(table_turn);
        if seat_adjustments {
            let scale = if rules.is_dealer() {
                OYA_CUTOFF_SCALE
            } else {
                KO_CUTOFF_SCALE
            };
            (base * scale).clamp(0.0, 0.99)
        } else {
            base
        }
    }
}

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

/// Tenhou Houou (7-dan+) 4-player per-turn probability that an opponent wins and ends the round
/// at `table_turn` (`1..=18`).
///
/// Source & Methodology: Piecewise-constant hazard schedule calibrated to published Tenhou Houou
/// 4P aggregate metrics (~22% win rate per player => ~66% combined 3-opponent win share, ~16%
/// exhaustive draw rate, ~turn 11–12 average winning turn). Cumulative 18-turn survival if the
/// player never wins is `(1-0.01)^4 * (1-0.045)^4 * (1-0.085)^4 * (1-0.105)^6 ≈ 0.288`
/// (~71.2% cutoff when player doesn't win; ~66% when player wins ~22% of hands).
#[inline]
pub fn houou_opponent_cutoff_hazard(table_turn: usize) -> f64 {
    match table_turn {
        0..=4 => 0.01,
        5..=8 => 0.045,
        9..=12 => 0.085,
        _ => 0.105,
    }
}

/// Tenhou Houou Sanma (3-player, 7-dan+) per-turn probability that one of the 2 opponents wins
/// and ends the round at `table_turn` (`1..=18`).
///
/// Source & Methodology: Piecewise-constant hazard schedule calibrated to published Tenhou Houou
/// Sanma aggregate metrics (~28–29% win rate per player => ~57% combined 2-opponent win share,
/// ~10–15% exhaustive draw rate, ~turn 10.5–11.5 average winning turn). Compared to 4P, early
/// hazard (turns 1–4) is higher due to faster 108-tile tenpai, while late hazard is lower because
/// only 2 opponents compete. Cumulative 18-turn survival if the player never wins is
/// `(1-0.015)^4 * (1-0.045)^4 * (1-0.075)^4 * (1-0.085)^6 ≈ 0.336` (~66.4% cutoff when player
/// doesn't win; ~57% when player wins ~28% of hands).
#[inline]
pub fn houou_sanma_opponent_cutoff_hazard(table_turn: usize) -> f64 {
    match table_turn {
        0..=4 => 0.015,
        5..=8 => 0.045,
        9..=12 => 0.075,
        _ => 0.085,
    }
}

/// Tile-class relative Ron probability multiplier for Realistic mode (`1.0` = average wait tile).
///
/// Source & Methodology: Derived from published Tenhou Houou wait-tile analyses across millions
/// of Riichi hands (e.g., *Modern Mahjong Theory* / Houou wait-tile breakdown):
/// - Tsumo rate per unseen copy is flat across tile classes (`1.00x`, purely proportional to wall count).
/// - Ron rate varies sharply by tile utility & opponent folding: middle tiles (`4/5/6`, ~4.6% Ron)
///   are held longest and folded hardest, terminals (`1/9`, ~9.5% Ron) are discarded ~2x as often,
///   and honors (`1z–7z`, ~12.5–14.2%+ Ron, highest for guest winds) are discarded ~2.5–3x as often.
/// - Weights are normalized so a typical Houou wait mix (heavily weighted toward `3–7` ryanmen)
///   averages `~1.00x`, preserving overall `k_riichi` / `k_dama` calibration while differentiating
///   wait quality (e.g., `1/9` or honor shanpon vs. `5` kanchan).
#[inline]
pub fn wait_ron_weight(kind: usize, rules: &Rules) -> f64 {
    if is_honor(kind) {
        let is_value_honor = is_dragon(kind)
            || kind == rules.round_wind.tile_kind()
            || kind == rules.seat_wind.tile_kind();
        if is_value_honor {
            1.45
        } else {
            1.75
        }
    } else {
        match tile_rank(kind) {
            0 | 8 => 1.35, // Terminals 1, 9
            1 | 7 => 1.08, // Outer simples 2, 8
            2 | 6 => 0.95, // 3, 7
            3..=5 => 0.80, // Inner simples 4, 5, 6
            _ => 1.0,
        }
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

/// Returns true if the `(13 - 3 * locked_melds)`-tile tenpai hand (`shanten == 0`) has ANY
/// winning wait tile kind present in `discarded_mask` (including 0-remaining dead wait tiles).
pub fn is_tenpai_furiten_with_melds(
    counts: &[u8; NUM_TILES],
    discarded_mask: u64,
    locked_melds: u8,
) -> bool {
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
            let wins = shanten_with_melds(&test, locked_melds) == -1;
            test[k] -= 1;
            if wins {
                return true;
            }
        }
    }
    false
}

/// Returns true if the 13-tile tenpai hand (`shanten == 0`) has ANY winning wait tile kind present
/// in `discarded_mask` (including 0-remaining dead wait tiles).
pub fn is_tenpai_furiten(counts: &[u8; NUM_TILES], discarded_mask: u64) -> bool {
    is_tenpai_furiten_with_melds(counts, discarded_mask, 0)
}

/// Fast 1-step estimate of the fraction of 1-shanten -> tenpai advances whose best tenpai wait
/// lands in furiten against `discarded_mask` (used when full-tree furiten tracking is disabled).
fn estimate_1shanten_furiten_prob_with_melds(
    hand13: &HandCounts,
    wall: &[u8; NUM_TILES],
    uk: &crate::shanten::UkeireResult,
    discarded_mask: u64,
    locked_melds: u8,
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
            if shanten_with_melds(&h14.counts, locked_melds) == 0 {
                let mut w13 = *wall;
                w13[c] = w13[c].saturating_sub(1);
                let uk13 = ukeire_with_melds(&h14.counts, &w13, locked_melds).total_count;
                let next_mask = discarded_mask | (1u64 << d);
                let is_fur = is_tenpai_furiten_with_melds(&h14.counts, next_mask, locked_melds);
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

/// Tegawari budget at a root candidate (post-discard / Kita / Ankan) with shanten `sh`.
/// Satisfies `root_tegawari_budget(s) >= advance_tegawari_budget(s) + 1` whenever tegawari
/// is active at shanten `s`, so a backtracked `(s + 1)`-shanten discard can never gain a
/// strictly larger future search horizon than an `s`-shanten discard reaching the same
/// `s`-shanten state via tegawari.
#[inline]
fn root_tegawari_budget(options: &EvOptions, sh: i8) -> u8 {
    if sh <= 0 {
        0
    } else if options.allow_tegawari {
        match sh {
            1 => 2,
            2 => 1,
            _ => 0,
        }
    } else if options.improve_1shanten {
        match sh {
            1 | 2 => 1,
            _ => 0,
        }
    } else {
        0
    }
}

/// Tegawari budget granted upon advancing shanten (`cur_shanten -> target_sh = cur_shanten - 1`).
/// - On `3 -> 2`: always `0`, matching a root 2-shanten hand after `2 -> 2` (`1 - 1 = 0`).
/// - On `2 -> 1`: in Deep Tegawari, preserves `cur_budget.min(1)` (matching root 1-shanten after
///   `1 -> 1` (`2 - 1 = 1`) without exploding `2 -> 2 -> 1 -> 1`); in standard mode, `0`
///   (matching root 1-shanten after `1 -> 1` (`1 - 1 = 0`)).
#[inline]
fn advance_tegawari_budget(options: &EvOptions, target_sh: i8, cur_budget: u8) -> u8 {
    if target_sh == 1 && options.allow_tegawari {
        cur_budget.min(1)
    } else {
        0
    }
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
    /// Realistic mode: fraction of turn-1 Riichi wins that keep Ippatsu unbroken by calls (default `0.85`).
    #[serde(default = "default_realistic_ippatsu_keep")]
    pub realistic_ippatsu_keep: f64,
    /// Realistic mode: weight per-tile Ron rate by Houou wait-tile class (`4–6` lower, `1/9` & honors higher).
    #[serde(default = "default_true")]
    pub realistic_wait_weights: bool,
    /// Realistic 4P mode: apply Houou Oya vs. Ko `k_riichi` and opponent-cutoff seat calibration.
    #[serde(default = "default_true")]
    pub realistic_seat_adjustments: bool,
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
            realistic_wait_weights: true,
            realistic_seat_adjustments: true,
        }
    }
}

/// Analysis of calling Kita (北抜き — North wind extraction) from a 14-tile 3P hand.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KitaAnalysis {
    pub shanten: i8,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

/// Analysis of calling Closed Kan (Ankan / 暗槓) on a 4-of-a-kind tile kind.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnkanAnalysis {
    pub tile: Tile,
    pub shanten: i8,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

/// Evaluation of Riichi Okuri-kan (Ankan after drawing the 4th tile while Riichi-locked).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiichiAnkanDecisionResult {
    pub can_ankan: bool,
    pub ankan_ev: f64,
    pub ankan_win_prob: f64,
    pub tsumogiri_ev: f64,
    pub tsumogiri_win_prob: f64,
    pub recommend_ankan: bool,
    pub ev_diff: f64,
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
    /// Optional 3P Kita (北抜き) action evaluation when holding North (`4z`) with Kita enabled.
    #[serde(default)]
    pub kita_candidate: Option<KitaAnalysis>,
    /// Optional Closed Kan (Ankan / 暗槓) action evaluations for each 4-of-a-kind held in hand.
    #[serde(default)]
    pub ankan_candidates: Vec<AnkanAnalysis>,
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
    #[serde(default)]
    pub riichi_stick_cost: f64,
    pub dama_ev: f64,
    pub dama_win_prob: f64,
    pub dama_avg_win_score: f64,
    #[serde(default)]
    pub dama_stick_cost: f64,
    #[serde(default)]
    pub pure_dama_ev: f64,
    #[serde(default)]
    pub pure_dama_win_prob: f64,
    #[serde(default)]
    pub pure_dama_avg_win_score: f64,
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
        if !rules.allows_kind(k) {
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
        if rules.allows_kind(k) {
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
    /// Number of Kita (North) tiles already extracted on the table before this search
    base_kita_dora: u8,
    /// Locked closed-kan (Ankan) tile kinds (`0..ankan_count`)
    locked_ankans: [u8; 4],
    ankan_count: u8,
    /// Number of unflipped Kandora indicators pending (`0` normally; `1` when simulating root Ankan)
    extra_unknown_kandora: u8,
    max_turns: usize,
    cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    /// Memoized `cur_shanten <= 0` tenpai evaluations keyed by `(hand, kita_dora, is_furiten)`
    /// so repeated transitions into the same tenpai hand across tegawari/DP branches don't
    /// recompute Riichi + Dama + Uradora from scratch.
    tenpai_cache: FxHashMap<u128, [TurnEval; MAX_TURNS_CAP + 1]>,
    cancel: Option<&'a AtomicBool>,
    truncated: bool,
}

impl<'a> EvSolver<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        rules: &'a Rules,
        options: &'a EvOptions,
        dora_indicators: &'a [u8],
        visible_outside: &[u8; NUM_TILES],
        visible_akadora: u8,
        base_kita_dora: u8,
        ankans: &[u8],
        extra_unknown_kandora: u8,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
        let (locked_ankans, ankan_count) = pack_ankans(ankans);
        Self {
            rules,
            options,
            dora_indicators,
            base_pool: build_base_pool(visible_outside, rules),
            visible_akadora,
            base_kita_dora: base_kita_dora.min(4),
            locked_ankans,
            ankan_count,
            extra_unknown_kandora: extra_unknown_kandora.min(1),
            max_turns,
            cache: FxHashMap::default(),
            tenpai_cache: FxHashMap::default(),
            cancel,
            truncated: false,
        }
    }

    #[inline]
    fn locked_ankans_slice(&self) -> &[u8] {
        &self.locked_ankans[..self.ankan_count.min(4) as usize]
    }

    #[inline]
    fn unknown_riichi_indicators(&self) -> u8 {
        let base_d = (self.dora_indicators.len() as u8).clamp(1, 5);
        let ura = if self.rules.uradora {
            (base_d + self.extra_unknown_kandora).min(5)
        } else {
            0
        };
        (self.extra_unknown_kandora + ura).min(6)
    }

    #[inline]
    fn unknown_dama_indicators(&self) -> u8 {
        self.extra_unknown_kandora.min(1)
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
    fn use_wait_weights(&self) -> bool {
        self.is_realistic() && self.options.realistic_wait_weights
    }

    #[inline]
    fn cutoff_hazard(&self, table_turn: usize) -> f64 {
        effective_cutoff_hazard(
            table_turn,
            self.rules,
            self.options.realistic_seat_adjustments,
        )
    }

    #[inline]
    fn effective_k_riichi(&self) -> f64 {
        effective_realistic_k_riichi(
            self.options.realistic_k_riichi,
            self.rules,
            self.options.realistic_seat_adjustments,
        )
    }

    #[inline]
    fn effective_k_dama(&self) -> f64 {
        let raw = if self.options.realistic_k_dama.is_finite() {
            self.options.realistic_k_dama.clamp(1.0, 4.0)
        } else {
            DEFAULT_REALISTIC_K_DAMA
        };
        if self.rules.sanma {
            (1.0 + (raw - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0)
        } else {
            raw
        }
    }

    #[inline]
    fn wall_for_hand_with_kita(&self, hand: &HandCounts, kita_dora: u8) -> ([u8; NUM_TILES], u32) {
        let mut wall = [0u8; NUM_TILES];
        let mut total = 0u32;
        let extra_kita = kita_dora.saturating_sub(self.base_kita_dora);
        let ankans = self.locked_ankans_slice();
        for k in 0..NUM_TILES {
            if ankans.iter().any(|&ak| (ak as usize) == k) {
                continue;
            }
            let mut r = self.base_pool[k].saturating_sub(hand.counts[k]);
            if k == TILE_NORTH && extra_kita > 0 {
                r = r.saturating_sub(extra_kita);
            }
            wall[k] = r;
            total += r as u32;
        }
        (wall, total)
    }

    #[inline]
    fn wall_for_hand(&self, hand: &HandCounts) -> ([u8; NUM_TILES], u32) {
        self.wall_for_hand_with_kita(hand, self.base_kita_dora)
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in
    /// returning **gross** expected winning score (before deducting the 1,000-pt Riichi stick).
    /// Recursively folds in 3P Kita (`4z`) extraction draws with Rinshan Kaihou (at most 4 deep).
    fn eval_tenpai_riichi_gross(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        self.eval_tenpai_riichi_gross_inner(hand, is_turn1_daburi, false, discarded_mask, kita_dora)
    }

    fn eval_tenpai_riichi_gross_inner(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        force_daburi_all_rem: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let is_furiten_now = self.tracks_furiten()
            && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
        let fur_tp = if is_furiten_now { 1.0f32 } else { 0.0f32 };
        // At rem_draws == 0, still tenpai (1.0) but 0 draws left to win
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
            furiten_tenpai_prob: fur_tp,
            riichi_stick_cost: 0.0,
        };

        let (wall, total_unseen) = self.wall_for_hand_with_kita(hand, kita_dora);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;
        let use_wait_weights = self.use_wait_weights();

        // Weighted average uradora-expected score over winning tiles for 4 situational combinations:
        // [0] normal, [1] ippatsu, [2] haitei/houtei, [3] ippatsu + haitei/houtei
        let mut avg_tsumo = [0.0f64; 4];
        let mut avg_tsumo_daburi = [0.0f64; 4];
        let mut avg_ron = [0.0f64; 4];
        let mut avg_ron_daburi = [0.0f64; 4];
        let mut u_ron_weighted = 0.0f64;

        let realistic_ron = self.is_realistic() && self.options.realistic_ron;
        let north_is_wait = uk.tiles.iter().any(|ut| ut.kind as usize == TILE_NORTH);
        let can_kita_in_tenpai =
            self.rules.kita_enabled() && !north_is_wait && wall[TILE_NORTH] > 0 && kita_dora < 4;
        let mut avg_rinshan = 0.0f64;
        let mut avg_rinshan_daburi = 0.0f64;

        let compute_daburi = (is_turn1_daburi || force_daburi_all_rem) && self.rules.double_riichi;
        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            let ron_w = if use_wait_weights {
                wait_ron_weight(c, self.rules)
            } else {
                1.0
            };
            u_ron_weighted += (rem_c as f64) * ron_w;

            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora_for_with_ankans(
                &win_counts,
                self.locked_ankans_slice(),
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            );
            let unknown_r = self.unknown_riichi_indicators();
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.allows_akadora(c)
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
                let w_ron_tile = (weight as f64) * ron_w;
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
                        is_rinshan: false,
                        is_tenhou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(ev) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &win_wall,
                        &ctx,
                        self.rules,
                        unknown_r,
                    ) {
                        avg_tsumo[mask] += p_tile * ev;
                    }
                    if realistic_ron {
                        let mut ctx_r = ctx;
                        ctx_r.is_tsumo = false;
                        if let Some(ev_r) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_r,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_ron[mask] += w_ron_tile * ev_r;
                        }
                    }
                    if compute_daburi {
                        let mut ctx_d = ctx;
                        ctx_d.is_double_riichi = true;
                        if let Some(ev_d) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_d,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_tsumo_daburi[mask] += p_tile * ev_d;
                        }
                        if realistic_ron {
                            let mut ctx_dr = ctx_d;
                            ctx_dr.is_tsumo = false;
                            if let Some(ev_dr) = expected_score_with_unknown_indicators(
                                &win_counts,
                                &win_wall,
                                &ctx_dr,
                                self.rules,
                                unknown_r,
                            ) {
                                avg_ron_daburi[mask] += w_ron_tile * ev_dr;
                            }
                        }
                    }
                }
                if can_kita_in_tenpai {
                    // Immediate Rinshan Kaihou Tsumo after extracting North (+1 kita_dora, no Ippatsu)
                    let mut rinshan_wall = win_wall;
                    rinshan_wall[TILE_NORTH] = rinshan_wall[TILE_NORTH].saturating_sub(1);
                    let dora_plus = count_dora_for_with_ankans(
                        &win_counts,
                        self.locked_ankans_slice(),
                        self.dora_indicators,
                        self.rules.sanma,
                        kita_dora + 1,
                    );
                    let ctx_rin = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: true,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei: false,
                        is_rinshan: true,
                        is_tenhou: false,
                        dora: dora_plus,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora: kita_dora + 1,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(ev_rin) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &rinshan_wall,
                        &ctx_rin,
                        self.rules,
                        unknown_r,
                    ) {
                        avg_rinshan += p_tile * ev_rin;
                    }
                    if compute_daburi {
                        let mut ctx_rin_d = ctx_rin;
                        ctx_rin_d.is_double_riichi = true;
                        if let Some(ev_rin_d) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &rinshan_wall,
                            &ctx_rin_d,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_rinshan_daburi += p_tile * ev_rin_d;
                        }
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        if u_ron_weighted > 1e-9 {
            let inv_ron = 1.0 / u_ron_weighted;
            for mask in 0..4usize {
                avg_ron[mask] *= inv_ron;
                avg_ron_daburi[mask] *= inv_ron;
            }
        }

        let kita_next = if can_kita_in_tenpai {
            Some(self.eval_tenpai_riichi_gross_inner(
                hand,
                false,
                force_daburi_all_rem,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };
        let kita_next_daburi = if can_kita_in_tenpai && is_turn1_daburi && self.rules.double_riichi
        {
            Some(self.eval_tenpai_riichi_gross_inner(
                hand,
                false,
                true,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };
        let rem_north_f = if can_kita_in_tenpai {
            wall[TILE_NORTH] as f64
        } else {
            0.0
        };

        let is_furiten = self.tracks_furiten()
            && (uk
                .tiles
                .iter()
                .any(|ut| (discarded_mask & (1u64 << ut.kind)) != 0)
                || is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count));

        let r_f = total_unseen as f64;
        if self.is_realistic() {
            let k_riichi = self.effective_k_riichi();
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
                let use_daburi = self.rules.double_riichi
                    && (force_daburi_all_rem || (is_turn1_daburi && rem + 1 == self.max_turns));
                let k_next_active = if use_daburi {
                    kita_next_daburi.as_ref().or(kita_next.as_ref())
                } else {
                    kita_next.as_ref()
                };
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
                let rinshan_score = if use_daburi {
                    avg_rinshan_daburi
                } else {
                    avg_rinshan
                };

                let mut win_prob = 0.0f64;
                let mut ev_score = 0.0f64;
                let mut surv = 1.0f64;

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
                    let p_t = (u_total / denom_f).min(1.0);
                    let p_r_unit = (u_ron_weighted / denom_f).min(0.999999);

                    let (p_hit, w_tsumo, w_ron) =
                        if ron_mult > 1e-9 && (p_t > 0.0 || p_r_unit > 0.0) {
                            let p_r = 1.0 - (1.0 - p_r_unit).powf(ron_mult);
                            let p_h = 1.0 - (1.0 - p_t) * (1.0 - p_r);
                            // Exact competing-risks hazard split between Tsumo and wait-weighted Ron
                            let wt = if p_t >= 0.999999 {
                                1.0
                            } else {
                                let h_t = -(1.0 - p_t).ln();
                                let h_r = -ron_mult * (1.0 - p_r_unit).ln();
                                let h_sum = h_t + h_r;
                                if h_sum > 1e-12 {
                                    h_t / h_sum
                                } else {
                                    1.0 / (1.0 + ron_mult)
                                }
                            };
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

                    // If we didn't win on this turn and draw North (4z), call Kita -> Rinshan draw + kita_next
                    if let Some(k_next) = k_next_active {
                        let p_not_hit = 1.0 - p_hit;
                        let p_kita_cond = if denom_f > u_total + 1.0 {
                            (rem_north_f / (denom_f - u_total)).min(1.0)
                        } else {
                            0.0
                        };
                        let p_kita_j = surv * p_not_hit * p_kita_cond;
                        if p_kita_j > 1e-12 {
                            let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                            let rem_after = rem - j;
                            let next_e = k_next[rem_after];
                            win_prob += p_kita_j
                                * (p_rinshan + (1.0 - p_rinshan) * (next_e.win_prob as f64));
                            ev_score += p_kita_j
                                * (p_rinshan * rinshan_score
                                    + (1.0 - p_rinshan) * (next_e.expected_score as f64));
                        }
                        surv *= p_not_hit * (1.0 - p_kita_cond);
                    } else {
                        surv *= 1.0 - p_hit;
                    }

                    if use_cutoff {
                        let table_turn = self.max_turns.saturating_sub(rem) + j;
                        surv *= 1.0 - self.cutoff_hazard(table_turn);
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
                    riichi_stick_cost: 0.0,
                };
            }

            return out;
        }

        // Classic Solo Tsumo-only mode (with optional saturation-aware furiten penalty)
        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let use_daburi = self.rules.double_riichi
                && (force_daburi_all_rem || (is_turn1_daburi && rem + 1 == self.max_turns));
            let k_next_active = if use_daburi {
                kita_next_daburi.as_ref().or(kita_next.as_ref())
            } else {
                kita_next.as_ref()
            };
            let scores = if use_daburi {
                &avg_tsumo_daburi
            } else {
                &avg_tsumo
            };
            let rinshan_score = if use_daburi {
                avg_rinshan_daburi
            } else {
                avg_rinshan
            };

            let mut win_prob = 0.0f64;
            let mut ev_score = 0.0f64;
            let mut surv = 1.0f64;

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
                let p_hit = (u_total / denom_f).min(1.0);
                let p_j = surv * p_hit;
                let mask = (if j == 1 { 1 } else { 0 }) | (if j == rem { 2 } else { 0 });
                win_prob += p_j;
                ev_score += p_j * scores[mask];

                if let Some(k_next) = k_next_active {
                    let p_not_hit = 1.0 - p_hit;
                    let p_kita_cond = if denom_f > u_total + 1.0 {
                        (rem_north_f / (denom_f - u_total)).min(1.0)
                    } else {
                        0.0
                    };
                    let p_kita_j = surv * p_not_hit * p_kita_cond;
                    if p_kita_j > 1e-12 {
                        let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                        let rem_after = rem - j;
                        let next_e = k_next[rem_after];
                        win_prob +=
                            p_kita_j * (p_rinshan + (1.0 - p_rinshan) * (next_e.win_prob as f64));
                        ev_score += p_kita_j
                            * (p_rinshan * rinshan_score
                                + (1.0 - p_rinshan) * (next_e.expected_score as f64));
                    }
                    surv *= p_not_hit * (1.0 - p_kita_cond);
                } else {
                    surv *= 1.0 - p_hit;
                }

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
                riichi_stick_cost: 0.0,
            };
        }

        out
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in.
    /// In Realistic mode, deducts the 1,000-pt Riichi deposit stick on non-wins (`-1000 * (1 - P(win))`).
    fn eval_tenpai_riichi(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out =
            self.eval_tenpai_riichi_gross(hand, is_turn1_daburi, discarded_mask, kita_dora);
        if self.is_realistic() {
            for slot in out.iter_mut().take(self.max_turns + 1).skip(1) {
                let stick = RIICHI_STICK_COST * (1.0 - (slot.win_prob as f64));
                let net = (slot.expected_score as f64) - stick;
                slot.expected_score = net as f32;
                slot.riichi_stick_cost = stick as f32;
            }
        }
        out
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under static Dama (no Riichi stick,
    /// no Ippatsu, no Uradora; uses `k_dama` for closed-Ron waits that carry a valid yaku, and
    /// Menzen Tsumo on all waits). Used in Realistic mode so future tenpai and late-turn / high-yaku
    /// hands can rationally stay Dama instead of forcing a negative-EV or lower-EV Riichi.
    fn eval_tenpai_dama_static(
        &self,
        hand: &HandCounts,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let is_furiten_now = self.tracks_furiten()
            && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
        let fur_tp = if is_furiten_now { 1.0f32 } else { 0.0f32 };
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
            furiten_tenpai_prob: fur_tp,
            riichi_stick_cost: 0.0,
        };

        let (wall, total_unseen) = self.wall_for_hand_with_kita(hand, kita_dora);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;
        let use_wait_weights = self.use_wait_weights();
        let realistic_ron = self.is_realistic() && self.options.realistic_ron;
        let unknown_d = self.unknown_dama_indicators();
        let north_is_wait = uk.tiles.iter().any(|ut| ut.kind as usize == TILE_NORTH);
        let can_kita_in_tenpai =
            self.rules.kita_enabled() && !north_is_wait && wall[TILE_NORTH] > 0 && kita_dora < 4;

        // [0] normal turn, [1] haitei/houtei final turn
        let mut avg_tsumo = [0.0f64; 2];
        let mut avg_ron = [0.0f64; 2];
        let mut u_ron_weighted = [0.0f64; 2];
        let mut avg_rinshan = 0.0f64;

        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            let ron_w = if use_wait_weights {
                wait_ron_weight(c, self.rules)
            } else {
                1.0
            };

            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora_for_with_ankans(
                &win_counts,
                self.locked_ankans_slice(),
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            );
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.allows_akadora(c)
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
                let w_ron_tile = (weight as f64) * ron_w;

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
                        is_tenhou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &win_wall,
                        &ctx_t,
                        self.rules,
                        unknown_d,
                    ) {
                        avg_tsumo[haitei_idx] += p_tile * pts;
                    }
                    if realistic_ron {
                        let ctx_r = WinContext {
                            is_tsumo: false,
                            ..ctx_t
                        };
                        if let Some(pts) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_r,
                            self.rules,
                            unknown_d,
                        ) {
                            u_ron_weighted[haitei_idx] += w_ron_tile;
                            avg_ron[haitei_idx] += w_ron_tile * pts;
                        }
                    }
                }

                if can_kita_in_tenpai {
                    let mut rinshan_wall = win_wall;
                    rinshan_wall[TILE_NORTH] = rinshan_wall[TILE_NORTH].saturating_sub(1);
                    let next_kita = kita_dora + 1;
                    let dora_k = count_dora_for_with_ankans(
                        &win_counts,
                        self.locked_ankans_slice(),
                        self.dora_indicators,
                        self.rules.sanma,
                        next_kita,
                    );
                    let ctx_rin = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei: false,
                        is_rinshan: true,
                        is_tenhou: false,
                        dora: dora_k,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora: next_kita,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &rinshan_wall,
                        &ctx_rin,
                        self.rules,
                        unknown_d,
                    ) {
                        avg_rinshan += p_tile * pts;
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        for haitei_idx in 0..2usize {
            if u_ron_weighted[haitei_idx] > 1e-9 {
                avg_ron[haitei_idx] /= u_ron_weighted[haitei_idx];
            }
        }

        let kita_next = if can_kita_in_tenpai {
            Some(self.eval_tenpai_dama_static(hand, discarded_mask, kita_dora + 1))
        } else {
            None
        };
        let rem_north_f = if can_kita_in_tenpai {
            wall[TILE_NORTH] as f64
        } else {
            0.0
        };

        let is_furiten = self.tracks_furiten()
            && (uk
                .tiles
                .iter()
                .any(|ut| (discarded_mask & (1u64 << ut.kind)) != 0)
                || is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count));

        let r_f = total_unseen as f64;
        let k_dama = self.effective_k_dama();
        let ron_mult = if !realistic_ron || is_furiten {
            0.0
        } else {
            (k_dama - 1.0).max(0.0)
        };
        let use_cutoff = self.use_cutoff();

        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let mut win_prob = 0.0f64;
            let mut ev_score = 0.0f64;
            let mut surv = 1.0f64;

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
                let p_t = (u_total / denom_f).min(1.0);
                let u_ron_turn = u_ron_weighted[haitei_idx];
                let p_r_unit = (u_ron_turn / denom_f).min(0.999999);

                let (p_hit, w_tsumo, w_ron) = if ron_mult > 1e-9 && (p_t > 0.0 || p_r_unit > 0.0) {
                    let p_r = 1.0 - (1.0 - p_r_unit).powf(ron_mult);
                    let p_h = 1.0 - (1.0 - p_t) * (1.0 - p_r);
                    let wt = if p_t >= 0.999999 || p_r_unit <= 1e-12 {
                        1.0
                    } else {
                        let h_t = -(1.0 - p_t).ln();
                        let h_r = -ron_mult * (1.0 - p_r_unit).ln();
                        let h_sum = h_t + h_r;
                        if h_sum > 1e-12 {
                            h_t / h_sum
                        } else {
                            1.0 / (1.0 + ron_mult)
                        }
                    };
                    (p_h, wt, 1.0 - wt)
                } else {
                    (p_t, 1.0, 0.0)
                };

                let p_j = surv * p_hit;
                win_prob += p_j;
                ev_score += p_j * (w_tsumo * avg_tsumo[haitei_idx] + w_ron * avg_ron[haitei_idx]);

                if let Some(ref k_next) = kita_next {
                    let p_not_hit = 1.0 - p_hit;
                    let p_kita_cond = if denom_f > u_total + 1.0 {
                        (rem_north_f / (denom_f - u_total)).min(1.0)
                    } else {
                        0.0
                    };
                    let p_kita_j = surv * p_not_hit * p_kita_cond;
                    if p_kita_j > 1e-12 {
                        let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                        let rem_after = rem - j;
                        let next_e = k_next[rem_after];
                        win_prob +=
                            p_kita_j * (p_rinshan + (1.0 - p_rinshan) * (next_e.win_prob as f64));
                        ev_score += p_kita_j
                            * (p_rinshan * avg_rinshan
                                + (1.0 - p_rinshan) * (next_e.expected_score as f64));
                    }
                    surv *= p_not_hit * (1.0 - p_kita_cond);
                } else {
                    surv *= 1.0 - p_hit;
                }

                if use_cutoff {
                    let table_turn = self.max_turns.saturating_sub(rem) + j;
                    surv *= 1.0 - self.cutoff_hazard(table_turn);
                }
                if surv <= 1e-12 {
                    break;
                }
            }

            if !realistic_ron && is_furiten {
                let scale = furiten_penalty_ratio(win_prob, k_dama);
                win_prob *= scale;
                ev_score *= scale;
            }

            *slot = TurnEval {
                tenpai_prob: 1.0,
                win_prob: win_prob as f32,
                expected_score: ev_score as f32,
                furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                riichi_stick_cost: 0.0,
            };
        }

        out
    }

    /// Evaluates a 13-tile Tenpai hand choosing the higher EV of Riichi vs. static Dama at every
    /// remaining-turn horizon `rem` in Realistic mode. In Classic Solo mode (no Riichi stick,
    /// Tsumo-only), Riichi strictly dominates static Dama so only Riichi is evaluated.
    fn eval_tenpai_best(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = self.eval_tenpai_riichi(hand, is_turn1_daburi, discarded_mask, kita_dora);
        if !self.is_realistic() {
            return out;
        }
        let dama = self.eval_tenpai_dama_static(hand, discarded_mask, kita_dora);
        for rem in 1..=self.max_turns {
            if dama[rem].expected_score > out[rem].expected_score {
                out[rem] = dama[rem];
            }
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
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        if cur_shanten <= 0 {
            let is_fur = self.tracks_furiten()
                && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
            let tkey = hand.to_u128_key((kita_dora & 0x07) | (u8::from(is_fur) << 4));
            if let Some(cached) = self.tenpai_cache.get(&tkey) {
                return *cached;
            }
            let val = self.eval_tenpai_best(&hand, false, discarded_mask, kita_dora);
            if self.tenpai_cache.len() < self.options.max_cache_states {
                self.tenpai_cache.insert(tkey, val);
            }
            return val;
        }

        let track_fur = self.tracks_furiten();
        let mask_key = if track_fur {
            discarded_mask & relevant_wait_mask(&hand.counts, cur_shanten)
        } else {
            0
        };
        let extra_tag = (tegawari_budget & 0x0F) | ((kita_dora & 0x07) << 4);
        let key = (hand.to_u128_key(extra_tag), mask_key);
        if let Some(cached) = self.cache.get(&key) {
            return *cached;
        }

        if self.is_cancelled() || self.cache.len() >= self.options.max_cache_states {
            self.truncated = true;
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let (wall, total_unseen) = self.wall_for_hand_with_kita(&hand, kita_dora);
        if total_unseen == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        if uk.total_count == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        // Pre-compute future Kita free-reroll branch if 3P Kita is enabled and North remains in wall
        let kita_rem = if self.rules.kita_enabled() && kita_dora < 4 {
            wall[TILE_NORTH]
        } else {
            0
        };
        let kita_vec = if kita_rem > 0 {
            Some(self.eval_hand_13(
                hand,
                cur_shanten,
                tegawari_budget,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };

        // Collect all (weight, best_child_vec_per_rem) for effective draws
        // Note: For each effective draw c (split by red 5), we examine all candidate discards d
        // that keep shanten == cur_shanten - 1.
        struct DrawBranches {
            kind: u8,
            weight: f32,
            candidates: Vec<(u8, [TurnEval; MAX_TURNS_CAP + 1])>,
        }

        let mut draw_list: Vec<DrawBranches> = Vec::with_capacity(uk.tiles.len() + 3);
        let mut eff_kind_mask = 0u64;
        let mut accounted_weight_sum = 0u32;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            eff_kind_mask |= 1u64 << c;
            accounted_weight_sum += rem_c as u32;

            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.allows_akadora(c)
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

                    if shanten_with_melds(&h13.counts, self.ankan_count) == target_sh {
                        let next_budget =
                            advance_tegawari_budget(self.options, target_sh, tegawari_budget);
                        let next_mask = if track_fur {
                            discarded_mask | (1u64 << d)
                        } else {
                            0
                        };
                        let v =
                            self.eval_hand_13(h13, target_sh, next_budget, next_mask, kita_dora);
                        cand_vecs.push((d as u8, v));
                    }
                }

                if !cand_vecs.is_empty() {
                    draw_list.push(DrawBranches {
                        kind: c as u8,
                        weight: w as f32,
                        candidates: cand_vecs,
                    });
                }
            }
        }

        // Same-shanten improvement (tegawari):
        // Controlled directly by `tegawari_budget` (assigned via `root_tegawari_budget` / `advance_tegawari_budget`).
        let mut tegawari_list: Vec<DrawBranches> = Vec::new();
        let run_tegawari_here = tegawari_budget > 0
            && !self.truncated
            && !self.is_cancelled()
            && (cur_shanten == 1 || cur_shanten == 2);
        if run_tegawari_here {
            let max_suit_cnt = |counts: &[u8; NUM_TILES]| -> u8 {
                let m: u8 = counts[0..9].iter().sum();
                let p: u8 = counts[9..18].iter().sum();
                let s: u8 = counts[18..27].iter().sum();
                m.max(p).max(s)
            };
            let prune_tegawari = cur_shanten == 2 || (cur_shanten == 1 && tegawari_budget >= 2);
            let base_uk_total = if prune_tegawari { uk.total_count } else { 0 };
            let base_dora_total = if prune_tegawari {
                count_dora_for_with_ankans(
                    &hand.counts,
                    self.locked_ankans_slice(),
                    self.dora_indicators,
                    self.rules.sanma,
                    kita_dora,
                ) + hand.akadora_count()
            } else {
                0
            };
            let base_max_suit = if prune_tegawari {
                max_suit_cnt(&hand.counts)
            } else {
                0
            };
            let mut conn_mask = connected_tiles_mask(&hand.counts, cur_shanten) & !eff_kind_mask;
            while conn_mask != 0 {
                if self.truncated || self.is_cancelled() {
                    break;
                }
                let c = conn_mask.trailing_zeros() as usize;
                conn_mask &= conn_mask - 1;
                let rem_c = wall[c];
                if rem_c == 0 || hand.counts[c] >= 4 {
                    continue;
                }

                let aka_bit = kind_akadora_bit(c);
                let can_draw_red = self.rules.akadora
                    && self.rules.allows_akadora(c)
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
                        if shanten_with_melds(&h13.counts, self.ankan_count) == cur_shanten {
                            if prune_tegawari {
                                let (w13, _) = self.wall_for_hand_with_kita(&h13, kita_dora);
                                let uk13 = ukeire_with_melds(&h13.counts, &w13, self.ankan_count);
                                let dora13 = count_dora_for_with_ankans(
                                    &h13.counts,
                                    self.locked_ankans_slice(),
                                    self.dora_indicators,
                                    self.rules.sanma,
                                    kita_dora,
                                ) + h13.akadora_count();
                                let suit13 = max_suit_cnt(&h13.counts);
                                let skip = if cur_shanten == 2 {
                                    // At 2-shanten, require strictly better ukeire, more dora, or flush progress
                                    uk13.total_count <= base_uk_total
                                        && dora13 <= base_dora_total
                                        && suit13 <= base_max_suit
                                } else {
                                    // On the outer step of 2-step 1-shanten tegawari, skip strictly
                                    // downgrading swaps that lose ukeire without gaining dora or flush tiles
                                    uk13.total_count < base_uk_total
                                        && dora13 <= base_dora_total
                                        && suit13 <= base_max_suit
                                };
                                if skip {
                                    continue;
                                }
                            }
                            let next_mask = if track_fur {
                                discarded_mask | (1u64 << d)
                            } else {
                                0
                            };
                            let v = self.eval_hand_13(
                                h13,
                                cur_shanten,
                                tegawari_budget - 1,
                                next_mask,
                                kita_dora,
                            );
                            cand_vecs.push((d as u8, v));
                        }
                    }

                    if !cand_vecs.is_empty() {
                        added_w += w as u32;
                        tegawari_list.push(DrawBranches {
                            kind: c as u8,
                            weight: w as f32,
                            candidates: cand_vecs,
                        });
                    }
                }
                accounted_weight_sum += added_w;
            }
        }

        // Track whether North (4z) was already handled inside `draw_list` or `tegawari_list`
        let north_in_lists = kita_rem > 0
            && (draw_list.iter().any(|b| b.kind as usize == TILE_NORTH)
                || tegawari_list.iter().any(|b| b.kind as usize == TILE_NORTH));
        let extra_kita_w = if kita_rem > 0 && !north_in_lists {
            kita_rem as u32
        } else {
            0
        };
        accounted_weight_sum += extra_kita_w;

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
            let mut sum_stick = non_eff_w * stay_eval.riichi_stick_cost;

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

                // If drawing North (4z) in 3P, compare keeping it vs. extracting Kita (free reroll at `rem`)
                if br.kind as usize == TILE_NORTH {
                    if let Some(ref kv) = kita_vec {
                        let ke = kv[rem];
                        if !initialized || ke.expected_score > best_eval.expected_score {
                            best_eval = ke;
                        }
                    }
                }

                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
                sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
                sum_stick += br.weight * best_eval.riichi_stick_cost;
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
                if br.kind as usize == TILE_NORTH {
                    if let Some(ref kv) = kita_vec {
                        let ke = kv[rem];
                        if ke.expected_score > best_eval.expected_score {
                            best_eval = ke;
                        }
                    }
                }
                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
                sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
                sum_stick += br.weight * best_eval.riichi_stick_cost;
            }

            // If North (4z) is non-effective for hand shape, calling Kita grants +1 dora + free reroll at `rem`
            if extra_kita_w > 0 {
                if let Some(ref kv) = kita_vec {
                    let ke = kv[rem];
                    let best_eval = if ke.expected_score >= stay_eval.expected_score {
                        ke
                    } else {
                        stay_eval
                    };
                    let kw = extra_kita_w as f32;
                    sum_tp += kw * best_eval.tenpai_prob;
                    sum_wp += kw * best_eval.win_prob;
                    sum_ev += kw * best_eval.expected_score;
                    sum_ftp += kw * best_eval.furiten_tenpai_prob;
                    sum_stick += kw * best_eval.riichi_stick_cost;
                }
            }

            let opp_surv = if use_cutoff {
                let table_turn = self.max_turns.saturating_sub(rem) + 1;
                (1.0 - self.cutoff_hazard(table_turn)) as f32
            } else {
                1.0f32
            };

            out[rem] = TurnEval {
                tenpai_prob: sum_tp * inv_r * opp_surv,
                win_prob: sum_wp * inv_r * opp_surv,
                expected_score: sum_ev * inv_r * opp_surv,
                furiten_tenpai_prob: sum_ftp * inv_r * opp_surv,
                riichi_stick_cost: sum_stick * inv_r * opp_surv,
            };
        }

        if !self.truncated {
            self.cache.insert(key, out);
        }
        out
    }
}

/// Evaluates all distinct candidate discards, optional 3P Kita, and optional Closed Kan (Ankan)
/// actions for a `(14 - 3 * ankans.len())`-tile hand at `turn` (`1..=max_turns`).
#[allow(clippy::too_many_arguments)]
pub fn analyze_discards_full(
    hand14: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    ankans: &[u8],
    rules: &Rules,
    options: &EvOptions,
    cancel: Option<&AtomicBool>,
) -> HandAnalysisResult {
    let max_turns = rules.effective_max_turns();
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    let cur_sh = shanten_with_melds(&hand14.counts, ankan_cnt);
    let rem_draws = (max_turns.saturating_sub(turn) as usize).min(MAX_TURNS_CAP);
    let river_mask = discarded_mask & ALL_TILES_MASK;
    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };

    let mut solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        visible_outside,
        visible_akadora,
        clamped_kita,
        locked_ankans,
        0,
        cancel,
    );

    // Collect distinct tile discard options (handling red 5 vs normal 5 separately)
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
    let mut best_ev = f64::NEG_INFINITY;
    let mut any_ev_computed = false;

    for disc in discard_tiles {
        let mut h13 = *hand14;
        let _ = h13.remove_tile(disc);
        let sh13 = shanten_with_melds(&h13.counts, ankan_cnt);
        let (wall, _) = solver.wall_for_hand(&h13);
        let uk = ukeire_with_melds(&h13.counts, &wall, ankan_cnt);
        let cand_discarded_mask = river_mask | (1u64 << disc.kind);
        let is_furiten =
            sh13 == 0 && is_tenpai_furiten_with_melds(&h13.counts, cand_discarded_mask, ankan_cnt);

        let allow_ev = sh13 <= options.max_ev_shanten
            && (options.evaluate_backtrack_at_root || sh13 <= cur_sh);

        let (ev_computed, ev_val, wp_val, tp_val, dp_fur_tp, stick_cost) = if allow_ev
            && !solver.is_cancelled()
        {
            let is_daburi_eligible = turn == 1 && clamped_kita == 0 && locked_ankans.is_empty();
            let vec = if sh13 == 0 {
                solver.eval_tenpai_best(&h13, is_daburi_eligible, cand_discarded_mask, clamped_kita)
            } else {
                let budget = root_tegawari_budget(options, sh13);
                solver.eval_hand_13(h13, sh13, budget, cand_discarded_mask, clamped_kita)
            };
            let te = vec[rem_draws];
            (
                true,
                te.expected_score as f64,
                te.win_prob as f64,
                te.tenpai_prob as f64,
                te.furiten_tenpai_prob as f64,
                te.riichi_stick_cost as f64,
            )
        } else {
            (false, 0.0, 0.0, if sh13 == 0 { 1.0 } else { 0.0 }, 0.0, 0.0)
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
            estimate_1shanten_furiten_prob_with_melds(
                &h13,
                &wall,
                &uk,
                cand_discarded_mask,
                ankan_cnt,
            )
        } else {
            0.0
        };

        if ev_computed {
            any_ev_computed = true;
            if ev_val > best_ev {
                best_ev = ev_val;
            }
        }

        // Recover exact gross average win score by adding back the exact tracked Riichi stick cost
        let gross_ev = ev_val + stick_cost;
        let avg_win_score = if wp_val > 1e-9 {
            (gross_ev / wp_val).max(0.0)
        } else {
            0.0
        };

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

    // Evaluate 3P Kita (北抜き) action if holding North (4z) and Kita is enabled
    let mut kita_candidate: Option<KitaAnalysis> = None;
    if rules.kita_enabled() && hand14.counts[TILE_NORTH] > 0 && clamped_kita < 4 {
        let mut h13_kita = *hand14;
        let _ = h13_kita.remove_tile(Tile::normal(TILE_NORTH as u8));
        let sh_kita = shanten_with_melds(&h13_kita.counts, ankan_cnt);
        let allow_kita_ev = sh_kita <= options.max_ev_shanten;

        let mut vis_after_kita = *visible_outside;
        vis_after_kita[TILE_NORTH] = vis_after_kita[TILE_NORTH].saturating_add(1).min(4);
        let next_kita = clamped_kita + 1;

        if allow_kita_ev && !solver.is_cancelled() {
            let mut k_solver = EvSolver::new(
                rules,
                options,
                dora_indicators,
                &vis_after_kita,
                visible_akadora,
                next_kita,
                locked_ankans,
                0,
                cancel,
            );
            // Calling Kita draws a replacement tile IMMEDIATELY on the current turn (does not burn a turn).
            let (k_wall, k_total_unseen) = k_solver.wall_for_hand(&h13_kita);
            let (k_ev, k_wp, k_tp, k_gross_ev) = if k_total_unseen == 0 {
                (0.0, 0.0, if sh_kita == 0 { 1.0 } else { 0.0 }, 0.0)
            } else if sh_kita == 0 {
                // Replacement draw can immediately Tsumo with Rinshan Kaihou (+1 han, no Ippatsu)
                // or continue from tenpai on the same turn (`rem_draws` draws remaining after discarding).
                let uk_k = ukeire_with_melds(&h13_kita.counts, &k_wall, ankan_cnt);
                let inv_r = 1.0 / (k_total_unseen as f64);
                let mut rin_wp = 0.0f64;
                let mut rin_ev = 0.0f64;
                let mut win_c = h13_kita.counts;
                for ut in &uk_k.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    win_c[c] += 1;
                    let dora_k = count_dora_for_with_ankans(
                        &win_c,
                        locked_ankans,
                        dora_indicators,
                        rules.sanma,
                        next_kita,
                    );
                    let aka_bit = kind_akadora_bit(c);
                    let can_red = rules.akadora
                        && rules.allows_akadora(c)
                        && aka_bit != 0
                        && (h13_kita.akadora & aka_bit) == 0
                        && (visible_akadora & aka_bit) == 0;
                    let splits: [(u8, u8); 2] = if can_red {
                        [
                            (1, h13_kita.akadora_count() + 1),
                            (rem_c - 1, h13_kita.akadora_count()),
                        ]
                    } else {
                        [(rem_c, h13_kita.akadora_count()), (0, 0)]
                    };
                    for &(w, aka_cnt) in &splits {
                        if w == 0 {
                            continue;
                        }
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: true,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei: false,
                            is_rinshan: true,
                            is_tenhou: false,
                            dora: dora_k,
                            akadora: aka_cnt,
                            uradora: 0,
                            kita_dora: next_kita,
                            ankans: packed_ankans,
                            ankan_count: ankan_cnt,
                        };
                        if let Some(pts) =
                            expected_score_with_unknown_indicators(&win_c, &k_wall, &ctx, rules, 0)
                        {
                            let p = (w as f64) * inv_r;
                            rin_wp += p;
                            rin_ev += p * pts;
                        }
                    }
                    win_c[c] -= 1;
                }
                // Non-winning replacement draw -> tsumogiri/discard and continue from tenpai with `rem_draws`
                let cont_vec = k_solver.eval_tenpai_best(&h13_kita, false, river_mask, next_kita);
                let cont_te = cont_vec[rem_draws];
                let p_miss = (1.0 - rin_wp).max(0.0);
                let cont_net = cont_te.expected_score as f64;
                let cont_gross = cont_net + (cont_te.riichi_stick_cost as f64);
                let cont_wp = cont_te.win_prob as f64;
                let tot_wp = rin_wp + p_miss * cont_wp;
                let tot_ev = rin_ev + p_miss * cont_net;
                let tot_gross = rin_ev + p_miss * cont_gross;
                (tot_ev, tot_wp, 1.0, tot_gross)
            } else {
                // Non-tenpai: immediate replacement draw + discard on the SAME turn = `rem_draws + 1` draws!
                let budget = root_tegawari_budget(options, sh_kita);
                let rem_idx = (rem_draws + 1).min(k_solver.max_turns);
                let vec = k_solver.eval_hand_13(h13_kita, sh_kita, budget, river_mask, next_kita);
                let te = vec[rem_idx];
                let ev_k = te.expected_score as f64;
                let wp_k = te.win_prob as f64;
                let tp_k = te.tenpai_prob as f64;
                let gross_k = ev_k + (te.riichi_stick_cost as f64);
                (ev_k, wp_k, tp_k, gross_k)
            };

            any_ev_computed = true;
            if k_ev > best_ev {
                best_ev = k_ev;
            }
            let k_avg_win = if k_wp > 1e-9 {
                (k_gross_ev / k_wp).max(0.0)
            } else {
                0.0
            };
            kita_candidate = Some(KitaAnalysis {
                shanten: sh_kita,
                ev_computed: true,
                expected_score: k_ev,
                win_prob: k_wp,
                tenpai_prob: k_tp,
                avg_win_score: k_avg_win,
                ev_loss: 0.0,
                grade: AssistGrade::Optimal,
            });
        } else {
            kita_candidate = Some(KitaAnalysis {
                shanten: sh_kita,
                ev_computed: false,
                expected_score: 0.0,
                win_prob: 0.0,
                tenpai_prob: if sh_kita == 0 { 1.0 } else { 0.0 },
                avg_win_score: 0.0,
                ev_loss: 0.0,
                grade: AssistGrade::Fair,
            });
        }
    }

    // Evaluate Closed Kan (Ankan / 暗槓) for every 4-of-a-kind held in hand when enabled
    let mut ankan_candidates: Vec<AnkanAnalysis> = Vec::new();
    if rules.ankan_enabled() && (ankan_cnt as usize) < 4 {
        for k in 0..NUM_TILES {
            if hand14.counts[k] != 4 || locked_ankans.contains(&(k as u8)) {
                continue;
            }
            let mut h_after = *hand14;
            h_after.counts[k] = 0; // Red-5 bit in `h_after.akadora` stays intact!
            let mut next_ankans = packed_ankans;
            next_ankans[ankan_cnt as usize] = k as u8;
            let next_ankan_cnt = ankan_cnt + 1;
            let next_ankans_slice = &next_ankans[..next_ankan_cnt as usize];

            let sh_kan = shanten_with_melds(&h_after.counts, next_ankan_cnt);
            let allow_kan_ev = sh_kan <= options.max_ev_shanten;

            let mut vis_after_kan = *visible_outside;
            vis_after_kan[k] = 4;

            if allow_kan_ev && !solver.is_cancelled() {
                let mut a_solver = EvSolver::new(
                    rules,
                    options,
                    dora_indicators,
                    &vis_after_kan,
                    visible_akadora,
                    clamped_kita,
                    next_ankans_slice,
                    1, // 1 unflipped Kandora indicator (flipped immediately on Ankan!)
                    cancel,
                );
                let (a_wall, a_total_unseen) = a_solver.wall_for_hand(&h_after);
                let (a_ev, a_wp, a_tp, a_gross_ev) = if a_total_unseen == 0 {
                    (0.0, 0.0, if sh_kan == 0 { 1.0 } else { 0.0 }, 0.0)
                } else if sh_kan == 0 {
                    // Tenpai after Ankan: immediate Rinshan draw can Tsumo with Rinshan Kaihou (+1 han)
                    // + 1 unflipped Kandora (immediately revealed before Rinshan draw in Tenhou/MJS!).
                    let uk_a = ukeire_with_melds(&h_after.counts, &a_wall, next_ankan_cnt);
                    let inv_r = 1.0 / (a_total_unseen as f64);
                    let mut rin_wp = 0.0f64;
                    let mut rin_ev = 0.0f64;
                    let mut win_c = h_after.counts;
                    let mut win_wall = a_wall;
                    for ut in &uk_a.tiles {
                        let c = ut.kind as usize;
                        let rem_c = ut.remaining;
                        win_c[c] += 1;
                        win_wall[c] -= 1;
                        let dora_a = count_dora_for_with_ankans(
                            &win_c,
                            next_ankans_slice,
                            dora_indicators,
                            rules.sanma,
                            clamped_kita,
                        );
                        let aka_bit = kind_akadora_bit(c);
                        let can_red = rules.akadora
                            && rules.allows_akadora(c)
                            && aka_bit != 0
                            && (h_after.akadora & aka_bit) == 0
                            && (visible_akadora & aka_bit) == 0;
                        let splits: [(u8, u8); 2] = if can_red {
                            [
                                (1, h_after.akadora_count() + 1),
                                (rem_c - 1, h_after.akadora_count()),
                            ]
                        } else {
                            [(rem_c, h_after.akadora_count()), (0, 0)]
                        };
                        for &(w, aka_cnt) in &splits {
                            if w == 0 {
                                continue;
                            }
                            let ctx = WinContext {
                                win_tile: c as u8,
                                is_tsumo: true,
                                is_riichi: false,
                                is_double_riichi: false,
                                is_ippatsu: false,
                                is_haitei: false,
                                is_rinshan: true,
                                is_tenhou: false,
                                dora: dora_a,
                                akadora: aka_cnt,
                                uradora: 0,
                                kita_dora: clamped_kita,
                                ankans: next_ankans,
                                ankan_count: next_ankan_cnt,
                            };
                            if let Some(ev_pts) = expected_score_with_unknown_indicators(
                                &win_c, &win_wall, &ctx, rules,
                                1, // 1 unflipped Kandora indicator
                            ) {
                                let p = (w as f64) * inv_r;
                                rin_wp += p;
                                rin_ev += p * ev_pts;
                            }
                        }
                        win_c[c] -= 1;
                        win_wall[c] += 1;
                    }
                    let cont_vec =
                        a_solver.eval_tenpai_best(&h_after, false, river_mask, clamped_kita);
                    let cont_te = cont_vec[rem_draws];
                    let p_miss = (1.0 - rin_wp).max(0.0);
                    let cont_net = cont_te.expected_score as f64;
                    let cont_gross = cont_net + (cont_te.riichi_stick_cost as f64);
                    let cont_wp = cont_te.win_prob as f64;
                    let tot_wp = rin_wp + p_miss * cont_wp;
                    let tot_ev = rin_ev + p_miss * cont_net;
                    let tot_gross = rin_ev + p_miss * cont_gross;
                    (tot_ev, tot_wp, 1.0, tot_gross)
                } else {
                    // Non-tenpai after Ankan: immediate Rinshan draw + discard on the same turn = `rem_draws + 1`!
                    let budget = root_tegawari_budget(options, sh_kan);
                    let rem_idx = (rem_draws + 1).min(a_solver.max_turns);
                    let vec =
                        a_solver.eval_hand_13(h_after, sh_kan, budget, river_mask, clamped_kita);
                    let te = vec[rem_idx];
                    let ev_a = te.expected_score as f64;
                    let wp_a = te.win_prob as f64;
                    let tp_a = te.tenpai_prob as f64;
                    let gross_a = ev_a + (te.riichi_stick_cost as f64);
                    (ev_a, wp_a, tp_a, gross_a)
                };

                any_ev_computed = true;
                if a_ev > best_ev {
                    best_ev = a_ev;
                }
                let a_avg_win = if a_wp > 1e-9 {
                    (a_gross_ev / a_wp).max(0.0)
                } else {
                    0.0
                };
                ankan_candidates.push(AnkanAnalysis {
                    tile: Tile::normal(k as u8),
                    shanten: sh_kan,
                    ev_computed: true,
                    expected_score: a_ev,
                    win_prob: a_wp,
                    tenpai_prob: a_tp,
                    avg_win_score: a_avg_win,
                    ev_loss: 0.0,
                    grade: AssistGrade::Optimal,
                });
            } else {
                ankan_candidates.push(AnkanAnalysis {
                    tile: Tile::normal(k as u8),
                    shanten: sh_kan,
                    ev_computed: false,
                    expected_score: 0.0,
                    win_prob: 0.0,
                    tenpai_prob: if sh_kan == 0 { 1.0 } else { 0.0 },
                    avg_win_score: 0.0,
                    ev_loss: 0.0,
                    grade: AssistGrade::Fair,
                });
            }
        }
    }

    if !any_ev_computed {
        best_ev = 0.0;
    }

    // Assign EV loss and HMR assist grades
    for cand in &mut candidates {
        if cand.ev_computed {
            cand.ev_loss = (best_ev - cand.expected_score).max(0.0);
            cand.grade = AssistGrade::from_ratio(cand.expected_score.max(0.0), best_ev.max(0.0));
        } else {
            cand.ev_loss = 0.0;
            cand.grade = AssistGrade::Fair;
        }
    }
    if let Some(ref mut kc) = kita_candidate {
        if kc.ev_computed {
            kc.ev_loss = (best_ev - kc.expected_score).max(0.0);
            kc.grade = AssistGrade::from_ratio(kc.expected_score.max(0.0), best_ev.max(0.0));
        }
    }
    for ac in &mut ankan_candidates {
        if ac.ev_computed {
            ac.ev_loss = (best_ev - ac.expected_score).max(0.0);
            ac.grade = AssistGrade::from_ratio(ac.expected_score.max(0.0), best_ev.max(0.0));
        }
    }
    ankan_candidates.sort_by(|a, b| {
        b.ev_computed
            .cmp(&a.ev_computed)
            .then_with(|| {
                b.expected_score
                    .partial_cmp(&a.expected_score)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.shanten.cmp(&b.shanten))
    });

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
        kita_candidate,
        ankan_candidates,
        states_visited: solver.cache.len(),
        truncated: solver.truncated,
    }
}

/// Evaluates all distinct candidate discards (and optional 3P Kita action) for a 14-tile hand
/// at `turn` (`1..=max_turns`) with `kita_dora` already extracted on the table (`0..=4`).
#[allow(clippy::too_many_arguments)]
pub fn analyze_discards_with_kita(
    hand14: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    rules: &Rules,
    options: &EvOptions,
    cancel: Option<&AtomicBool>,
) -> HandAnalysisResult {
    analyze_discards_full(
        hand14,
        dora_indicators,
        visible_outside,
        visible_akadora,
        discarded_mask,
        turn,
        kita_dora,
        &[],
        rules,
        options,
        cancel,
    )
}

/// Evaluates all distinct candidate discards for a 14-tile hand at `turn` (1..=max_turns) with `kita_dora = 0`.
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
    analyze_discards_with_kita(
        hand14,
        dora_indicators,
        visible_outside,
        visible_akadora,
        discarded_mask,
        turn,
        0,
        rules,
        options,
        cancel,
    )
}

/// Maximum number of tenpai-to-tenpai tegawari swaps modeled inside `eval_dama_dp`.
/// Tsumogiri (staying on the same tenpai hand) does not consume depth, so depth=2 models
/// waiting any number of turns, upgrading once (still able to wait or upgrade again), and
/// upgrading a second time into static Dama or Riichi — bounded to ~600 states even on Turn-1 tankis.
const MAX_DAMA_TEGAWARI_DEPTH: u8 = 2;

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
fn eval_dama_dp(
    solver: &EvSolver<'_>,
    hand: HandCounts,
    rem: usize,
    discarded_mask: u64,
    kita_dora: u8,
    allow_riichi: bool,
    tegawari_depth: u8,
    dama_cache: &mut FxHashMap<(u128, u64), (f64, f64, f64)>,
    riichi_cache: &mut FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    static_dama_cache: &mut FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
) -> (f64, f64, f64) {
    if rem == 0 {
        return (0.0, 0.0, 0.0);
    }
    let track_fur = solver.tracks_furiten();
    let mask_key = if track_fur { discarded_mask } else { 0 };
    let key = (
        hand.to_u128_key((rem as u8) | ((tegawari_depth & 0x03) << 5)),
        mask_key,
    );
    if let Some(&res) = dama_cache.get(&key) {
        return res;
    }
    if dama_cache.len() >= 60_000 {
        // Safety bound: evaluate using dedicated static Dama & Riichi caches (never poisoning riichi_cache)
        let s_key = (hand.to_u128_key(0), mask_key);
        let svec = static_dama_cache
            .entry(s_key)
            .or_insert_with(|| solver.eval_tenpai_dama_static(&hand, discarded_mask, kita_dora));
        let mut best_net = (svec[rem].expected_score as f64).max(0.0);
        let mut best_gross = best_net;
        let mut best_wp = svec[rem].win_prob as f64;
        if allow_riichi {
            let rvec = riichi_cache.entry(s_key).or_insert_with(|| {
                solver.eval_tenpai_riichi(&hand, false, discarded_mask, kita_dora)
            });
            let r_net = (rvec[rem].expected_score as f64).max(0.0);
            if r_net > best_net {
                best_net = r_net;
                best_gross = r_net + (rvec[rem].riichi_stick_cost as f64);
                best_wp = rvec[rem].win_prob as f64;
            }
        }
        return (best_net, best_gross, best_wp);
    }

    let (wall, total_unseen) = solver.wall_for_hand_with_kita(&hand, kita_dora);
    if total_unseen == 0 {
        return (0.0, 0.0, 0.0);
    }

    let is_haitei = rem == 1;
    let next_rem = rem - 1;
    let inv_r = 1.0 / (total_unseen as f64);
    let is_realistic = solver.is_realistic();
    let realistic_ron = is_realistic && solver.options.realistic_ron;
    let use_wait_weights = solver.use_wait_weights();
    let is_furiten =
        track_fur && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, solver.ankan_count);
    let opp_surv = if solver.use_cutoff() {
        let table_turn = solver.max_turns.saturating_sub(rem) + 1;
        1.0 - solver.cutoff_hazard(table_turn)
    } else {
        1.0
    };

    // In Realistic mode with Ron enabled, compute opponent Ron win chance on Dama this turn.
    // Only tiles that yield a valid yaku on closed Ron (`score_hand(..., is_tsumo: false)`) count!
    let mut ron_turn_prob = 0.0f64;
    let mut ron_turn_ev = 0.0f64;
    if realistic_ron && !is_furiten {
        let k_dama = solver.effective_k_dama();
        let ron_mult = (k_dama - 1.0).max(0.0);
        if ron_mult > 1e-9 {
            let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
            let mut u_ron = 0.0f64;
            let mut weighted_ron_pts = 0.0f64;
            let unknown_d = solver.unknown_dama_indicators();
            for ut in &uk.tiles {
                let c = ut.kind as usize;
                let rem_c = ut.remaining;
                let ron_w = if use_wait_weights {
                    wait_ron_weight(c, solver.rules)
                } else {
                    1.0
                };
                let aka_bit = kind_akadora_bit(c);
                let can_draw_red = solver.rules.akadora
                    && solver.rules.allows_akadora(c)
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
                    let dora = count_dora_for_with_ankans(
                        &h14.counts,
                        solver.locked_ankans_slice(),
                        solver.dora_indicators,
                        solver.rules.sanma,
                        kita_dora,
                    );
                    let ctx_r = WinContext {
                        win_tile: c as u8,
                        is_tsumo: false,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei,
                        is_rinshan: false,
                        is_tenhou: false,
                        dora,
                        akadora: h14.akadora_count(),
                        uradora: 0,
                        kita_dora,
                        ankans: solver.locked_ankans,
                        ankan_count: solver.ankan_count,
                    };
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &h14.counts,
                        &wall,
                        &ctx_r,
                        solver.rules,
                        unknown_d,
                    ) {
                        let w_eff = (w as f64) * ron_w;
                        u_ron += w_eff;
                        weighted_ron_pts += w_eff * pts;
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

    // In Solo furiten mode (or Realistic with Ron OFF + Furiten ON), scale direct Dama Tsumo
    // wins with the same saturation-aware ratio used for furiten Riichi.
    let dama_win_scale = if !realistic_ron && is_furiten {
        let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
        let p_stay = if uk.total_count == 0 {
            0.0
        } else {
            let p_step = ((uk.total_count as f64) * inv_r).min(1.0);
            1.0 - (1.0 - p_step).powi(rem as i32)
        };
        let k_val = if is_realistic {
            solver.effective_k_riichi()
        } else {
            solver.options.furiten_k
        };
        furiten_penalty_ratio(p_stay, k_val)
    } else {
        1.0
    };

    let mut draw_ev = 0.0f64;
    let mut draw_gross_ev = 0.0f64;
    let mut draw_wp = 0.0f64;

    // Baseline tsumogiri staying dama (preserves tegawari_depth)
    let (stay_ev, stay_gross_ev, stay_wp) = eval_dama_dp(
        solver,
        hand,
        next_rem,
        discarded_mask,
        kita_dora,
        allow_riichi,
        tegawari_depth,
        dama_cache,
        riichi_cache,
        static_dama_cache,
    );

    for c in 0..NUM_TILES {
        let rem_c = wall[c];
        if rem_c == 0 || hand.counts[c] >= 4 {
            continue;
        }
        let aka_bit = kind_akadora_bit(c);
        let can_draw_red = solver.rules.akadora
            && solver.rules.allows_akadora(c)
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

            let sh14 = shanten_with_melds(&h14.counts, solver.ankan_count);
            if sh14 == -1 {
                // Win by Dama Tsumo!
                let dora = count_dora_for_with_ankans(
                    &h14.counts,
                    solver.locked_ankans_slice(),
                    solver.dora_indicators,
                    solver.rules.sanma,
                    kita_dora,
                );
                let ctx = WinContext {
                    win_tile: c as u8,
                    is_tsumo: true,
                    is_riichi: false,
                    is_double_riichi: false,
                    is_ippatsu: false,
                    is_haitei,
                    is_rinshan: false,
                    is_tenhou: false,
                    dora,
                    akadora: h14.akadora_count(),
                    uradora: 0,
                    kita_dora,
                    ankans: solver.locked_ankans,
                    ankan_count: solver.ankan_count,
                };
                if let Some(pts) = expected_score_with_unknown_indicators(
                    &h14.counts,
                    &wall,
                    &ctx,
                    solver.rules,
                    solver.unknown_dama_indicators(),
                ) {
                    let ev_term = (w as f64) * inv_r * pts * dama_win_scale;
                    draw_ev += ev_term;
                    draw_gross_ev += ev_term;
                    draw_wp += (w as f64) * inv_r * dama_win_scale;
                }
                continue;
            }

            // Non-winning draw: consider tsumogiri (stay dama or declare riichi) AND tegawari discards keeping tenpai
            let mut best_ev = stay_ev;
            let mut best_gross = stay_gross_ev;
            let mut best_wp = stay_wp;

            // Also check declaring riichi on the same hand (tsumogiri -> riichi)
            if allow_riichi {
                let self_r_key = (hand.to_u128_key(0), mask_key);
                let r_self = riichi_cache.entry(self_r_key).or_insert_with(|| {
                    solver.eval_tenpai_riichi(&hand, false, discarded_mask, kita_dora)
                });
                let self_r_ev = r_self[next_rem].expected_score as f64;
                if self_r_ev > best_ev {
                    best_ev = self_r_ev;
                    best_gross = self_r_ev + (r_self[next_rem].riichi_stick_cost as f64);
                    best_wp = r_self[next_rem].win_prob as f64;
                }
            }

            // Check tegawari discards (discard d != c keeping tenpai)
            if next_rem > 0 && tegawari_depth > 0 {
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
                    if shanten_with_melds(&h13.counts, solver.ankan_count) == 0 {
                        let next_mask = if track_fur {
                            discarded_mask | (1u64 << d)
                        } else {
                            0
                        };
                        let next_mask_key = if track_fur { next_mask } else { 0 };
                        // Option 1: Riichi after tegawari
                        if allow_riichi {
                            let rk = (h13.to_u128_key(0), next_mask_key);
                            let rv = riichi_cache.entry(rk).or_insert_with(|| {
                                solver.eval_tenpai_riichi(&h13, false, next_mask, kita_dora)
                            });
                            let r_ev = rv[next_rem].expected_score as f64;
                            let r_gross = r_ev + (rv[next_rem].riichi_stick_cost as f64);
                            let r_wp = rv[next_rem].win_prob as f64;
                            if r_ev > best_ev {
                                best_ev = r_ev;
                                best_gross = r_gross;
                                best_wp = r_wp;
                            }
                        }
                        // Option 2: Stay Dama after tegawari (recurse while depth > 1; at leaf depth == 1,
                        // evaluate O(1) static Dama on the upgraded wait)
                        if tegawari_depth > 1 {
                            let (d_ev, d_gross, d_wp) = eval_dama_dp(
                                solver,
                                h13,
                                next_rem,
                                next_mask,
                                kita_dora,
                                allow_riichi,
                                tegawari_depth - 1,
                                dama_cache,
                                riichi_cache,
                                static_dama_cache,
                            );
                            if d_ev > best_ev {
                                best_ev = d_ev;
                                best_gross = d_gross;
                                best_wp = d_wp;
                            }
                        } else {
                            let sk = (h13.to_u128_key(0), next_mask_key);
                            let sv = static_dama_cache.entry(sk).or_insert_with(|| {
                                solver.eval_tenpai_dama_static(&h13, next_mask, kita_dora)
                            });
                            let s_ev = sv[next_rem].expected_score as f64;
                            if s_ev > best_ev {
                                best_ev = s_ev;
                                best_gross = s_ev;
                                best_wp = sv[next_rem].win_prob as f64;
                            }
                        }
                    }
                }
            }

            draw_ev += (w as f64) * inv_r * best_ev * opp_surv;
            draw_gross_ev += (w as f64) * inv_r * best_gross * opp_surv;
            draw_wp += (w as f64) * inv_r * best_wp * opp_surv;
        }
    }

    let total_ev = ron_turn_ev + (1.0 - ron_turn_prob) * draw_ev;
    let total_gross_ev = ron_turn_ev + (1.0 - ron_turn_prob) * draw_gross_ev;
    let total_wp = ron_turn_prob + (1.0 - ron_turn_prob) * draw_wp;

    dama_cache.insert(key, (total_ev, total_gross_ev, total_wp));
    (total_ev, total_gross_ev, total_wp)
}

/// Evaluates **Riichi Judgment (リーチ？)** on a `(13 - 3 * ankans.len())`-tile Tenpai hand
/// at `turn` with `kita_dora` extracted and `ankans` locked.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_riichi_decision_full(
    hand13: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    ankans: &[u8],
    rules: &Rules,
    options: &EvOptions,
) -> RiichiDecisionResult {
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    if shanten_with_melds(&hand13.counts, ankan_cnt) != 0 {
        return RiichiDecisionResult {
            is_tenpai: false,
            is_furiten: false,
            riichi_ev: 0.0,
            riichi_win_prob: 0.0,
            riichi_avg_win_score: 0.0,
            riichi_stick_cost: 0.0,
            dama_ev: 0.0,
            dama_win_prob: 0.0,
            dama_avg_win_score: 0.0,
            dama_stick_cost: 0.0,
            pure_dama_ev: 0.0,
            pure_dama_win_prob: 0.0,
            pure_dama_avg_win_score: 0.0,
            recommend_riichi: false,
            ev_diff: 0.0,
        };
    }

    let river_mask = discarded_mask & ALL_TILES_MASK;
    let hand_is_furiten = is_tenpai_furiten_with_melds(&hand13.counts, river_mask, ankan_cnt);
    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };

    let solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        visible_outside,
        visible_akadora,
        clamped_kita,
        locked_ankans,
        0,
        None,
    );
    let max_turns = solver.max_turns;
    let rem_draws = (max_turns.saturating_sub(turn as usize)).min(MAX_TURNS_CAP);

    let is_daburi_eligible = turn == 1 && clamped_kita == 0 && locked_ankans.is_empty();
    let riichi_gross_vec =
        solver.eval_tenpai_riichi_gross(hand13, is_daburi_eligible, river_mask, clamped_kita);
    let riichi_vec =
        solver.eval_tenpai_riichi(hand13, is_daburi_eligible, river_mask, clamped_kita);
    let r_eval = riichi_vec[rem_draws];
    let r_gross_eval = riichi_gross_vec[rem_draws];

    // Turn-layered DP for Dama (may win Dama Tsumo/Ron, or improve tenpai / escape furiten & choose Riichi vs Dama)
    let mut dama_cache: FxHashMap<(u128, u64), (f64, f64, f64)> = FxHashMap::default();
    let mut riichi_cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]> =
        FxHashMap::default();
    let mut static_dama_cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]> =
        FxHashMap::default();

    let (dama_ev, dama_gross_ev, dama_wp) = eval_dama_dp(
        &solver,
        *hand13,
        rem_draws,
        river_mask,
        clamped_kita,
        true,
        MAX_DAMA_TEGAWARI_DEPTH,
        &mut dama_cache,
        &mut riichi_cache,
        &mut static_dama_cache,
    );

    // Pure Dama (never declare Riichi, still accepts free wait/yaku tegawari upgrades)
    let mut pure_dama_cache: FxHashMap<(u128, u64), (f64, f64, f64)> = FxHashMap::default();
    let (pure_dama_ev, _pure_dama_gross_ev, pure_dama_wp) = eval_dama_dp(
        &solver,
        *hand13,
        rem_draws,
        river_mask,
        clamped_kita,
        false,
        MAX_DAMA_TEGAWARI_DEPTH,
        &mut pure_dama_cache,
        &mut riichi_cache,
        &mut static_dama_cache,
    );

    let riichi_ev = r_eval.expected_score as f64;
    let riichi_wp = r_eval.win_prob as f64;
    let riichi_gross_ev = r_gross_eval.expected_score as f64;
    let riichi_stick_cost = (riichi_gross_ev - riichi_ev).max(0.0);
    let dama_stick_cost = (dama_gross_ev - dama_ev).max(0.0);

    RiichiDecisionResult {
        is_tenpai: true,
        is_furiten: hand_is_furiten,
        riichi_ev,
        riichi_win_prob: riichi_wp,
        riichi_avg_win_score: if riichi_wp > 1e-9 {
            riichi_gross_ev / riichi_wp
        } else {
            0.0
        },
        riichi_stick_cost,
        dama_ev,
        dama_win_prob: dama_wp,
        dama_avg_win_score: if dama_wp > 1e-9 {
            dama_gross_ev / dama_wp
        } else {
            0.0
        },
        dama_stick_cost,
        pure_dama_ev,
        pure_dama_win_prob: pure_dama_wp,
        pure_dama_avg_win_score: if pure_dama_wp > 1e-9 {
            pure_dama_ev / pure_dama_wp
        } else {
            0.0
        },
        recommend_riichi: riichi_ev >= dama_ev,
        ev_diff: riichi_ev - dama_ev,
    }
}

/// Evaluates **Riichi Judgment (リーチ？)** on a 13-tile Tenpai hand at `turn` with `kita_dora` extracted.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_riichi_decision_with_kita(
    hand13: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    rules: &Rules,
    options: &EvOptions,
) -> RiichiDecisionResult {
    evaluate_riichi_decision_full(
        hand13,
        dora_indicators,
        visible_outside,
        visible_akadora,
        discarded_mask,
        turn,
        kita_dora,
        &[],
        rules,
        options,
    )
}

/// Evaluates **Riichi Judgment (リーチ？)** on a 13-tile Tenpai hand at `turn` with `kita_dora = 0`.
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
    evaluate_riichi_decision_full(
        hand13,
        dora_indicators,
        visible_outside,
        visible_akadora,
        discarded_mask,
        turn,
        0,
        &[],
        rules,
        options,
    )
}

/// Evaluates **Riichi Okuri-kan** (Ankan after drawing the 4th tile while already Riichi-locked):
/// compares Ankan EV (immediate Rinshan Kaihou without Ippatsu + post-Rinshan Riichi tenpai with
/// `D + 2` unknown indicators) against Tsumogiri EV (continuing current Riichi tenpai with `D`
/// unknown Uradora). Neither option deducts a second 1,000-pt Riichi stick.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_riichi_ankan_decision(
    closed13: &HandCounts,
    drawn_tile: u8,
    drawn_is_red: bool,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    ankans: &[u8],
    rules: &Rules,
    options: &EvOptions,
) -> RiichiAnkanDecisionResult {
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    if !rules.ankan_enabled() || !is_valid_riichi_ankan(&closed13.counts, locked_ankans, drawn_tile)
    {
        return RiichiAnkanDecisionResult {
            can_ankan: false,
            ankan_ev: 0.0,
            ankan_win_prob: 0.0,
            tsumogiri_ev: 0.0,
            tsumogiri_win_prob: 0.0,
            recommend_ankan: false,
            ev_diff: 0.0,
        };
    }

    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };
    let river_mask = discarded_mask & ALL_TILES_MASK;
    let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
    let rem_draws = max_turns.saturating_sub(turn as usize).min(MAX_TURNS_CAP);

    // 1. Tsumogiri: discard `drawn_tile` and continue current Riichi tenpai (already paid Riichi stick)
    let mut vis_tsumogiri = *visible_outside;
    vis_tsumogiri[drawn_tile as usize] =
        vis_tsumogiri[drawn_tile as usize].saturating_add(1).min(4);
    let vis_aka_tsumogiri = if drawn_is_red {
        visible_akadora | kind_akadora_bit(drawn_tile as usize)
    } else {
        visible_akadora
    };
    let t_solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        &vis_tsumogiri,
        vis_aka_tsumogiri,
        clamped_kita,
        locked_ankans,
        0,
        None,
    );
    let t_mask = river_mask | (1u64 << drawn_tile);
    let t_vec = t_solver.eval_tenpai_riichi_gross(closed13, false, t_mask, clamped_kita);
    let tsumogiri_ev = t_vec[rem_draws].expected_score as f64;
    let tsumogiri_win_prob = t_vec[rem_draws].win_prob as f64;

    // 2. Ankan: lock all 4 copies of `drawn_tile`, immediately flip 1 Kandora, draw Rinshan
    let mut h_after = *closed13;
    h_after.counts[drawn_tile as usize] = 0;
    if drawn_is_red {
        h_after.akadora |= kind_akadora_bit(drawn_tile as usize);
    }
    let mut next_ankans = packed_ankans;
    next_ankans[ankan_cnt as usize] = drawn_tile;
    let next_ankan_cnt = ankan_cnt + 1;
    let next_ankans_slice = &next_ankans[..next_ankan_cnt as usize];
    let mut vis_kan = *visible_outside;
    vis_kan[drawn_tile as usize] = 4;

    let a_solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        &vis_kan,
        visible_akadora,
        clamped_kita,
        next_ankans_slice,
        1,
        None,
    );
    let (a_wall, a_total_unseen) = a_solver.wall_for_hand(&h_after);
    let unknown_r = a_solver.unknown_riichi_indicators();

    let (ankan_ev, ankan_win_prob) = if a_total_unseen == 0 {
        (0.0, 0.0)
    } else {
        let uk_a = ukeire_with_melds(&h_after.counts, &a_wall, next_ankan_cnt);
        let inv_r = 1.0 / (a_total_unseen as f64);
        let mut rin_wp = 0.0f64;
        let mut rin_ev = 0.0f64;
        let mut win_c = h_after.counts;
        let mut win_wall = a_wall;
        for ut in &uk_a.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            win_c[c] += 1;
            win_wall[c] -= 1;
            let dora_a = count_dora_for_with_ankans(
                &win_c,
                next_ankans_slice,
                dora_indicators,
                rules.sanma,
                clamped_kita,
            );
            let aka_bit = kind_akadora_bit(c);
            let can_red = rules.akadora
                && rules.allows_akadora(c)
                && aka_bit != 0
                && (h_after.akadora & aka_bit) == 0
                && (visible_akadora & aka_bit) == 0;
            let splits: [(u8, u8); 2] = if can_red {
                [
                    (1, h_after.akadora_count() + 1),
                    (rem_c - 1, h_after.akadora_count()),
                ]
            } else {
                [(rem_c, h_after.akadora_count()), (0, 0)]
            };
            for &(w, aka_cnt) in &splits {
                if w == 0 {
                    continue;
                }
                let ctx = WinContext {
                    win_tile: c as u8,
                    is_tsumo: true,
                    is_riichi: true,
                    is_double_riichi: false,
                    is_ippatsu: false, // Own Kan breaks own Ippatsu
                    is_haitei: false,
                    is_rinshan: true,
                    is_tenhou: false,
                    dora: dora_a,
                    akadora: aka_cnt,
                    uradora: 0,
                    kita_dora: clamped_kita,
                    ankans: next_ankans,
                    ankan_count: next_ankan_cnt,
                };
                if let Some(ev_pts) = expected_score_with_unknown_indicators(
                    &win_c, &win_wall, &ctx, rules, unknown_r,
                ) {
                    let p = (w as f64) * inv_r;
                    rin_wp += p;
                    rin_ev += p * ev_pts;
                }
            }
            win_c[c] -= 1;
            win_wall[c] += 1;
        }
        let cont_vec = a_solver.eval_tenpai_riichi_gross(&h_after, false, river_mask, clamped_kita);
        let p_miss = (1.0 - rin_wp).max(0.0);
        let tot_wp = rin_wp + p_miss * (cont_vec[rem_draws].win_prob as f64);
        let tot_ev = rin_ev + p_miss * (cont_vec[rem_draws].expected_score as f64);
        (tot_ev, tot_wp)
    };

    RiichiAnkanDecisionResult {
        can_ankan: true,
        ankan_ev,
        ankan_win_prob,
        tsumogiri_ev,
        tsumogiri_win_prob,
        recommend_ankan: ankan_ev >= tsumogiri_ev,
        ev_diff: ankan_ev - tsumogiri_ev,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExplainActionKind {
    Discard,
    Kita,
    Ankan,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuBreakdownItem {
    pub yaku: Yaku,
    /// Conditional probability `P(yaku | win)` in `0.0..=1.0`, ordered descending.
    pub prob: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitBreakdownItem {
    /// Sorted tile kinds (0..34) comprising this tenpai wait shape (e.g., `[2, 5]` for `3m-6m`).
    pub waits: Vec<u8>,
    /// Conditional probability `P(wait shape | tenpai)` in `0.0..=1.0`, ordered descending.
    pub prob: f64,
    /// Average remaining unseen wait tiles (outs) when this wait shape is reached.
    pub avg_remaining: f64,
    /// Conditional probability `P(furiten | this wait shape)` in `0.0..=1.0`.
    pub furiten_prob: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardYakuBreakdown {
    pub win_prob: f64,
    pub avg_win_score: f64,
    pub avg_han: f64,
    pub avg_dora: f64,
    pub avg_akadora: f64,
    pub avg_uradora: f64,
    pub avg_kita_dora: f64,
    /// Likely winning yaku ordered by descending conditional probability `P(yaku | win)`.
    pub yaku: Vec<YakuBreakdownItem>,
    /// Exact DP probability of reaching tenpai under the optimal policy.
    pub tenpai_prob: f64,
    /// Expected number of remaining unseen wait tiles (outs) conditional on reaching tenpai.
    pub avg_wait_outs: f64,
    /// Top likely tenpai wait shapes ordered by descending conditional probability `P(wait | tenpai)`.
    pub waits: Vec<WaitBreakdownItem>,
}

struct YakuAccum {
    win_prob: f64,
    score_sum: f64,
    han_sum: f64,
    dora_sum: f64,
    aka_sum: f64,
    ura_sum: f64,
    kita_sum: f64,
    yaku_mass: [f64; NUM_YAKU],
    tenpai_prob: f64,
    wait_outs_sum: f64,
    /// Map from canonical wait bitmask (`u64`) to `(tenpai_mass, outs_weighted_sum, furiten_mass)`.
    wait_mass: FxHashMap<u64, (f64, f64, f64)>,
}

impl Default for YakuAccum {
    fn default() -> Self {
        Self {
            win_prob: 0.0,
            score_sum: 0.0,
            han_sum: 0.0,
            dora_sum: 0.0,
            aka_sum: 0.0,
            ura_sum: 0.0,
            kita_sum: 0.0,
            yaku_mass: [0.0; NUM_YAKU],
            tenpai_prob: 0.0,
            wait_outs_sum: 0.0,
            wait_mass: FxHashMap::default(),
        }
    }
}

impl YakuAccum {
    fn expected_extra_dora(
        counts: &[u8; NUM_TILES],
        ankans: &[u8],
        win_wall: &[u8; NUM_TILES],
        sanma: bool,
        kita_dora: u8,
        num_indicators: u8,
    ) -> f64 {
        if num_indicators == 0 {
            return 0.0;
        }
        let wall_total: u32 = win_wall.iter().map(|&c| c as u32).sum();
        if wall_total == 0 {
            return 0.0;
        }
        let mut weighted = 0.0f64;
        for (ind, &rem_ind) in win_wall.iter().enumerate() {
            if rem_ind == 0 {
                continue;
            }
            let d = count_dora_for_with_ankans(counts, ankans, &[ind as u8], sanma, kita_dora);
            if d > 0 {
                weighted += (rem_ind as f64) * (d as f64);
            }
        }
        (weighted / (wall_total as f64)) * (num_indicators as f64)
    }

    #[allow(clippy::too_many_arguments)]
    fn record_win(
        &mut self,
        weight: f64,
        win_counts: &[u8; NUM_TILES],
        win_wall: &[u8; NUM_TILES],
        ctx: &WinContext,
        rules: &Rules,
        unknown_indicators: u8,
        extra_ura_indicators: u8,
    ) {
        if weight <= 1e-12 {
            return;
        }
        let Some(sc) = score_hand(win_counts, ctx, rules) else {
            return;
        };
        let pts = expected_score_with_unknown_indicators(
            win_counts,
            win_wall,
            ctx,
            rules,
            unknown_indicators,
        )
        .unwrap_or(sc.points as f64);
        let exp_ura = if extra_ura_indicators > 0 {
            Self::expected_extra_dora(
                win_counts,
                &ctx.ankans[..ctx.ankan_count as usize],
                win_wall,
                rules.sanma,
                ctx.kita_dora,
                extra_ura_indicators,
            )
        } else {
            0.0
        };
        let extra_kandora_count = unknown_indicators.saturating_sub(extra_ura_indicators);
        let exp_kandora = if extra_kandora_count > 0 {
            Self::expected_extra_dora(
                win_counts,
                &ctx.ankans[..ctx.ankan_count as usize],
                win_wall,
                rules.sanma,
                ctx.kita_dora,
                extra_kandora_count,
            )
        } else {
            0.0
        };

        self.win_prob += weight;
        self.score_sum += weight * pts;
        self.han_sum += weight * ((sc.han as f64) + exp_ura + exp_kandora);
        self.dora_sum += weight * ((ctx.dora as f64) + exp_kandora);
        self.aka_sum += weight * (ctx.akadora as f64);
        self.ura_sum += weight * exp_ura;
        self.kita_sum += weight * (ctx.kita_dora as f64);
        for entry in &sc.yaku {
            self.yaku_mass[entry.yaku as usize] += weight;
        }
    }

    fn record_tenpai(&mut self, weight: f64, wait_mask: u64, outs: u8, is_furiten: bool) {
        if weight <= 1e-12 {
            return;
        }
        self.tenpai_prob += weight;
        let outs_f = outs as f64;
        self.wait_outs_sum += weight * outs_f;
        let fur_w = if is_furiten { weight } else { 0.0 };
        self.wait_mass
            .entry(wait_mask)
            .and_modify(|e| {
                e.0 += weight;
                e.1 += weight * outs_f;
                e.2 += fur_w;
            })
            .or_insert((weight, weight * outs_f, fur_w));
    }

    fn into_result(self) -> DiscardYakuBreakdown {
        let (avg_wait_outs, waits) = if self.tenpai_prob <= 1e-12 {
            (0.0, Vec::new())
        } else {
            let inv_t = 1.0 / self.tenpai_prob;
            let mut wait_entries: Vec<(u64, f64, f64, f64)> = self
                .wait_mass
                .into_iter()
                .filter_map(|(mask, (mass, outs_sum, fur_mass))| {
                    let p = (mass * inv_t).clamp(0.0, 1.0);
                    if mask != 0 && p >= 0.005 {
                        let avg_rem = if mass > 1e-12 { outs_sum / mass } else { 0.0 };
                        let fur_p = if mass > 1e-12 {
                            (fur_mass / mass).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        Some((mask, p, avg_rem, fur_p))
                    } else {
                        None
                    }
                })
                .collect();
            wait_entries.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal))
                    .then_with(|| a.0.cmp(&b.0))
            });
            wait_entries.truncate(12);
            let waits: Vec<WaitBreakdownItem> = wait_entries
                .into_iter()
                .map(|(mut mask, prob, avg_remaining, furiten_prob)| {
                    let mut tiles = Vec::new();
                    while mask != 0 {
                        let k = mask.trailing_zeros() as u8;
                        tiles.push(k);
                        mask &= mask - 1;
                    }
                    WaitBreakdownItem {
                        waits: tiles,
                        prob,
                        avg_remaining,
                        furiten_prob,
                    }
                })
                .collect();
            (self.wait_outs_sum * inv_t, waits)
        };

        if self.win_prob <= 1e-12 {
            return DiscardYakuBreakdown {
                win_prob: 0.0,
                avg_win_score: 0.0,
                avg_han: 0.0,
                avg_dora: 0.0,
                avg_akadora: 0.0,
                avg_uradora: 0.0,
                avg_kita_dora: 0.0,
                yaku: Vec::new(),
                tenpai_prob: self.tenpai_prob,
                avg_wait_outs,
                waits,
            };
        }
        let inv = 1.0 / self.win_prob;
        let mut yaku: Vec<YakuBreakdownItem> = ALL_YAKU
            .iter()
            .filter_map(|&y| {
                let p = (self.yaku_mass[y as usize] * inv).clamp(0.0, 1.0);
                if p >= 0.005 {
                    Some(YakuBreakdownItem { yaku: y, prob: p })
                } else {
                    None
                }
            })
            .collect();
        yaku.sort_by(|a, b| {
            b.prob
                .partial_cmp(&a.prob)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| (a.yaku as usize).cmp(&(b.yaku as usize)))
        });
        DiscardYakuBreakdown {
            win_prob: self.win_prob,
            avg_win_score: self.score_sum * inv,
            avg_han: self.han_sum * inv,
            avg_dora: self.dora_sum * inv,
            avg_akadora: self.aka_sum * inv,
            avg_uradora: self.ura_sum * inv,
            avg_kita_dora: self.kita_sum * inv,
            yaku,
            tenpai_prob: self.tenpai_prob,
            avg_wait_outs,
            waits,
        }
    }
}

/// Records the tenpai wait shape (live wait tile bitmask, unseen outs, and furiten flag) for a
/// 13-tile tenpai hand reached with probability `branch_weight`.
fn record_tenpai_hand(
    solver: &EvSolver<'_>,
    hand: &HandCounts,
    discarded_mask: u64,
    kita_dora: u8,
    branch_weight: f64,
    acc: &mut YakuAccum,
) {
    if branch_weight <= 1e-12 {
        return;
    }
    let (wall, _) = solver.wall_for_hand_with_kita(hand, kita_dora);
    let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
    let mut wait_mask = 0u64;
    for ut in &uk.tiles {
        wait_mask |= 1u64 << ut.kind;
    }
    if wait_mask == 0 {
        let mut full_wall = [4u8; NUM_TILES];
        for (i, w) in full_wall.iter_mut().enumerate() {
            *w = 4u8.saturating_sub(hand.counts[i]);
        }
        let shape_uk = ukeire_with_melds(&hand.counts, &full_wall, solver.ankan_count);
        for ut in &shape_uk.tiles {
            wait_mask |= 1u64 << ut.kind;
        }
    }
    let is_furiten = solver.tracks_furiten()
        && ((wait_mask & discarded_mask) != 0
            || is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, solver.ankan_count));
    acc.record_tenpai(branch_weight, wait_mask, uk.total_count, is_furiten);
}

/// Accumulates exact winning yaku probabilities for a 13-tile tenpai hand over `rem` remaining draws,
/// choosing Riichi vs. static Dama identically to `eval_tenpai_best` (unless `force_dama` is specified).
#[allow(clippy::too_many_arguments)]
fn accumulate_tenpai_yaku(
    solver: &EvSolver<'_>,
    hand: &HandCounts,
    is_turn1_daburi: bool,
    discarded_mask: u64,
    kita_dora: u8,
    rem: usize,
    force_dama: Option<bool>,
    branch_weight: f64,
    acc: &mut YakuAccum,
) {
    if rem == 0 || branch_weight <= 1e-12 {
        return;
    }
    let (wall, total_unseen) = solver.wall_for_hand_with_kita(hand, kita_dora);
    if total_unseen == 0 {
        return;
    }
    let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
    if uk.total_count == 0 {
        return;
    }

    let use_dama = match force_dama {
        Some(d) => d,
        None => {
            if !solver.is_realistic() {
                false
            } else {
                let r = solver.eval_tenpai_riichi(hand, is_turn1_daburi, discarded_mask, kita_dora);
                let d = solver.eval_tenpai_dama_static(hand, discarded_mask, kita_dora);
                d[rem].expected_score > r[rem].expected_score
            }
        }
    };

    let u_total = uk.total_count as f64;
    let inv_u = 1.0 / u_total;
    let use_wait_weights = solver.use_wait_weights();
    let realistic_ron = solver.is_realistic() && solver.options.realistic_ron;
    let north_is_wait = uk.tiles.iter().any(|ut| ut.kind as usize == TILE_NORTH);
    let can_kita_in_tenpai =
        solver.rules.kita_enabled() && !north_is_wait && wall[TILE_NORTH] > 0 && kita_dora < 4;
    let rem_north_f = if can_kita_in_tenpai {
        wall[TILE_NORTH] as f64
    } else {
        0.0
    };
    let is_furiten = solver.tracks_furiten()
        && (uk
            .tiles
            .iter()
            .any(|ut| (discarded_mask & (1u64 << ut.kind)) != 0)
            || is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, solver.ankan_count));

    // Compute per-turn Ron wait weights (for Dama, only waits with valid closed-Ron yaku qualify)
    let mut u_ron_normal = 0.0f64;
    let mut u_ron_houtei = 0.0f64;
    let mut tile_ron_normal = [false; NUM_TILES];
    let mut tile_ron_houtei = [false; NUM_TILES];

    if realistic_ron {
        let mut win_c = hand.counts;
        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            let ron_w = if use_wait_weights {
                wait_ron_weight(c, solver.rules)
            } else {
                1.0
            };
            let w_eff = (rem_c as f64) * ron_w;
            if !use_dama {
                u_ron_normal += w_eff;
                u_ron_houtei += w_eff;
                tile_ron_normal[c] = true;
                tile_ron_houtei[c] = true;
            } else {
                win_c[c] += 1;
                let dora = count_dora_for_with_ankans(
                    &win_c,
                    solver.locked_ankans_slice(),
                    solver.dora_indicators,
                    solver.rules.sanma,
                    kita_dora,
                );
                let base_ctx = WinContext {
                    win_tile: c as u8,
                    is_tsumo: false,
                    is_riichi: false,
                    is_double_riichi: false,
                    is_ippatsu: false,
                    is_haitei: false,
                    is_rinshan: false,
                    is_tenhou: false,
                    dora,
                    akadora: hand.akadora_count(),
                    uradora: 0,
                    kita_dora,
                    ankans: solver.locked_ankans,
                    ankan_count: solver.ankan_count,
                };
                if score_hand(&win_c, &base_ctx, solver.rules).is_some() {
                    u_ron_normal += w_eff;
                    tile_ron_normal[c] = true;
                }
                let houtei_ctx = WinContext {
                    is_haitei: solver.rules.haitei,
                    ..base_ctx
                };
                if score_hand(&win_c, &houtei_ctx, solver.rules).is_some() {
                    u_ron_houtei += w_eff;
                    tile_ron_houtei[c] = true;
                }
                win_c[c] -= 1;
            }
        }
    }

    let r_f = total_unseen as f64;
    let k_eff = if use_dama {
        solver.effective_k_dama()
    } else {
        solver.effective_k_riichi()
    };
    let ron_mult = if !realistic_ron || is_furiten {
        0.0
    } else {
        (k_eff - 1.0).max(0.0)
    };
    let ippatsu_keep = if solver.is_realistic() {
        if solver.options.realistic_ippatsu_keep.is_finite() {
            solver.options.realistic_ippatsu_keep.clamp(0.0, 1.0)
        } else {
            DEFAULT_REALISTIC_IPPATSU_KEEP
        }
    } else {
        1.0
    };
    let use_cutoff = solver.use_cutoff();
    let use_daburi = !use_dama && is_turn1_daburi && solver.rules.double_riichi;

    // Situational mask weights: [0] normal, [1] ippatsu, [2] haitei/houtei, [3] ippatsu+haitei/houtei
    let mut tsumo_w = [0.0f64; 4];
    let mut ron_w_arr = [0.0f64; 4];
    let mut rinshan_w = 0.0f64;
    let mut kita_cont_weights = [0.0f64; MAX_TURNS_CAP + 1];
    let mut total_wp_for_fur = 0.0f64;
    let mut surv = 1.0f64;

    for j in 1..=rem {
        let denom_f = if solver.rules.tenpai_exact_without_replacement {
            let d = (total_unseen as isize) - ((j - 1) as isize);
            if d <= 0 {
                break;
            }
            d as f64
        } else {
            r_f
        };
        let is_last = j == rem;
        let haitei_bit = if is_last { 2 } else { 0 };
        let p_t = (u_total / denom_f).min(1.0);
        let u_ron_turn = if is_last { u_ron_houtei } else { u_ron_normal };
        let p_r_unit = (u_ron_turn / denom_f).min(0.999999);

        let (p_hit, wt, wr) = if ron_mult > 1e-9 && (p_t > 0.0 || p_r_unit > 0.0) {
            let p_r = 1.0 - (1.0 - p_r_unit).powf(ron_mult);
            let p_h = 1.0 - (1.0 - p_t) * (1.0 - p_r);
            let wt_val = if p_t >= 0.999999 || p_r_unit <= 1e-12 {
                1.0
            } else {
                let h_t = -(1.0 - p_t).ln();
                let h_r = -ron_mult * (1.0 - p_r_unit).ln();
                let h_sum = h_t + h_r;
                if h_sum > 1e-12 {
                    h_t / h_sum
                } else {
                    1.0 / (1.0 + ron_mult)
                }
            };
            (p_h, wt_val, 1.0 - wt_val)
        } else {
            (p_t, 1.0, 0.0)
        };

        let p_j = surv * p_hit;
        total_wp_for_fur += p_j;
        if !use_dama && j == 1 {
            tsumo_w[haitei_bit | 1] += p_j * wt * ippatsu_keep;
            tsumo_w[haitei_bit] += p_j * wt * (1.0 - ippatsu_keep);
            ron_w_arr[haitei_bit | 1] += p_j * wr * ippatsu_keep;
            ron_w_arr[haitei_bit] += p_j * wr * (1.0 - ippatsu_keep);
        } else {
            tsumo_w[haitei_bit] += p_j * wt;
            ron_w_arr[haitei_bit] += p_j * wr;
        }

        if can_kita_in_tenpai {
            let p_not_hit = 1.0 - p_hit;
            let p_kita_cond = if denom_f > u_total + 1.0 {
                (rem_north_f / (denom_f - u_total)).min(1.0)
            } else {
                0.0
            };
            let p_kita_j = surv * p_not_hit * p_kita_cond;
            if p_kita_j > 1e-12 {
                let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                rinshan_w += p_kita_j * p_rinshan;
                let rem_after = rem - j;
                if rem_after > 0 {
                    kita_cont_weights[rem_after] += p_kita_j * (1.0 - p_rinshan);
                }
            }
            surv *= p_not_hit * (1.0 - p_kita_cond);
        } else {
            surv *= 1.0 - p_hit;
        }

        if use_cutoff {
            let table_turn = solver.max_turns.saturating_sub(rem) + j;
            surv *= 1.0 - solver.cutoff_hazard(table_turn);
        }
        if surv <= 1e-12 {
            break;
        }
    }

    let fur_scale = if !realistic_ron && is_furiten {
        let k_fur = if solver.is_realistic() {
            k_eff
        } else {
            solver.options.furiten_k
        };
        furiten_penalty_ratio(total_wp_for_fur, k_fur)
    } else {
        1.0
    };
    let scale = branch_weight * fur_scale;

    let unknown_ind = if use_dama {
        solver.unknown_dama_indicators()
    } else {
        solver.unknown_riichi_indicators()
    };
    let ura_ind = if !use_dama && solver.rules.uradora {
        unknown_ind.saturating_sub(solver.extra_unknown_kandora)
    } else {
        0
    };

    let mut win_counts = hand.counts;
    let mut win_wall = wall;

    for ut in &uk.tiles {
        let c = ut.kind as usize;
        let rem_c = ut.remaining;
        let ron_w_tile = if use_wait_weights {
            wait_ron_weight(c, solver.rules)
        } else {
            1.0
        };
        win_counts[c] += 1;
        win_wall[c] -= 1;

        let dora = count_dora_for_with_ankans(
            &win_counts,
            solver.locked_ankans_slice(),
            solver.dora_indicators,
            solver.rules.sanma,
            kita_dora,
        );
        let aka_bit = kind_akadora_bit(c);
        let can_draw_red = solver.rules.akadora
            && solver.rules.allows_akadora(c)
            && aka_bit != 0
            && (hand.akadora & aka_bit) == 0
            && (solver.visible_akadora & aka_bit) == 0;
        let branches: [(u8, u8); 2] = if can_draw_red {
            [
                (1, hand.akadora_count() + 1),
                (rem_c - 1, hand.akadora_count()),
            ]
        } else {
            [(rem_c, hand.akadora_count()), (0, 0)]
        };

        for &(w, aka_cnt) in &branches {
            if w == 0 {
                continue;
            }
            let p_tile_t = (w as f64) * inv_u;
            let w_ron_b = (w as f64) * ron_w_tile;

            for mask in 0..4usize {
                let is_ippatsu = (mask & 1) != 0;
                let is_haitei = (mask & 2) != 0 && solver.rules.haitei;

                if tsumo_w[mask] > 1e-12 {
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: !use_dama,
                        is_double_riichi: use_daburi,
                        is_ippatsu: !use_dama && is_ippatsu,
                        is_haitei,
                        is_rinshan: false,
                        is_tenhou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora,
                        ankans: solver.locked_ankans,
                        ankan_count: solver.ankan_count,
                    };
                    acc.record_win(
                        scale * tsumo_w[mask] * p_tile_t,
                        &win_counts,
                        &win_wall,
                        &ctx,
                        solver.rules,
                        unknown_ind,
                        ura_ind,
                    );
                }

                if ron_w_arr[mask] > 1e-12 {
                    let is_houtei_mask = (mask & 2) != 0;
                    let allowed = if is_houtei_mask {
                        tile_ron_houtei[c]
                    } else {
                        tile_ron_normal[c]
                    };
                    let denom_ron = if is_houtei_mask {
                        u_ron_houtei
                    } else {
                        u_ron_normal
                    };
                    if allowed && denom_ron > 1e-9 {
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: false,
                            is_riichi: !use_dama,
                            is_double_riichi: use_daburi,
                            is_ippatsu: !use_dama && is_ippatsu,
                            is_haitei,
                            is_rinshan: false,
                            is_tenhou: false,
                            dora,
                            akadora: aka_cnt,
                            uradora: 0,
                            kita_dora,
                            ankans: solver.locked_ankans,
                            ankan_count: solver.ankan_count,
                        };
                        acc.record_win(
                            scale * ron_w_arr[mask] * (w_ron_b / denom_ron),
                            &win_counts,
                            &win_wall,
                            &ctx,
                            solver.rules,
                            unknown_ind,
                            ura_ind,
                        );
                    }
                }
            }

            if can_kita_in_tenpai && rinshan_w > 1e-12 {
                let mut rin_wall = win_wall;
                rin_wall[TILE_NORTH] = rin_wall[TILE_NORTH].saturating_sub(1);
                let next_kita = kita_dora + 1;
                let dora_k = count_dora_for_with_ankans(
                    &win_counts,
                    solver.locked_ankans_slice(),
                    solver.dora_indicators,
                    solver.rules.sanma,
                    next_kita,
                );
                let ctx_rin = WinContext {
                    win_tile: c as u8,
                    is_tsumo: true,
                    is_riichi: !use_dama,
                    is_double_riichi: use_daburi,
                    is_ippatsu: false,
                    is_haitei: false,
                    is_rinshan: true,
                    is_tenhou: false,
                    dora: dora_k,
                    akadora: aka_cnt,
                    uradora: 0,
                    kita_dora: next_kita,
                    ankans: solver.locked_ankans,
                    ankan_count: solver.ankan_count,
                };
                acc.record_win(
                    scale * rinshan_w * p_tile_t,
                    &win_counts,
                    &rin_wall,
                    &ctx_rin,
                    solver.rules,
                    unknown_ind,
                    ura_ind,
                );
            }
        }

        win_counts[c] -= 1;
        win_wall[c] += 1;
    }

    if can_kita_in_tenpai {
        for (rem_after, &w_cont) in kita_cont_weights.iter().enumerate().take(rem).skip(1) {
            if w_cont > 1e-12 {
                accumulate_tenpai_yaku(
                    solver,
                    hand,
                    use_daburi,
                    discarded_mask,
                    kita_dora + 1,
                    rem_after,
                    Some(use_dama),
                    scale * w_cont,
                    acc,
                );
            }
        }
    }
}

/// Traces the exact optimal DP policy forward from a non-tenpai 13-tile hand to compute
/// exact conditional winning yaku probabilities `P(yaku | win)` matching `ev.rs`.
#[allow(clippy::too_many_arguments)]
fn propagate_dp_yaku(
    solver: &mut EvSolver<'_>,
    root_h13: HandCounts,
    root_sh: i8,
    root_budget: u8,
    root_mask: u64,
    root_kita: u8,
    start_rem: usize,
    acc: &mut YakuAccum,
) {
    if start_rem == 0 {
        return;
    }
    // Populate DP tables for this single candidate first
    let _ = solver.eval_hand_13(root_h13, root_sh, root_budget, root_mask, root_kita);

    #[derive(Clone, Copy)]
    struct FrontierEntry {
        hand: HandCounts,
        shanten: i8,
        budget: u8,
        kita: u8,
        discarded_mask: u64,
        mass: f64,
    }

    let track_fur = solver.tracks_furiten();
    let use_cutoff = solver.use_cutoff();
    let max_suit_cnt = |counts: &[u8; NUM_TILES]| -> u8 {
        let m: u8 = counts[0..9].iter().sum();
        let p: u8 = counts[9..18].iter().sum();
        let s: u8 = counts[18..27].iter().sum();
        m.max(p).max(s)
    };

    let make_key = |hand: &HandCounts, sh: i8, budget: u8, kita: u8, dmask: u64| -> (u128, u64) {
        let mask_key = if track_fur {
            dmask & relevant_wait_mask(&hand.counts, sh)
        } else {
            0
        };
        let extra_tag = (budget & 0x0F) | ((kita & 0x07) << 4);
        (hand.to_u128_key(extra_tag), mask_key)
    };

    let lookup_eval = |solver: &EvSolver<'_>,
                       hand: &HandCounts,
                       sh: i8,
                       budget: u8,
                       kita: u8,
                       dmask: u64,
                       rem_idx: usize|
     -> TurnEval {
        if sh <= 0 {
            let is_fur =
                track_fur && is_tenpai_furiten_with_melds(&hand.counts, dmask, solver.ankan_count);
            let tkey = hand.to_u128_key((kita & 0x07) | (u8::from(is_fur) << 4));
            if let Some(vec) = solver.tenpai_cache.get(&tkey) {
                return vec[rem_idx];
            }
            return solver.eval_tenpai_best(hand, false, dmask, kita)[rem_idx];
        }
        let k = make_key(hand, sh, budget, kita, dmask);
        solver
            .cache
            .get(&k)
            .map(|vec| vec[rem_idx])
            .unwrap_or_default()
    };

    let mut frontier: FxHashMap<(u128, u64), FrontierEntry> = FxHashMap::default();
    let root_key = make_key(&root_h13, root_sh, root_budget, root_kita, root_mask);
    frontier.insert(
        root_key,
        FrontierEntry {
            hand: root_h13,
            shanten: root_sh,
            budget: root_budget,
            kita: root_kita,
            discarded_mask: root_mask,
            mass: 1.0,
        },
    );

    let is_better = |e: TurnEval, tie: u8, best_eval: TurnEval, best_tie: u8| -> bool {
        if (e.expected_score - best_eval.expected_score).abs() > 1e-4 {
            e.expected_score > best_eval.expected_score
        } else if (e.win_prob - best_eval.win_prob).abs() > 1e-6 {
            e.win_prob > best_eval.win_prob
        } else if (e.tenpai_prob - best_eval.tenpai_prob).abs() > 1e-6 {
            e.tenpai_prob > best_eval.tenpai_prob
        } else {
            tie < best_tie
        }
    };

    for rem in (1..=start_rem).rev() {
        if frontier.is_empty() {
            break;
        }
        let prev_rem = rem - 1;
        let opp_surv = if use_cutoff {
            let table_turn = solver.max_turns.saturating_sub(rem) + 1;
            1.0 - solver.cutoff_hazard(table_turn)
        } else {
            1.0
        };
        if opp_surv <= 1e-12 {
            break;
        }

        let mut next_frontier: FxHashMap<(u128, u64), FrontierEntry> = FxHashMap::default();

        // Process Kita tiers 0..=4 in ascending order so same-turn Kita rerolls feed into `kita + 1`
        // at the same `rem` layer.
        for kita_tier in 0..=4u8 {
            let tier_keys: Vec<(u128, u64)> = frontier
                .iter()
                .filter(|(_, ent)| ent.kita == kita_tier && ent.mass > 1e-10)
                .map(|(&k, _)| k)
                .collect();

            for fkey in tier_keys {
                let Some(ent) = frontier.remove(&fkey) else {
                    continue;
                };
                let (wall, total_unseen) = solver.wall_for_hand_with_kita(&ent.hand, ent.kita);
                if total_unseen == 0 {
                    continue;
                }
                let uk = ukeire_with_melds(&ent.hand.counts, &wall, solver.ankan_count);
                if uk.total_count == 0 {
                    continue;
                }
                let inv_r = 1.0 / (total_unseen as f64);
                let step_scale = ent.mass * opp_surv * inv_r;
                let stay_eval = lookup_eval(
                    solver,
                    &ent.hand,
                    ent.shanten,
                    ent.budget,
                    ent.kita,
                    ent.discarded_mask,
                    prev_rem,
                );
                let kita_rem = if solver.rules.kita_enabled() && ent.kita < 4 {
                    wall[TILE_NORTH]
                } else {
                    0
                };
                let kita_eval = if kita_rem > 0 {
                    Some(lookup_eval(
                        solver,
                        &ent.hand,
                        ent.shanten,
                        ent.budget,
                        ent.kita + 1,
                        ent.discarded_mask,
                        rem,
                    ))
                } else {
                    None
                };

                let mut eff_kind_mask = 0u64;
                let mut accounted_w = 0u32;
                let mut north_handled = false;

                // 1. Shanten-reducing effective draws
                for ut in &uk.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    eff_kind_mask |= 1u64 << c;
                    accounted_w += rem_c as u32;
                    if c == TILE_NORTH {
                        north_handled = true;
                    }

                    let aka_bit = kind_akadora_bit(c);
                    let can_draw_red = solver.rules.akadora
                        && solver.rules.allows_akadora(c)
                        && aka_bit != 0
                        && (ent.hand.akadora & aka_bit) == 0
                        && (solver.visible_akadora & aka_bit) == 0;
                    let splits: [(u8, bool); 2] = if can_draw_red {
                        [(1, true), (rem_c - 1, false)]
                    } else {
                        [(rem_c, false), (0, false)]
                    };

                    for &(w, is_red_draw) in &splits {
                        if w == 0 {
                            continue;
                        }
                        let mut h14 = ent.hand;
                        h14.counts[c] += 1;
                        if is_red_draw {
                            h14.akadora |= aka_bit;
                        }
                        let target_sh = ent.shanten - 1;
                        let next_budget =
                            advance_tegawari_budget(solver.options, target_sh, ent.budget);

                        let mut best_eval = TurnEval::default();
                        let mut best_tie = u8::MAX;
                        let mut best_child: Option<(HandCounts, u64)> = None;

                        for d in 0..NUM_TILES {
                            if h14.counts[d] == 0 {
                                continue;
                            }
                            let mut h13 = h14;
                            h13.counts[d] -= 1;
                            let d_aka = kind_akadora_bit(d);
                            if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                                h13.akadora &= !d_aka;
                            }
                            if shanten_with_melds(&h13.counts, solver.ankan_count) == target_sh {
                                let next_mask = if track_fur {
                                    ent.discarded_mask | (1u64 << d)
                                } else {
                                    0
                                };
                                let e = lookup_eval(
                                    solver,
                                    &h13,
                                    target_sh,
                                    next_budget,
                                    ent.kita,
                                    next_mask,
                                    prev_rem,
                                );
                                let tie = TIE_BREAK_ORDER[d];
                                if best_child.is_none() || is_better(e, tie, best_eval, best_tie) {
                                    best_eval = e;
                                    best_tie = tie;
                                    best_child = Some((h13, next_mask));
                                }
                            }
                        }

                        let draw_mass = step_scale * (w as f64);
                        if c == TILE_NORTH {
                            if let Some(ke) = kita_eval {
                                if best_child.is_none()
                                    || ke.expected_score > best_eval.expected_score
                                {
                                    let kk = make_key(
                                        &ent.hand,
                                        ent.shanten,
                                        ent.budget,
                                        ent.kita + 1,
                                        ent.discarded_mask,
                                    );
                                    frontier
                                        .entry(kk)
                                        .and_modify(|x| x.mass += draw_mass)
                                        .or_insert(FrontierEntry {
                                            hand: ent.hand,
                                            shanten: ent.shanten,
                                            budget: ent.budget,
                                            kita: ent.kita + 1,
                                            discarded_mask: ent.discarded_mask,
                                            mass: draw_mass,
                                        });
                                    continue;
                                }
                            }
                        }

                        if let Some((child_h13, child_mask)) = best_child {
                            if target_sh <= 0 {
                                record_tenpai_hand(
                                    solver, &child_h13, child_mask, ent.kita, draw_mass, acc,
                                );
                                if prev_rem > 0 {
                                    accumulate_tenpai_yaku(
                                        solver, &child_h13, false, child_mask, ent.kita, prev_rem,
                                        None, draw_mass, acc,
                                    );
                                }
                            } else if prev_rem > 0 {
                                let ck = make_key(
                                    &child_h13,
                                    target_sh,
                                    next_budget,
                                    ent.kita,
                                    child_mask,
                                );
                                next_frontier
                                    .entry(ck)
                                    .and_modify(|x| x.mass += draw_mass)
                                    .or_insert(FrontierEntry {
                                        hand: child_h13,
                                        shanten: target_sh,
                                        budget: next_budget,
                                        kita: ent.kita,
                                        discarded_mask: child_mask,
                                        mass: draw_mass,
                                    });
                            }
                        }
                    }
                }

                // 2. Same-shanten tegawari draws (mirroring eval_hand_13)
                let run_tegawari_here = ent.budget > 0 && (ent.shanten == 1 || ent.shanten == 2);
                if run_tegawari_here {
                    let prune_tegawari = ent.shanten == 2 || (ent.shanten == 1 && ent.budget >= 2);
                    let base_uk_total = if prune_tegawari { uk.total_count } else { 0 };
                    let base_dora_total = if prune_tegawari {
                        count_dora_for_with_ankans(
                            &ent.hand.counts,
                            solver.locked_ankans_slice(),
                            solver.dora_indicators,
                            solver.rules.sanma,
                            ent.kita,
                        ) + ent.hand.akadora_count()
                    } else {
                        0
                    };
                    let base_max_suit = if prune_tegawari {
                        max_suit_cnt(&ent.hand.counts)
                    } else {
                        0
                    };
                    let mut conn_mask =
                        connected_tiles_mask(&ent.hand.counts, ent.shanten) & !eff_kind_mask;
                    while conn_mask != 0 {
                        let c = conn_mask.trailing_zeros() as usize;
                        conn_mask &= conn_mask - 1;
                        let rem_c = wall[c];
                        if rem_c == 0 || ent.hand.counts[c] >= 4 {
                            continue;
                        }
                        let aka_bit = kind_akadora_bit(c);
                        let can_draw_red = solver.rules.akadora
                            && solver.rules.allows_akadora(c)
                            && aka_bit != 0
                            && (ent.hand.akadora & aka_bit) == 0
                            && (solver.visible_akadora & aka_bit) == 0;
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
                            let mut h14 = ent.hand;
                            h14.counts[c] += 1;
                            if is_red_draw {
                                h14.akadora |= aka_bit;
                            }

                            let mut best_eval = stay_eval;
                            let mut best_teg: Option<(HandCounts, u64)> = None;
                            let mut any_valid = false;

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
                                if shanten_with_melds(&h13.counts, solver.ankan_count)
                                    == ent.shanten
                                {
                                    if prune_tegawari {
                                        let (w13, _) =
                                            solver.wall_for_hand_with_kita(&h13, ent.kita);
                                        let uk13 = ukeire_with_melds(
                                            &h13.counts,
                                            &w13,
                                            solver.ankan_count,
                                        );
                                        let dora13 = count_dora_for_with_ankans(
                                            &h13.counts,
                                            solver.locked_ankans_slice(),
                                            solver.dora_indicators,
                                            solver.rules.sanma,
                                            ent.kita,
                                        ) + h13.akadora_count();
                                        let suit13 = max_suit_cnt(&h13.counts);
                                        let skip = if ent.shanten == 2 {
                                            uk13.total_count <= base_uk_total
                                                && dora13 <= base_dora_total
                                                && suit13 <= base_max_suit
                                        } else {
                                            uk13.total_count < base_uk_total
                                                && dora13 <= base_dora_total
                                                && suit13 <= base_max_suit
                                        };
                                        if skip {
                                            continue;
                                        }
                                    }
                                    any_valid = true;
                                    let next_mask = if track_fur {
                                        ent.discarded_mask | (1u64 << d)
                                    } else {
                                        0
                                    };
                                    let e = lookup_eval(
                                        solver,
                                        &h13,
                                        ent.shanten,
                                        ent.budget - 1,
                                        ent.kita,
                                        next_mask,
                                        prev_rem,
                                    );
                                    let better = if (e.expected_score - best_eval.expected_score)
                                        .abs()
                                        > 1e-4
                                    {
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
                                        best_teg = Some((h13, next_mask));
                                    }
                                }
                            }

                            if !any_valid {
                                continue;
                            }
                            added_w += w as u32;
                            if c == TILE_NORTH {
                                north_handled = true;
                            }
                            let draw_mass = step_scale * (w as f64);

                            if c == TILE_NORTH {
                                if let Some(ke) = kita_eval {
                                    if ke.expected_score > best_eval.expected_score {
                                        let kk = make_key(
                                            &ent.hand,
                                            ent.shanten,
                                            ent.budget,
                                            ent.kita + 1,
                                            ent.discarded_mask,
                                        );
                                        frontier
                                            .entry(kk)
                                            .and_modify(|x| x.mass += draw_mass)
                                            .or_insert(FrontierEntry {
                                                hand: ent.hand,
                                                shanten: ent.shanten,
                                                budget: ent.budget,
                                                kita: ent.kita + 1,
                                                discarded_mask: ent.discarded_mask,
                                                mass: draw_mass,
                                            });
                                        continue;
                                    }
                                }
                            }

                            if prev_rem > 0 {
                                if let Some((teg_h13, teg_mask)) = best_teg {
                                    let tk = make_key(
                                        &teg_h13,
                                        ent.shanten,
                                        ent.budget - 1,
                                        ent.kita,
                                        teg_mask,
                                    );
                                    next_frontier
                                        .entry(tk)
                                        .and_modify(|x| x.mass += draw_mass)
                                        .or_insert(FrontierEntry {
                                            hand: teg_h13,
                                            shanten: ent.shanten,
                                            budget: ent.budget - 1,
                                            kita: ent.kita,
                                            discarded_mask: teg_mask,
                                            mass: draw_mass,
                                        });
                                } else {
                                    next_frontier
                                        .entry(fkey)
                                        .and_modify(|x| x.mass += draw_mass)
                                        .or_insert(FrontierEntry {
                                            mass: draw_mass,
                                            ..ent
                                        });
                                }
                            }
                        }
                        accounted_w += added_w;
                    }
                }

                // 3. Extra 3P Kita draw if North wasn't handled above
                if kita_rem > 0 && !north_handled {
                    accounted_w += kita_rem as u32;
                    let draw_mass = step_scale * (kita_rem as f64);
                    if let Some(ke) = kita_eval {
                        if ke.expected_score >= stay_eval.expected_score {
                            let kk = make_key(
                                &ent.hand,
                                ent.shanten,
                                ent.budget,
                                ent.kita + 1,
                                ent.discarded_mask,
                            );
                            frontier
                                .entry(kk)
                                .and_modify(|x| x.mass += draw_mass)
                                .or_insert(FrontierEntry {
                                    hand: ent.hand,
                                    shanten: ent.shanten,
                                    budget: ent.budget,
                                    kita: ent.kita + 1,
                                    discarded_mask: ent.discarded_mask,
                                    mass: draw_mass,
                                });
                        } else if prev_rem > 0 {
                            next_frontier
                                .entry(fkey)
                                .and_modify(|x| x.mass += draw_mass)
                                .or_insert(FrontierEntry {
                                    mass: draw_mass,
                                    ..ent
                                });
                        }
                    }
                }

                // 4. Non-effective tsumogiri draws stay in the same state at prev_rem
                let non_eff = total_unseen.saturating_sub(accounted_w);
                if non_eff > 0 && prev_rem > 0 {
                    let stay_mass = step_scale * (non_eff as f64);
                    next_frontier
                        .entry(fkey)
                        .and_modify(|x| x.mass += stay_mass)
                        .or_insert(FrontierEntry {
                            mass: stay_mass,
                            ..ent
                        });
                }
            }
        }

        frontier = next_frontier;
    }
}

/// Propagates the exact dynamic `eval_dama_dp` tenpai-tegawari policy forward over `rem_draws`,
/// accumulating both the true winning yaku breakdown (immediate Dama wins + post-tegawari upgrades
/// and, when `allow_riichi` is true, later Riichi declarations) and the final tenpai wait shape distribution.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
fn accumulate_dama_tegawari_yaku(
    solver: &EvSolver<'_>,
    hand13: HandCounts,
    river_mask: u64,
    kita_dora: u8,
    rem_draws: usize,
    allow_riichi: bool,
    acc: &mut YakuAccum,
) {
    if rem_draws == 0 {
        record_tenpai_hand(solver, &hand13, river_mask, kita_dora, 1.0, acc);
        return;
    }

    let mut dama_cache: FxHashMap<(u128, u64), (f64, f64, f64)> = FxHashMap::default();
    let mut riichi_cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]> =
        FxHashMap::default();
    let mut static_dama_cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]> =
        FxHashMap::default();
    let _ = eval_dama_dp(
        solver,
        hand13,
        rem_draws,
        river_mask,
        kita_dora,
        allow_riichi,
        MAX_DAMA_TEGAWARI_DEPTH,
        &mut dama_cache,
        &mut riichi_cache,
        &mut static_dama_cache,
    );

    let track_fur = solver.tracks_furiten();
    let is_realistic = solver.is_realistic();
    let realistic_ron = is_realistic && solver.options.realistic_ron;
    let use_wait_weights = solver.use_wait_weights();
    let unknown_d = solver.unknown_dama_indicators();

    let mut frontier: FxHashMap<(u128, u64), (HandCounts, u64, u8, f64)> = FxHashMap::default();
    let init_mask_key = if track_fur { river_mask } else { 0 };
    frontier.insert(
        (hand13.to_u128_key(MAX_DAMA_TEGAWARI_DEPTH), init_mask_key),
        (hand13, river_mask, MAX_DAMA_TEGAWARI_DEPTH, 1.0),
    );

    for rem in (1..=rem_draws).rev() {
        let next_rem = rem - 1;
        let is_haitei = rem == 1;
        let opp_surv = if solver.use_cutoff() {
            let table_turn = solver.max_turns.saturating_sub(rem) + 1;
            1.0 - solver.cutoff_hazard(table_turn)
        } else {
            1.0
        };
        let mut next_frontier: FxHashMap<(u128, u64), (HandCounts, u64, u8, f64)> =
            FxHashMap::default();

        for (_, (hand, discarded_mask, depth, mass)) in frontier {
            if mass <= 1e-10 {
                continue;
            }
            let (wall, total_unseen) = solver.wall_for_hand_with_kita(&hand, kita_dora);
            if total_unseen == 0 {
                record_tenpai_hand(solver, &hand, discarded_mask, kita_dora, mass, acc);
                continue;
            }
            let inv_r = 1.0 / (total_unseen as f64);
            let mask_key = if track_fur { discarded_mask } else { 0 };
            let is_furiten = track_fur
                && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, solver.ankan_count);

            // 1. Opponent Dama Ron this turn
            let mut ron_turn_prob = 0.0f64;
            if realistic_ron && !is_furiten {
                let k_dama = solver.effective_k_dama();
                let ron_mult = (k_dama - 1.0).max(0.0);
                if ron_mult > 1e-9 {
                    let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
                    let mut u_ron = 0.0f64;
                    let mut valid_rons: Vec<(f64, [u8; NUM_TILES], WinContext)> = Vec::new();
                    for ut in &uk.tiles {
                        let c = ut.kind as usize;
                        let rem_c = ut.remaining;
                        let ron_w = if use_wait_weights {
                            wait_ron_weight(c, solver.rules)
                        } else {
                            1.0
                        };
                        let aka_bit = kind_akadora_bit(c);
                        let can_draw_red = solver.rules.akadora
                            && solver.rules.allows_akadora(c)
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
                            let dora = count_dora_for_with_ankans(
                                &h14.counts,
                                solver.locked_ankans_slice(),
                                solver.dora_indicators,
                                solver.rules.sanma,
                                kita_dora,
                            );
                            let ctx_r = WinContext {
                                win_tile: c as u8,
                                is_tsumo: false,
                                is_riichi: false,
                                is_double_riichi: false,
                                is_ippatsu: false,
                                is_haitei,
                                is_rinshan: false,
                                is_tenhou: false,
                                dora,
                                akadora: h14.akadora_count(),
                                uradora: 0,
                                kita_dora,
                                ankans: solver.locked_ankans,
                                ankan_count: solver.ankan_count,
                            };
                            if score_hand(&h14.counts, &ctx_r, solver.rules).is_some() {
                                let w_eff = (w as f64) * ron_w;
                                u_ron += w_eff;
                                valid_rons.push((w_eff, h14.counts, ctx_r));
                            }
                        }
                    }
                    if u_ron > 0.0 {
                        let p_r_single = (u_ron * inv_r).min(1.0);
                        ron_turn_prob = 1.0 - (1.0 - p_r_single).powf(ron_mult);
                        let ron_mass = mass * ron_turn_prob;
                        record_tenpai_hand(solver, &hand, discarded_mask, kita_dora, ron_mass, acc);
                        for (w_eff, win_counts, ctx_r) in valid_rons {
                            acc.record_win(
                                ron_mass * (w_eff / u_ron),
                                &win_counts,
                                &wall,
                                &ctx_r,
                                solver.rules,
                                unknown_d,
                                0,
                            );
                        }
                    }
                }
            }

            let cont_mass = mass * (1.0 - ron_turn_prob);
            if cont_mass <= 1e-12 {
                continue;
            }

            let dama_win_scale = if !realistic_ron && is_furiten {
                let uk = ukeire_with_melds(&hand.counts, &wall, solver.ankan_count);
                let p_stay = if uk.total_count == 0 {
                    0.0
                } else {
                    let p_step = ((uk.total_count as f64) * inv_r).min(1.0);
                    1.0 - (1.0 - p_step).powi(rem as i32)
                };
                let k_val = if is_realistic {
                    solver.effective_k_riichi()
                } else {
                    solver.options.furiten_k
                };
                furiten_penalty_ratio(p_stay, k_val)
            } else {
                1.0
            };

            let (stay_ev, _, _) = eval_dama_dp(
                solver,
                hand,
                next_rem,
                discarded_mask,
                kita_dora,
                allow_riichi,
                depth,
                &mut dama_cache,
                &mut riichi_cache,
                &mut static_dama_cache,
            );

            // 2. Self-draw branches
            for c in 0..NUM_TILES {
                let rem_c = wall[c];
                if rem_c == 0 || hand.counts[c] >= 4 {
                    continue;
                }
                let aka_bit = kind_akadora_bit(c);
                let can_draw_red = solver.rules.akadora
                    && solver.rules.allows_akadora(c)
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
                    let draw_p = cont_mass * (w as f64) * inv_r;
                    let mut h14 = hand;
                    h14.counts[c] += 1;
                    if is_red {
                        h14.akadora |= aka_bit;
                    }

                    if shanten_with_melds(&h14.counts, solver.ankan_count) == -1 {
                        record_tenpai_hand(solver, &hand, discarded_mask, kita_dora, draw_p, acc);
                        let dora = count_dora_for_with_ankans(
                            &h14.counts,
                            solver.locked_ankans_slice(),
                            solver.dora_indicators,
                            solver.rules.sanma,
                            kita_dora,
                        );
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: true,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei,
                            is_rinshan: false,
                            is_tenhou: false,
                            dora,
                            akadora: h14.akadora_count(),
                            uradora: 0,
                            kita_dora,
                            ankans: solver.locked_ankans,
                            ankan_count: solver.ankan_count,
                        };
                        acc.record_win(
                            draw_p * dama_win_scale,
                            &h14.counts,
                            &wall,
                            &ctx,
                            solver.rules,
                            unknown_d,
                            0,
                        );
                        continue;
                    }

                    if next_rem == 0 {
                        record_tenpai_hand(solver, &hand, discarded_mask, kita_dora, draw_p, acc);
                        continue;
                    }

                    // Determine optimal non-winning action matching `eval_dama_dp`
                    #[derive(Clone, Copy, PartialEq, Eq)]
                    enum DamaBranch {
                        Recurse,
                        Riichi,
                        StaticDama,
                    }
                    let mut best_ev = stay_ev;
                    let mut chosen_branch = DamaBranch::Recurse;
                    let mut chosen_hand = hand;
                    let mut chosen_mask = discarded_mask;
                    let mut chosen_depth = depth;

                    if allow_riichi {
                        let self_r_key = (hand.to_u128_key(0), mask_key);
                        let r_self = riichi_cache.entry(self_r_key).or_insert_with(|| {
                            solver.eval_tenpai_riichi(&hand, false, discarded_mask, kita_dora)
                        });
                        let self_r_ev = r_self[next_rem].expected_score as f64;
                        if self_r_ev > best_ev {
                            best_ev = self_r_ev;
                            chosen_branch = DamaBranch::Riichi;
                            chosen_hand = hand;
                            chosen_mask = discarded_mask;
                        }
                    }

                    if depth > 0 {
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
                            if shanten_with_melds(&h13.counts, solver.ankan_count) == 0 {
                                let next_mask = if track_fur {
                                    discarded_mask | (1u64 << d)
                                } else {
                                    0
                                };
                                let next_mask_key = if track_fur { next_mask } else { 0 };
                                if allow_riichi {
                                    let rk = (h13.to_u128_key(0), next_mask_key);
                                    let rv = riichi_cache.entry(rk).or_insert_with(|| {
                                        solver.eval_tenpai_riichi(&h13, false, next_mask, kita_dora)
                                    });
                                    let r_ev = rv[next_rem].expected_score as f64;
                                    if r_ev > best_ev {
                                        best_ev = r_ev;
                                        chosen_branch = DamaBranch::Riichi;
                                        chosen_hand = h13;
                                        chosen_mask = next_mask;
                                    }
                                }
                                if depth > 1 {
                                    let (d_ev, _, _) = eval_dama_dp(
                                        solver,
                                        h13,
                                        next_rem,
                                        next_mask,
                                        kita_dora,
                                        allow_riichi,
                                        depth - 1,
                                        &mut dama_cache,
                                        &mut riichi_cache,
                                        &mut static_dama_cache,
                                    );
                                    if d_ev > best_ev {
                                        best_ev = d_ev;
                                        chosen_branch = DamaBranch::Recurse;
                                        chosen_hand = h13;
                                        chosen_mask = next_mask;
                                        chosen_depth = depth - 1;
                                    }
                                } else {
                                    let sk = (h13.to_u128_key(0), next_mask_key);
                                    let sv = static_dama_cache.entry(sk).or_insert_with(|| {
                                        solver.eval_tenpai_dama_static(&h13, next_mask, kita_dora)
                                    });
                                    let s_ev = sv[next_rem].expected_score as f64;
                                    if s_ev > best_ev {
                                        best_ev = s_ev;
                                        chosen_branch = DamaBranch::StaticDama;
                                        chosen_hand = h13;
                                        chosen_mask = next_mask;
                                    }
                                }
                            }
                        }
                    }

                    let cutoff_p = draw_p * (1.0 - opp_surv);
                    if cutoff_p > 1e-12 {
                        record_tenpai_hand(solver, &hand, discarded_mask, kita_dora, cutoff_p, acc);
                    }
                    let surv_p = draw_p * opp_surv;
                    if surv_p <= 1e-12 {
                        continue;
                    }
                    match chosen_branch {
                        DamaBranch::Riichi => {
                            record_tenpai_hand(
                                solver,
                                &chosen_hand,
                                chosen_mask,
                                kita_dora,
                                surv_p,
                                acc,
                            );
                            accumulate_tenpai_yaku(
                                solver,
                                &chosen_hand,
                                false,
                                chosen_mask,
                                kita_dora,
                                next_rem,
                                Some(false),
                                surv_p,
                                acc,
                            );
                        }
                        DamaBranch::StaticDama => {
                            record_tenpai_hand(
                                solver,
                                &chosen_hand,
                                chosen_mask,
                                kita_dora,
                                surv_p,
                                acc,
                            );
                            accumulate_tenpai_yaku(
                                solver,
                                &chosen_hand,
                                false,
                                chosen_mask,
                                kita_dora,
                                next_rem,
                                Some(true),
                                surv_p,
                                acc,
                            );
                        }
                        DamaBranch::Recurse => {
                            let ck = (
                                chosen_hand.to_u128_key(chosen_depth),
                                if track_fur { chosen_mask } else { 0 },
                            );
                            next_frontier
                                .entry(ck)
                                .and_modify(|e| e.3 += surv_p)
                                .or_insert((chosen_hand, chosen_mask, chosen_depth, surv_p));
                        }
                    }
                }
            }
        }

        frontier = next_frontier;
    }
}

/// Computes the exact conditional winning yaku probability breakdown (`P(yaku | win)`, ordered
/// descending) and average Han/Dora counts for a single candidate action (`Discard`, `Kita`, or
/// `Ankan`) from `hand14` at `turn`.
#[allow(clippy::too_many_arguments)]
pub fn explain_discard_yaku(
    hand14: &HandCounts,
    action: ExplainActionKind,
    tile: Tile,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    ankans: &[u8],
    force_dama: Option<bool>,
    rules: &Rules,
    options: &EvOptions,
) -> DiscardYakuBreakdown {
    explain_discard_yaku_with_pure_dama(
        hand14,
        action,
        tile,
        dora_indicators,
        visible_outside,
        visible_akadora,
        discarded_mask,
        turn,
        kita_dora,
        ankans,
        force_dama,
        false,
        rules,
        options,
    )
}

/// Same as `explain_discard_yaku`, with an additional `pure_dama` flag that (when `force_dama == Some(true)`
/// on a tenpai discard) forbids declaring Riichi on future turns while still accepting free wait/yaku tegawari.
#[allow(clippy::too_many_arguments)]
pub fn explain_discard_yaku_with_pure_dama(
    hand14: &HandCounts,
    action: ExplainActionKind,
    tile: Tile,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    discarded_mask: u64,
    turn: u8,
    kita_dora: u8,
    ankans: &[u8],
    force_dama: Option<bool>,
    pure_dama: bool,
    rules: &Rules,
    options: &EvOptions,
) -> DiscardYakuBreakdown {
    let max_turns = rules.effective_max_turns();
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    let rem_draws = (max_turns.saturating_sub(turn) as usize).min(MAX_TURNS_CAP);
    let river_mask = discarded_mask & ALL_TILES_MASK;
    let clamped_kita = if rules.kita_enabled() {
        kita_dora.min(4)
    } else {
        0
    };
    let mut acc = YakuAccum::default();

    let budget_for_sh = |sh: i8| -> u8 { root_tegawari_budget(options, sh) };

    match action {
        ExplainActionKind::Discard => {
            let mut h13 = *hand14;
            if h13.remove_tile(tile).is_err() {
                return acc.into_result();
            }
            let sh13 = shanten_with_melds(&h13.counts, ankan_cnt);
            if sh13 > options.max_ev_shanten {
                return acc.into_result();
            }
            let cand_mask = river_mask | (1u64 << tile.kind);
            let mut solver = EvSolver::new(
                rules,
                options,
                dora_indicators,
                visible_outside,
                visible_akadora,
                clamped_kita,
                locked_ankans,
                0,
                None,
            );
            if sh13 <= 0 {
                let is_daburi_eligible = turn == 1 && clamped_kita == 0 && locked_ankans.is_empty();
                if force_dama == Some(true) {
                    accumulate_dama_tegawari_yaku(
                        &solver,
                        h13,
                        cand_mask,
                        clamped_kita,
                        rem_draws,
                        !pure_dama,
                        &mut acc,
                    );
                } else {
                    record_tenpai_hand(&solver, &h13, cand_mask, clamped_kita, 1.0, &mut acc);
                    accumulate_tenpai_yaku(
                        &solver,
                        &h13,
                        is_daburi_eligible,
                        cand_mask,
                        clamped_kita,
                        rem_draws,
                        force_dama,
                        1.0,
                        &mut acc,
                    );
                }
            } else {
                propagate_dp_yaku(
                    &mut solver,
                    h13,
                    sh13,
                    budget_for_sh(sh13),
                    cand_mask,
                    clamped_kita,
                    rem_draws,
                    &mut acc,
                );
            }
        }
        ExplainActionKind::Kita => {
            if !rules.kita_enabled() || hand14.counts[TILE_NORTH] == 0 || clamped_kita >= 4 {
                return acc.into_result();
            }
            let mut h13_kita = *hand14;
            if h13_kita
                .remove_tile(Tile::normal(TILE_NORTH as u8))
                .is_err()
            {
                return acc.into_result();
            }
            let sh_kita = shanten_with_melds(&h13_kita.counts, ankan_cnt);
            if sh_kita > options.max_ev_shanten {
                return acc.into_result();
            }
            let mut vis_after = *visible_outside;
            vis_after[TILE_NORTH] = vis_after[TILE_NORTH].saturating_add(1).min(4);
            let next_kita = clamped_kita + 1;
            let mut k_solver = EvSolver::new(
                rules,
                options,
                dora_indicators,
                &vis_after,
                visible_akadora,
                next_kita,
                locked_ankans,
                0,
                None,
            );
            let (k_wall, k_total_unseen) = k_solver.wall_for_hand(&h13_kita);
            if k_total_unseen == 0 {
                return acc.into_result();
            }
            if sh_kita <= 0 {
                record_tenpai_hand(&k_solver, &h13_kita, river_mask, next_kita, 1.0, &mut acc);
                let uk_k = ukeire_with_melds(&h13_kita.counts, &k_wall, ankan_cnt);
                let inv_r = 1.0 / (k_total_unseen as f64);
                let mut rin_wp = 0.0f64;
                let mut win_c = h13_kita.counts;
                let mut win_wall = k_wall;
                for ut in &uk_k.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    win_c[c] += 1;
                    win_wall[c] -= 1;
                    let dora_k = count_dora_for_with_ankans(
                        &win_c,
                        locked_ankans,
                        dora_indicators,
                        rules.sanma,
                        next_kita,
                    );
                    let aka_bit = kind_akadora_bit(c);
                    let can_red = rules.akadora
                        && rules.allows_akadora(c)
                        && aka_bit != 0
                        && (h13_kita.akadora & aka_bit) == 0
                        && (visible_akadora & aka_bit) == 0;
                    let splits: [(u8, u8); 2] = if can_red {
                        [
                            (1, h13_kita.akadora_count() + 1),
                            (rem_c - 1, h13_kita.akadora_count()),
                        ]
                    } else {
                        [(rem_c, h13_kita.akadora_count()), (0, 0)]
                    };
                    for &(w, aka_cnt) in &splits {
                        if w == 0 {
                            continue;
                        }
                        let p = (w as f64) * inv_r;
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: true,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei: false,
                            is_rinshan: true,
                            is_tenhou: false,
                            dora: dora_k,
                            akadora: aka_cnt,
                            uradora: 0,
                            kita_dora: next_kita,
                            ankans: packed_ankans,
                            ankan_count: ankan_cnt,
                        };
                        acc.record_win(p, &win_c, &win_wall, &ctx, rules, 0, 0);
                        rin_wp += p;
                    }
                    win_c[c] -= 1;
                    win_wall[c] += 1;
                }
                let p_miss = (1.0 - rin_wp).max(0.0);
                accumulate_tenpai_yaku(
                    &k_solver, &h13_kita, false, river_mask, next_kita, rem_draws, None, p_miss,
                    &mut acc,
                );
            } else {
                let rem_idx = (rem_draws + 1).min(k_solver.max_turns);
                propagate_dp_yaku(
                    &mut k_solver,
                    h13_kita,
                    sh_kita,
                    budget_for_sh(sh_kita),
                    river_mask,
                    next_kita,
                    rem_idx,
                    &mut acc,
                );
            }
        }
        ExplainActionKind::Ankan => {
            let k = tile.kind as usize;
            if !rules.ankan_enabled()
                || (ankan_cnt as usize) >= 4
                || k >= NUM_TILES
                || hand14.counts[k] != 4
                || locked_ankans.contains(&(k as u8))
            {
                return acc.into_result();
            }
            let mut h_after = *hand14;
            h_after.counts[k] = 0;
            let mut next_ankans = packed_ankans;
            next_ankans[ankan_cnt as usize] = k as u8;
            let next_ankan_cnt = ankan_cnt + 1;
            let next_ankans_slice = &next_ankans[..next_ankan_cnt as usize];
            let sh_kan = shanten_with_melds(&h_after.counts, next_ankan_cnt);
            if sh_kan > options.max_ev_shanten {
                return acc.into_result();
            }
            let mut vis_after = *visible_outside;
            vis_after[k] = 4;
            let mut a_solver = EvSolver::new(
                rules,
                options,
                dora_indicators,
                &vis_after,
                visible_akadora,
                clamped_kita,
                next_ankans_slice,
                1,
                None,
            );
            let (a_wall, a_total_unseen) = a_solver.wall_for_hand(&h_after);
            if a_total_unseen == 0 {
                return acc.into_result();
            }
            if sh_kan <= 0 {
                record_tenpai_hand(&a_solver, &h_after, river_mask, clamped_kita, 1.0, &mut acc);
                let uk_a = ukeire_with_melds(&h_after.counts, &a_wall, next_ankan_cnt);
                let inv_r = 1.0 / (a_total_unseen as f64);
                let mut rin_wp = 0.0f64;
                let mut win_c = h_after.counts;
                let mut win_wall = a_wall;
                for ut in &uk_a.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    win_c[c] += 1;
                    win_wall[c] -= 1;
                    let dora_a = count_dora_for_with_ankans(
                        &win_c,
                        next_ankans_slice,
                        dora_indicators,
                        rules.sanma,
                        clamped_kita,
                    );
                    let aka_bit = kind_akadora_bit(c);
                    let can_red = rules.akadora
                        && rules.allows_akadora(c)
                        && aka_bit != 0
                        && (h_after.akadora & aka_bit) == 0
                        && (visible_akadora & aka_bit) == 0;
                    let splits: [(u8, u8); 2] = if can_red {
                        [
                            (1, h_after.akadora_count() + 1),
                            (rem_c - 1, h_after.akadora_count()),
                        ]
                    } else {
                        [(rem_c, h_after.akadora_count()), (0, 0)]
                    };
                    for &(w, aka_cnt) in &splits {
                        if w == 0 {
                            continue;
                        }
                        let p = (w as f64) * inv_r;
                        let ctx = WinContext {
                            win_tile: c as u8,
                            is_tsumo: true,
                            is_riichi: false,
                            is_double_riichi: false,
                            is_ippatsu: false,
                            is_haitei: false,
                            is_rinshan: true,
                            is_tenhou: false,
                            dora: dora_a,
                            akadora: aka_cnt,
                            uradora: 0,
                            kita_dora: clamped_kita,
                            ankans: next_ankans,
                            ankan_count: next_ankan_cnt,
                        };
                        acc.record_win(p, &win_c, &win_wall, &ctx, rules, 1, 0);
                        rin_wp += p;
                    }
                    win_c[c] -= 1;
                    win_wall[c] += 1;
                }
                let p_miss = (1.0 - rin_wp).max(0.0);
                accumulate_tenpai_yaku(
                    &a_solver,
                    &h_after,
                    false,
                    river_mask,
                    clamped_kita,
                    rem_draws,
                    None,
                    p_miss,
                    &mut acc,
                );
            } else {
                let rem_idx = (rem_draws + 1).min(a_solver.max_turns);
                propagate_dp_yaku(
                    &mut a_solver,
                    h_after,
                    sh_kan,
                    budget_for_sh(sh_kan),
                    river_mask,
                    clamped_kita,
                    rem_idx,
                    &mut acc,
                );
            }
        }
    }

    acc.into_result()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shanten::shanten;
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
        // Classic solo mode has 0 Riichi stick cost
        assert!(res.riichi_stick_cost.abs() < 1e-6);
        assert!(res.dama_stick_cost.abs() < 1e-6);

        // Realistic 4P Turn-13 shanpon hand: verify exact identity
        // `win_prob * avg_win_score - stick_cost == ev` for BOTH Riichi and Dama (including tegawari Riichi)
        let h13_late = HandCounts::from_mpsz("66m067p12333789s").unwrap();
        let mut rules_s = Rules::mahjong_soul();
        rules_s.round_wind = crate::rules::Wind::South;
        let opts_r = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        };
        let res_r = evaluate_riichi_decision(
            &h13_late,
            &[17], // 9p
            &[0; NUM_TILES],
            0,
            0,
            13,
            &rules_s,
            &opts_r,
        );
        assert!(res_r.is_tenpai);
        assert!(res_r.riichi_stick_cost > 500.0);
        let r_recon = res_r.riichi_win_prob * res_r.riichi_avg_win_score - res_r.riichi_stick_cost;
        let d_recon = res_r.dama_win_prob * res_r.dama_avg_win_score - res_r.dama_stick_cost;
        assert!(
            (r_recon - res_r.riichi_ev).abs() < 1.0,
            "Riichi identity mismatch: recon={:.2} vs ev={:.2}",
            r_recon,
            res_r.riichi_ev
        );
        assert!(
            (d_recon - res_r.dama_ev).abs() < 1.0,
            "Dama identity mismatch: recon={:.2} vs ev={:.2}",
            d_recon,
            res_r.dama_ev
        );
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
            dec.riichi_ev > dec.dama_ev + 30.0,
            "riichi={:.1}, dama={:.1}",
            dec.riichi_ev,
            dec.dama_ev
        );
        assert!(
            dec.riichi_ev > dec.pure_dama_ev + 400.0,
            "riichi={:.1}, pure_dama={:.1}",
            dec.riichi_ev,
            dec.pure_dama_ev
        );
        // On turn 17 (last draw, 4-out kanchan), forfeiting the 1,000-pt Riichi stick makes
        // immediate Riichi negative net EV, so staying Dama beats Riichi!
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
        assert!(
            !dec_last.recommend_riichi && dec_last.riichi_ev < 0.0,
            "turn-17 weak kanchan should favor Dama due to 1000pt stick: riichi={:.1}, dama={:.1}",
            dec_last.riichi_ev,
            dec_last.dama_ev
        );
    }

    #[test]
    fn test_sanma_kita_root_future_and_wait_weights() {
        let mut rules_3p = Rules::mahjong_soul();
        rules_3p.sanma = true;
        rules_3p.sanma_kita = true;
        let opts_r = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        };

        // 1. Standard 3P hand holding North (4z): Kita candidate beats discarding 4z!
        let h14_north = HandCounts::from_mpsz("111m345p678p234s5s4z").unwrap();
        let res = analyze_discards_with_kita(
            &h14_north,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &rules_3p,
            &opts_r,
            None,
        );
        let kc = res.kita_candidate.as_ref().expect("kita candidate present");
        let disc_4z = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == TILE_NORTH as u8)
            .unwrap();
        assert!(kc.ev_computed);
        assert!(
            kc.expected_score > disc_4z.expected_score + 500.0,
            "Kita ({:.1}) should strongly beat discarding 4z ({:.1})",
            kc.expected_score,
            disc_4z.expected_score
        );

        // 2. Kokushi tenpai needing 4z: keeping 4z (discarding 5p) beats calling Kita!
        let h14_kok = HandCounts::from_mpsz("19m19p19s1234567z5p").unwrap();
        let res_kok = analyze_discards_with_kita(
            &h14_kok,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &rules_3p,
            &opts_r,
            None,
        );
        let kc_kok = res_kok.kita_candidate.as_ref().unwrap();
        let disc_5p = res_kok
            .candidates
            .iter()
            .find(|c| c.discard.kind == 13)
            .unwrap();
        assert!(
            disc_5p.expected_score > kc_kok.expected_score,
            "Keeping 4z for Kokushi ({:.1}) should beat calling Kita ({:.1})",
            disc_5p.expected_score,
            kc_kok.expected_score
        );

        // 3. Future Kita recursion raises 1-shanten EV compared to sanma_kita = false
        let h14_no_north = HandCounts::from_mpsz("111m345p678p23s68s9m").unwrap();
        let mut rules_nokita = rules_3p;
        rules_nokita.sanma_kita = false;
        let res_with = analyze_discards_with_kita(
            &h14_no_north,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &rules_3p,
            &opts_r,
            None,
        );
        let res_without = analyze_discards_with_kita(
            &h14_no_north,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &rules_nokita,
            &opts_r,
            None,
        );
        assert!(
            res_with.best_ev > res_without.best_ev + 100.0,
            "Future Kita draws should boost EV: with={:.1}, without={:.1}",
            res_with.best_ev,
            res_without.best_ev
        );

        // 4. Houou wait-type Ron weighting: guest-wind/terminal shanpon beats inner-5 kanchan on win_prob
        let h_term = HandCounts::from_mpsz("123m456p789s11s33z").unwrap(); // 1s + West shanpon (4 outs)
        let h_mid = HandCounts::from_mpsz("123m456p789s46s88p").unwrap(); // 5s kanchan (4 outs)
        let rules_4p = Rules::mahjong_soul();
        let d_term =
            evaluate_riichi_decision(&h_term, &[33], &[0; NUM_TILES], 0, 0, 6, &rules_4p, &opts_r);
        let d_mid =
            evaluate_riichi_decision(&h_mid, &[33], &[0; NUM_TILES], 0, 0, 6, &rules_4p, &opts_r);
        assert!(
            d_term.riichi_win_prob > d_mid.riichi_win_prob + 0.05,
            "1s/West shanpon ({:.3}) should have higher weighted Ron win_prob than 5s kanchan ({:.3})",
            d_term.riichi_win_prob,
            d_mid.riichi_win_prob
        );
    }

    #[test]
    fn test_realistic_4p_oya_ko_seat_adjustments() {
        crate::shanten::init_tables();
        let mut oya_rules = Rules::mahjong_soul();
        oya_rules.seat_wind = crate::rules::Wind::East;
        let mut ko_rules = Rules::mahjong_soul();
        ko_rules.seat_wind = crate::rules::Wind::South;

        // Weighted mean preservation: 0.25 * Oya + 0.75 * Ko == baseline
        let k_oya = effective_realistic_k_riichi(DEFAULT_REALISTIC_K_RIICHI, &oya_rules, true);
        let k_ko = effective_realistic_k_riichi(DEFAULT_REALISTIC_K_RIICHI, &ko_rules, true);
        assert!((k_oya - 1.90).abs() < 1e-9, "k_oya={k_oya}");
        assert!((k_ko - 2.30).abs() < 1e-9, "k_ko={k_ko}");
        assert!((0.25 * k_oya + 0.75 * k_ko - DEFAULT_REALISTIC_K_RIICHI).abs() < 1e-9);

        let cut_oya = effective_cutoff_hazard(10, &oya_rules, true);
        let cut_ko = effective_cutoff_hazard(10, &ko_rules, true);
        let cut_base = houou_opponent_cutoff_hazard(10);
        assert!(cut_oya < cut_base && cut_ko > cut_base);
        assert!((0.25 * cut_oya + 0.75 * cut_ko - cut_base).abs() < 1e-9);

        // 3P Sanma remains seat-agnostic (1.80 for both Oya and Ko)
        let mut oya_3p = oya_rules;
        oya_3p.sanma = true;
        let mut ko_3p = ko_rules;
        ko_3p.sanma = true;
        assert!(
            (effective_realistic_k_riichi(DEFAULT_REALISTIC_K_RIICHI, &oya_3p, true) - 1.80).abs()
                < 1e-9
        );
        assert!(
            (effective_realistic_k_riichi(DEFAULT_REALISTIC_K_RIICHI, &ko_3p, true) - 1.80).abs()
                < 1e-9
        );

        // High-value Oya Dama hand: enabling seat adjustments lowers Oya Riichi advantage vs. Dama
        let hand13 = HandCounts::from_mpsz("234m234p067s67p55s").unwrap(); // Oya Pinfu Tanyao Aka1 + dora
        let opts_on = EvOptions {
            ev_model: EvModel::Realistic4p,
            realistic_seat_adjustments: true,
            ..Default::default()
        };
        let opts_off = EvOptions {
            realistic_seat_adjustments: false,
            ..opts_on
        };
        let rd_on = evaluate_riichi_decision(
            &hand13,
            &[21],
            &[0; NUM_TILES],
            0,
            0,
            7,
            &oya_rules,
            &opts_on,
        );
        let rd_off = evaluate_riichi_decision(
            &hand13,
            &[21],
            &[0; NUM_TILES],
            0,
            0,
            7,
            &oya_rules,
            &opts_off,
        );
        assert!(
            rd_on.ev_diff < rd_off.ev_diff - 50.0,
            "Oya seat adjustment should narrow Riichi advantage vs Dama: on={:.1}, off={:.1}",
            rd_on.ev_diff,
            rd_off.ev_diff
        );
    }

    #[test]
    fn test_ankan_root_ev_and_riichi_okurikan() {
        crate::shanten::init_tables();
        let rules = Rules::mahjong_soul();
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..Default::default()
        };

        // 1. Tenpai hand with an isolated quad of 1m: 1111m 234p 567s 23p 88s (tenpai on 1p/4p)
        //    Calling Ankan on 1m preserves 0-shanten, adds +32 fu, Rinshan chance, +1 Kandora +1 Kan-uradora
        let h14 = HandCounts::from_mpsz("1111m22334p56788s").unwrap();
        let res = analyze_discards_full(
            &h14,
            &[8], // 9m indicator -> 1m is dora (4 copies!)
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &[],
            &rules,
            &opts,
            None,
        );
        assert_eq!(res.ankan_candidates.len(), 1);
        let kan = &res.ankan_candidates[0];
        assert_eq!(kan.tile.kind, 0); // 1m
        assert_eq!(kan.shanten, 0);
        assert!(kan.ev_computed);
        let disc_1m = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 0)
            .expect("1m discard exists");
        assert!(
            kan.expected_score > disc_1m.expected_score,
            "Ankan EV ({:.1}) should beat discarding 1m ({:.1})",
            kan.expected_score,
            disc_1m.expected_score
        );

        // Disabling `rules.ankan` suppresses ankan_candidates
        let mut rules_no_kan = rules;
        rules_no_kan.ankan = false;
        let res_off = analyze_discards_full(
            &h14,
            &[8],
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &[],
            &rules_no_kan,
            &opts,
            None,
        );
        assert!(res_off.ankan_candidates.is_empty());

        // 2. Riichi Okuri-kan decision: drawing 4th 1m while Riichi-locked on 111m 234p 567s 23p 88s
        let closed13 = HandCounts::from_mpsz("111m22334p56788s").unwrap();
        let dec = evaluate_riichi_ankan_decision(
            &closed13,
            0,
            false,
            &[17], // 9p indicator
            &[0; NUM_TILES],
            0,
            0,
            8,
            0,
            &[],
            &rules,
            &opts,
        );
        assert!(dec.can_ankan);
        assert!(dec.recommend_ankan);
        assert!(
            dec.ankan_ev > dec.tsumogiri_ev,
            "Riichi Okuri-kan EV ({:.1}) should beat Tsumogiri EV ({:.1})",
            dec.ankan_ev,
            dec.tsumogiri_ev
        );
    }

    #[test]
    fn test_realistic_future_tenpai_dama_and_exact_avg_win_score() {
        crate::shanten::init_tables();
        let rules = Rules::mahjong_soul();
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..Default::default()
        };

        // 1-shanten Chinitsu hand on late Turn 16 (2 draws left: reach tenpai on T17 -> 1 draw left).
        // Reaching tenpai on Turn 17 with 6-han Chinitsu (12,000 pts) favors Dama (k_dama=3.0, 0 stick)
        // strongly over Riichi (k_riichi=2.2, -1,000 stick), so EV must stay solidly positive
        // and avg_win_score must reflect the true Dama win score (~12,000+, not inflated by +1,000 stick).
        let h14_chin = HandCounts::from_mpsz("12345678m11m45m99p").unwrap();
        let res = analyze_discards(
            &h14_chin,
            &[31], // White dragon indicator -> Green dragon dora (no extra dora)
            &[0; NUM_TILES],
            0,
            0,
            16,
            &rules,
            &opts,
            None,
        );
        let best = &res.candidates[0];
        assert!(best.ev_computed);
        assert!(
            best.expected_score > 100.0,
            "Late-turn 1-shanten Chinitsu should retain positive future-tenpai Dama EV, got {:.1}",
            best.expected_score
        );
        assert!(
            best.avg_win_score > 6000.0 && best.avg_win_score < 25000.0,
            "avg_win_score should not be distorted by non-existent Riichi sticks: {:.1}",
            best.avg_win_score
        );

        // Late Turn 16 1-shanten yakuless/cheap hand: previously clamped future tenpai to 0 EV
        // because Turn-17 Riichi has negative net EV; with future-tenpai Dama (Menzen Tsumo / Houtei),
        // EV is strictly positive.
        let h14_cheap = HandCounts::from_mpsz("123m456p78s13s88p2z9m").unwrap();
        let res_cheap = analyze_discards(
            &h14_cheap,
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            16,
            &rules,
            &opts,
            None,
        );
        let best_cheap = &res_cheap.candidates[0];
        assert!(
            best_cheap.expected_score > 5.0,
            "Late-turn 1-shanten hand should capture positive Turn-17 Dama EV instead of clamping to 0: {:.2}",
            best_cheap.expected_score
        );
    }

    #[test]
    fn test_deep_tegawari_tenpai_cache_and_flush_upgrade() {
        crate::shanten::init_tables();
        let rules = Rules::mahjong_soul();
        let h14_flushy = HandCounts::from_mpsz("1234568m23457p56s").unwrap();
        let opts_off = EvOptions {
            ev_model: EvModel::Realistic4p,
            max_ev_shanten: 2,
            allow_tegawari: false,
            ..Default::default()
        };
        let opts_deep = EvOptions {
            allow_tegawari: true,
            ..opts_off.clone()
        };
        let res_off = analyze_discards(
            &h14_flushy,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            &rules,
            &opts_off,
            None,
        );
        let res_deep = analyze_discards(
            &h14_flushy,
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            &rules,
            &opts_deep,
            None,
        );
        assert!(
            res_deep.best_ev >= res_off.best_ev,
            "Deep Tegawari EV ({:.1}) should be >= standard EV ({:.1})",
            res_deep.best_ev,
            res_off.best_ev
        );
        assert!(!res_deep.truncated);
    }

    #[test]
    fn test_explain_discard_yaku_accuracy_and_sorting() {
        crate::shanten::init_tables();
        let rules = Rules::mahjong_soul();
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..Default::default()
        };

        // 1. User-reported hand: 1123456p 2405789s (cutting 5s vs 2s)
        let h14 = HandCounts::from_mpsz("1123456p2405789s").unwrap();
        let ana = analyze_discards(&h14, &[0], &[0; NUM_TILES], 0, 0, 5, &rules, &opts, None);
        let c_5s = ana
            .candidates
            .iter()
            .find(|c| c.discard.kind == 22 && !c.discard.is_red)
            .unwrap();
        let c_2s = ana
            .candidates
            .iter()
            .find(|c| c.discard.kind == 19)
            .unwrap();

        let exp_5s = explain_discard_yaku(
            &h14,
            ExplainActionKind::Discard,
            Tile::normal(22),
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &[],
            None,
            &rules,
            &opts,
        );
        let exp_2s = explain_discard_yaku(
            &h14,
            ExplainActionKind::Discard,
            Tile::normal(19),
            &[0],
            &[0; NUM_TILES],
            0,
            0,
            5,
            0,
            &[],
            None,
            &rules,
            &opts,
        );

        // Win prob and avg win score from exact forward propagation must closely match analyze_discards
        assert!(
            (exp_5s.win_prob - c_5s.win_prob).abs() < 0.015,
            "5s win_prob mismatch: explain={:.4} vs ana={:.4}",
            exp_5s.win_prob,
            c_5s.win_prob
        );
        assert!(
            (exp_5s.avg_win_score - c_5s.avg_win_score).abs() < 250.0,
            "5s avg_win mismatch: explain={:.1} vs ana={:.1}",
            exp_5s.avg_win_score,
            c_5s.avg_win_score
        );
        assert!(
            (exp_2s.win_prob - c_2s.win_prob).abs() < 0.015,
            "2s win_prob mismatch: explain={:.4} vs ana={:.4}",
            exp_2s.win_prob,
            c_2s.win_prob
        );

        // Yaku list must be sorted strictly descending by conditional probability
        for pair in exp_5s.yaku.windows(2) {
            assert!(
                pair[0].prob >= pair[1].prob - 1e-9,
                "yaku not sorted descending: {:?} vs {:?}",
                pair[0],
                pair[1]
            );
        }
        assert!(exp_5s.avg_akadora > 0.5, "5s keeps red 0s");
        assert!(
            exp_5s
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::Pinfu && y.prob > 0.2),
            "expected Pinfu in 5s breakdown: {:?}",
            exp_5s.yaku
        );

        // 2. Tenpai Immediate Riichi (`force_dama: Some(false)`) vs Dynamic Dama Tegawari (`force_dama: Some(true)`)
        let h14_tenpai = HandCounts::from_mpsz("234m345p456s67m55s1z").unwrap();
        let exp_riichi = explain_discard_yaku(
            &h14_tenpai,
            ExplainActionKind::Discard,
            Tile::normal(27),
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &[],
            Some(false),
            &rules,
            &opts,
        );
        assert!(
            exp_riichi
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::Riichi && y.prob > 0.99),
            "Immediate Riichi breakdown should show 100% Riichi: {:?}",
            exp_riichi.yaku
        );
        // Direct Immediate Riichi (234m345p456s67m55s) is 100% locked on 5m-8m (kinds 4 and 7) with 8 outs
        assert!((exp_riichi.tenpai_prob - 1.0).abs() < 1e-9);
        assert_eq!(exp_riichi.waits.len(), 1);
        assert_eq!(exp_riichi.waits[0].waits, vec![4, 7]);
        assert!((exp_riichi.waits[0].prob - 1.0).abs() < 1e-9);
        assert!((exp_riichi.waits[0].avg_remaining - 8.0).abs() < 1e-9);
        assert!((exp_riichi.avg_wait_outs - 8.0).abs() < 1e-9);

        // Dynamic Dama Tegawari on Turn-13 66m0567p2333789s1s cutting 5p:
        // must match `evaluate_riichi_decision` dama_win_prob & gross dama_avg_win_score AND discover upgraded waits
        let h14_dama_teg = HandCounts::from_mpsz("66m0567p2333789s1s").unwrap();
        let h13_dama_teg = HandCounts::from_mpsz("66m067p12333789s").unwrap();
        let mut rules_s = Rules::mahjong_soul();
        rules_s.round_wind = crate::rules::Wind::South;
        let rd_teg = evaluate_riichi_decision(
            &h13_dama_teg,
            &[17],
            &[0; NUM_TILES],
            0,
            1u64 << 13,
            13,
            &rules_s,
            &opts,
        );
        let exp_dama_teg = explain_discard_yaku(
            &h14_dama_teg,
            ExplainActionKind::Discard,
            Tile::normal(13), // normal 5p
            &[17],
            &[0; NUM_TILES],
            0,
            0,
            13,
            0,
            &[],
            Some(true),
            &rules_s,
            &opts,
        );
        assert!(
            (exp_dama_teg.win_prob - rd_teg.dama_win_prob).abs() < 0.005,
            "Dynamic Dama win_prob mismatch: explain={:.4} vs rd={:.4}",
            exp_dama_teg.win_prob,
            rd_teg.dama_win_prob
        );
        assert!(
            (exp_dama_teg.avg_win_score - rd_teg.dama_avg_win_score).abs() < 150.0,
            "Dynamic Dama gross avg_win mismatch: explain={:.1} vs rd={:.1}",
            exp_dama_teg.avg_win_score,
            rd_teg.dama_avg_win_score
        );
        assert!(
            (exp_dama_teg.tenpai_prob - 1.0).abs() < 1e-6,
            "Dynamic Dama tenpai_prob should conserve total mass = 1.0: {:.6}",
            exp_dama_teg.tenpai_prob
        );
        assert!(
            exp_dama_teg.waits.len() > 1,
            "Dynamic Dama tegawari should surface upgraded waits beyond initial 6m/3s: {:?}",
            exp_dama_teg.waits
        );
        assert!(
            exp_dama_teg.avg_wait_outs > 3.1,
            "Dynamic Dama tegawari avg_wait_outs should exceed initial 3-out shanpon: {:.2}",
            exp_dama_teg.avg_wait_outs
        );

        // Pure Dama (never Riichi, still allows free tegawari) on the same Turn-13 hand
        let exp_pure_dama = explain_discard_yaku_with_pure_dama(
            &h14_dama_teg,
            ExplainActionKind::Discard,
            Tile::normal(13), // normal 5p
            &[17],
            &[0; NUM_TILES],
            0,
            0,
            13,
            0,
            &[],
            Some(true),
            true,
            &rules_s,
            &opts,
        );
        assert!(
            rd_teg.pure_dama_ev <= rd_teg.dama_ev + 1e-6,
            "Pure Dama EV must not exceed optimal Dama EV: pure={:.1} vs opt={:.1}",
            rd_teg.pure_dama_ev,
            rd_teg.dama_ev
        );
        assert!(
            (exp_pure_dama.win_prob - rd_teg.pure_dama_win_prob).abs() < 0.005,
            "Pure Dama win_prob mismatch: explain={:.4} vs rd={:.4}",
            exp_pure_dama.win_prob,
            rd_teg.pure_dama_win_prob
        );
        assert!(
            (exp_pure_dama.avg_win_score - rd_teg.pure_dama_avg_win_score).abs() < 150.0,
            "Pure Dama avg_win mismatch: explain={:.1} vs rd={:.1}",
            exp_pure_dama.avg_win_score,
            rd_teg.pure_dama_avg_win_score
        );
        assert!(
            (exp_pure_dama.tenpai_prob - 1.0).abs() < 1e-6,
            "Pure Dama tenpai_prob should conserve total mass = 1.0: {:.6}",
            exp_pure_dama.tenpai_prob
        );
        assert!(
            !exp_pure_dama
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::Riichi || y.yaku == Yaku::Ippatsu),
            "Pure Dama must never include Riichi or Ippatsu: {:?}",
            exp_pure_dama.yaku
        );
        assert!(
            exp_pure_dama.avg_uradora.abs() < 1e-9,
            "Pure Dama must have 0 uradora: {}",
            exp_pure_dama.avg_uradora
        );
        assert!(
            exp_pure_dama.waits.len() > 1,
            "Pure Dama should still capture free tegawari upgrades: {:?}",
            exp_pure_dama.waits
        );

        // Early-turn (rem > 6) bad-Dama hand (yaku-less ryanmen with dealer East pair 11z):
        // Immediate Riichi dominates, Pure Dama avoids next-turn tsumogiri-Riichi inflation,
        // and matches `explain_discard_yaku_with_pure_dama`
        let h14_early_bad = HandCounts::from_mpsz("123m456p789s56m112z").unwrap();
        let h13_early_bad = HandCounts::from_mpsz("123m456p789s56m11z").unwrap();
        let rd_early = evaluate_riichi_decision(
            &h13_early_bad,
            &[30],
            &[0; NUM_TILES],
            0,
            1u64 << 28,
            6,
            &rules_s,
            &opts,
        );
        let exp_early_pure = explain_discard_yaku_with_pure_dama(
            &h14_early_bad,
            ExplainActionKind::Discard,
            Tile::normal(28), // 2z
            &[30],
            &[0; NUM_TILES],
            0,
            0,
            6,
            0,
            &[],
            Some(true),
            true,
            &rules_s,
            &opts,
        );
        assert!(rd_early.recommend_riichi);
        assert!(
            rd_early.pure_dama_ev < rd_early.dama_ev - 500.0,
            "Early yaku-less bad Dama: Pure Dama ({:.1}) should be far below optimal Dama ({:.1})",
            rd_early.pure_dama_ev,
            rd_early.dama_ev
        );
        assert!(
            (exp_early_pure.win_prob - rd_early.pure_dama_win_prob).abs() < 0.005,
            "Early Pure Dama win_prob mismatch: explain={:.4} vs rd={:.4}",
            exp_early_pure.win_prob,
            rd_early.pure_dama_win_prob
        );
        assert!(
            (exp_early_pure.avg_win_score - rd_early.pure_dama_avg_win_score).abs() < 150.0,
            "Early Pure Dama avg_win mismatch: explain={:.1} vs rd={:.1}",
            exp_early_pure.avg_win_score,
            rd_early.pure_dama_avg_win_score
        );
        assert!((exp_early_pure.tenpai_prob - 1.0).abs() < 1e-6);
        assert!(!exp_early_pure.yaku.iter().any(|y| y.yaku == Yaku::Riichi));

        // Early-turn (rem = 8 > 6) Haneman tanki (999m1406p340s5552z cutting 1p):
        // Optimal Dama must ALWAYS dominate Pure Dama (dama_ev >= pure_dama_ev) and beat Riichi
        let h14_haneman_dama = HandCounts::from_mpsz("999m1406p340s5552z").unwrap();
        let h13_haneman_dama = HandCounts::from_mpsz("999m406p340s5552z").unwrap();
        let rd_haneman = evaluate_riichi_decision(
            &h13_haneman_dama,
            &[7], // 8m -> 9m dora
            &[0; NUM_TILES],
            0,
            1u64 << 9,
            10,
            &rules_s,
            &opts,
        );
        assert!(
            !rd_haneman.recommend_riichi,
            "Turn-10 Haneman tanki should prefer Dama over Riichi: dama={:.1} vs riichi={:.1}",
            rd_haneman.dama_ev,
            rd_haneman.riichi_ev
        );
        assert!(
            rd_haneman.dama_ev >= rd_haneman.pure_dama_ev - 1e-6,
            "Optimal Dama must always dominate Pure Dama at rem > 6: opt={:.1} vs pure={:.1}",
            rd_haneman.dama_ev,
            rd_haneman.pure_dama_ev
        );
        assert!(
            rd_haneman.pure_dama_ev > rd_haneman.riichi_ev + 1500.0,
            "Pure Dama should crush Riichi on Turn-10 Haneman tanki: pure={:.1} vs riichi={:.1}",
            rd_haneman.pure_dama_ev,
            rd_haneman.riichi_ev
        );
        let exp_haneman_opt = explain_discard_yaku_with_pure_dama(
            &h14_haneman_dama,
            ExplainActionKind::Discard,
            Tile::normal(9), // 1p
            &[7],
            &[0; NUM_TILES],
            0,
            0,
            10,
            0,
            &[],
            Some(true),
            false,
            &rules_s,
            &opts,
        );
        assert!(
            (exp_haneman_opt.win_prob - rd_haneman.dama_win_prob).abs() < 0.005,
            "Haneman Optimal Dama win_prob mismatch: explain={:.4} vs rd={:.4}",
            exp_haneman_opt.win_prob,
            rd_haneman.dama_win_prob
        );
        assert!(
            (exp_haneman_opt.avg_win_score - rd_haneman.dama_avg_win_score).abs() < 150.0,
            "Haneman Optimal Dama avg_win mismatch: explain={:.1} vs rd={:.1}",
            exp_haneman_opt.avg_win_score,
            rd_haneman.dama_avg_win_score
        );

        // Late-turn (Turn 14) Haneman tanki (999m1406p340s5552z cutting 1p):
        // True non-Yakuman Pure Dama: Optimal Dama never Riichis (0 stick cost, matches Pure Dama)
        let rd_haneman_t14 = evaluate_riichi_decision(
            &h13_haneman_dama,
            &[7],
            &[0; NUM_TILES],
            0,
            1u64 << 9,
            14,
            &rules_s,
            &opts,
        );
        assert!(!rd_haneman_t14.recommend_riichi);
        assert!(
            rd_haneman_t14.dama_stick_cost < 1e-6,
            "Turn-14 Haneman tanki should never Riichi in Dama: stick_cost={:.2}",
            rd_haneman_t14.dama_stick_cost
        );
        assert!(
            (rd_haneman_t14.dama_ev - rd_haneman_t14.pure_dama_ev).abs() < 1e-4,
            "Turn-14 Haneman Optimal Dama should equal Pure Dama: opt={:.2} vs pure={:.2}",
            rd_haneman_t14.dama_ev,
            rd_haneman_t14.pure_dama_ev
        );
        let exp_haneman_t14 = explain_discard_yaku_with_pure_dama(
            &h14_haneman_dama,
            ExplainActionKind::Discard,
            Tile::normal(9),
            &[7],
            &[0; NUM_TILES],
            0,
            0,
            14,
            0,
            &[],
            Some(true),
            false,
            &rules_s,
            &opts,
        );
        assert!(!exp_haneman_t14.yaku.iter().any(|y| y.yaku == Yaku::Riichi));

        // Turn-12 Suuankou Tanki Yakuman (222555m888p333s12z cutting 1z):
        // Pure Dama strictly dominates Riichi with 0 stick cost and 0% Riichi
        let h14_suuankou = HandCounts::from_mpsz("222555m888p333s12z").unwrap();
        let h13_suuankou = HandCounts::from_mpsz("222555m888p333s2z").unwrap();
        let rd_suuankou = evaluate_riichi_decision(
            &h13_suuankou,
            &[8], // 9m -> 1m dora
            &[0; NUM_TILES],
            0,
            1u64 << 27,
            12,
            &rules_s,
            &opts,
        );
        assert!(!rd_suuankou.recommend_riichi);
        assert!(rd_suuankou.dama_stick_cost < 1e-6);
        assert!((rd_suuankou.dama_ev - rd_suuankou.pure_dama_ev).abs() < 1e-4);
        assert!(rd_suuankou.pure_dama_ev > rd_suuankou.riichi_ev + 5000.0);
        let exp_suuankou = explain_discard_yaku_with_pure_dama(
            &h14_suuankou,
            ExplainActionKind::Discard,
            Tile::normal(27), // 1z
            &[8],
            &[0; NUM_TILES],
            0,
            0,
            12,
            0,
            &[],
            Some(true),
            false,
            &rules_s,
            &opts,
        );
        assert!(!exp_suuankou.yaku.iter().any(|y| y.yaku == Yaku::Riichi));

        // 1-shanten / tegawari hand (1123456p2405789s cutting 5s): tenpai_prob matches analyzer
        // and wait list is sorted descending by conditional probability
        assert!(
            (exp_5s.tenpai_prob - c_5s.tenpai_prob).abs() < 0.015,
            "5s tenpai_prob mismatch: explain={:.4} vs ana={:.4}",
            exp_5s.tenpai_prob,
            c_5s.tenpai_prob
        );
        assert!(
            !exp_5s.waits.is_empty(),
            "5s breakdown should report likely tenpai waits"
        );
        assert!(exp_5s.avg_wait_outs > 2.0);
        for pair in exp_5s.waits.windows(2) {
            assert!(
                pair[0].prob >= pair[1].prob - 1e-9,
                "waits not sorted descending: {:?} vs {:?}",
                pair[0],
                pair[1]
            );
        }

        // Last-turn tenpai reach (turn 17 -> prev_rem == 0, 0 draws left to win): still reports tenpai waits
        let exp_last_turn = explain_discard_yaku(
            &h14,
            ExplainActionKind::Discard,
            Tile::normal(22), // 5s
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            17,
            0,
            &[],
            None,
            &rules,
            &opts,
        );
        assert!(
            exp_last_turn.tenpai_prob > 0.0 && !exp_last_turn.waits.is_empty(),
            "Turn-17 tenpai reach should still populate tenpai waits even with 0 win draws left: {:?}",
            exp_last_turn
        );
    }

    #[test]
    fn test_double_riichi_disqualified_after_turn1_kita_or_ankan() {
        let mut rules_3p = Rules::mahjong_soul();
        rules_3p.sanma = true;
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            ..EvOptions::default()
        };

        // Turn 1 tenpai hand (no prior calls): cutting 1z qualifies for Double Riichi
        let h14_3p = HandCounts::from_mpsz("111m345p456s67p55s1z").unwrap();
        let exp_clean = explain_discard_yaku(
            &h14_3p,
            ExplainActionKind::Discard,
            Tile::normal(27),
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            1,
            0,
            &[],
            Some(false),
            &rules_3p,
            &opts,
        );
        assert!(
            exp_clean
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::DoubleRiichi && y.prob > 0.99),
            "clean Turn-1 Riichi must award Double Riichi: {:?}",
            exp_clean.yaku
        );

        // Turn 1 after a 3P Kita (kita_dora = 1): Double Riichi MUST be disqualified -> regular Riichi
        let exp_after_kita = explain_discard_yaku(
            &h14_3p,
            ExplainActionKind::Discard,
            Tile::normal(27),
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            1,
            1,
            &[],
            Some(false),
            &rules_3p,
            &opts,
        );
        assert!(
            !exp_after_kita
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::DoubleRiichi),
            "Turn-1 Kita before Riichi must disqualify Double Riichi: {:?}",
            exp_after_kita.yaku
        );
        assert!(
            exp_after_kita
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::Riichi && y.prob > 0.99),
            "Turn-1 after Kita should still award regular Riichi: {:?}",
            exp_after_kita.yaku
        );

        // Turn 1 after an Ankan (ankans = [0]): Double Riichi MUST be disqualified -> regular Riichi
        let h11_after_kan = HandCounts::from_mpsz("345p456s67p55s1z").unwrap();
        let exp_after_ankan = explain_discard_yaku(
            &h11_after_kan,
            ExplainActionKind::Discard,
            Tile::normal(27),
            &[31],
            &[0; NUM_TILES],
            0,
            0,
            1,
            0,
            &[0],
            Some(false),
            &rules_3p,
            &opts,
        );
        assert!(
            !exp_after_ankan
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::DoubleRiichi),
            "Turn-1 Ankan before Riichi must disqualify Double Riichi: {:?}",
            exp_after_ankan.yaku
        );
        assert!(
            exp_after_ankan
                .yaku
                .iter()
                .any(|y| y.yaku == Yaku::Riichi && y.prob > 0.99),
            "Turn-1 after Ankan should still award regular Riichi: {:?}",
            exp_after_ankan.yaku
        );

        // Verify evaluate_riichi_decision_full EV matches the same Turn-1 Kita disqualification
        let h13_3p = HandCounts::from_mpsz("111m345p456s67p55s").unwrap();
        let mut vis_k = [0u8; NUM_TILES];
        vis_k[TILE_NORTH] = 1;
        let dec_t1_kita = evaluate_riichi_decision_full(
            &h13_3p,
            &[31],
            &vis_k,
            0,
            0,
            1,
            1,
            &[],
            &rules_3p,
            &opts,
        );
        let dec_t2_kita = evaluate_riichi_decision_full(
            &h13_3p,
            &[31],
            &vis_k,
            0,
            0,
            2,
            1,
            &[],
            &rules_3p,
            &opts,
        );
        // Without Daburi, Turn 1 +1 draw has similar Avg Win to Turn 2 (no +1 han Daburi jump!)
        assert!(
            (dec_t1_kita.riichi_avg_win_score - dec_t2_kita.riichi_avg_win_score).abs() < 400.0,
            "Turn-1 after Kita should not get Daburi +1 han boost: t1_avg={:.1} vs t2_avg={:.1}",
            dec_t1_kita.riichi_avg_win_score,
            dec_t2_kita.riichi_avg_win_score
        );
    }

    #[test]
    fn test_tegawari_budget_monotone_dominance_3z_beats_4s() {
        let rules = Rules::mahjong_soul();
        let h14 = HandCounts::from_mpsz("377m11346p44789s3z").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[27] = 1; // dora ind 1z
        vis[30] = 1; // 4z
        vis[32] = 1; // 6z
        vis[31] = 1; // 5z
        vis[33] = 1; // 7z
        let river_mask = (1u64 << 30) | (1u64 << 32) | (1u64 << 31) | (1u64 << 33);

        for (label, improve_1sh, allow_teg) in [
            ("default_web (improve_1sh=true, deep=false)", true, false),
            ("deep_tegawari (improve_1sh=true, deep=true)", true, true),
        ] {
            let opts = EvOptions {
                ev_model: EvModel::Realistic4p,
                improve_1shanten: improve_1sh,
                allow_tegawari: allow_teg,
                max_ev_shanten: 3,
                ..EvOptions::default()
            };
            let res = analyze_discards_full(
                &h14,
                &[27],
                &vis,
                0,
                river_mask,
                5,
                0,
                &[],
                &rules,
                &opts,
                None,
            );
            assert_eq!(
                res.candidates[0].discard.kind, 29,
                "{}: cutting guest wind 3z should be #1, got {:?}",
                label, res.candidates[0].discard
            );
            let c_3z = res
                .candidates
                .iter()
                .find(|c| c.discard.kind == 29)
                .unwrap();
            let c_4s = res
                .candidates
                .iter()
                .find(|c| c.discard.kind == 21)
                .unwrap();
            assert!(
                c_3z.expected_score > c_4s.expected_score + 40.0,
                "{}: cutting guest wind 3z ({:.1}) must clearly beat breaking pair 4s ({:.1})",
                label,
                c_3z.expected_score,
                c_4s.expected_score
            );
        }

        // Sibling 1-shanten 3-pair variant (14 tiles): cutting guest wind 3z must beat breaking 4s to 2-shanten
        let h14_1sh = HandCounts::from_mpsz("123m77m11p345p44s7s3z").unwrap();
        for allow_teg in [false, true] {
            let opts = EvOptions {
                ev_model: EvModel::Realistic4p,
                improve_1shanten: true,
                allow_tegawari: allow_teg,
                max_ev_shanten: 3,
                ..EvOptions::default()
            };
            let res = analyze_discards_full(
                &h14_1sh,
                &[27],
                &vis,
                0,
                river_mask,
                5,
                0,
                &[],
                &rules,
                &opts,
                None,
            );
            let c_3z = res
                .candidates
                .iter()
                .find(|c| c.discard.kind == 29)
                .unwrap();
            let c_4s = res
                .candidates
                .iter()
                .find(|c| c.discard.kind == 21)
                .unwrap();
            assert!(
                c_3z.expected_score > c_4s.expected_score,
                "1-shanten (deep={}): 3z ({:.1}) must beat 4s ({:.1})",
                allow_teg,
                c_3z.expected_score,
                c_4s.expected_score
            );
        }
    }
}
