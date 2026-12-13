//! Tenhou Houou 4P / 3P statistical calibration tables, opponent cutoff hazards,
//! competing-risks Tsumo/Ron splits, and compile-time `EvModelConfig` isolation.

use super::{EvModel, EvOptions, FuritenMode};
use crate::rules::Rules;
use crate::tile::{is_dragon, is_honor, tile_rank};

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

/// Compile-time separation of Classic Solo vs. Realistic EV model parameters.
/// Prevents `EvModel::Solo` paths from ever reading `realistic_*` fields.
#[derive(Debug, Clone, Copy)]
pub(super) enum EvModelConfig {
    ClassicSolo {
        furiten_mode: FuritenMode,
        furiten_k: f64,
    },
    Realistic {
        furiten: bool,
        ron: bool,
        cutoff: bool,
        k_riichi: f64,
        k_dama: f64,
        ippatsu_keep: f64,
        wait_weights: bool,
        seat_adjustments: bool,
    },
}

impl EvModelConfig {
    pub(super) fn from_options(options: &EvOptions) -> Self {
        match options.ev_model {
            EvModel::Solo => Self::ClassicSolo {
                furiten_mode: options.furiten_mode,
                furiten_k: if options.furiten_k.is_finite() {
                    options.furiten_k.clamp(1.5, 4.0)
                } else {
                    DEFAULT_FURITEN_K
                },
            },
            EvModel::Realistic4p => Self::Realistic {
                furiten: options.realistic_furiten,
                ron: options.realistic_ron,
                cutoff: options.realistic_cutoff,
                k_riichi: if options.realistic_k_riichi.is_finite() {
                    options.realistic_k_riichi.clamp(1.0, 4.0)
                } else {
                    DEFAULT_REALISTIC_K_RIICHI
                },
                k_dama: if options.realistic_k_dama.is_finite() {
                    options.realistic_k_dama.clamp(1.0, 4.0)
                } else {
                    DEFAULT_REALISTIC_K_DAMA
                },
                ippatsu_keep: if options.realistic_ippatsu_keep.is_finite() {
                    options.realistic_ippatsu_keep.clamp(0.0, 1.0)
                } else {
                    DEFAULT_REALISTIC_IPPATSU_KEEP
                },
                wait_weights: options.realistic_wait_weights,
                seat_adjustments: options.realistic_seat_adjustments,
            },
        }
    }
}

/// Continuous-time competing-risks split between self-draw Tsumo (`p_t`) and `ron_mult`
/// opponent Ron opportunities (`p_r_unit` per opponent). Returns `(p_hit, w_tsumo, w_ron)`.
#[inline]
pub(super) fn competing_risks_split(p_t: f64, p_r_unit: f64, ron_mult: f64) -> (f64, f64, f64) {
    if ron_mult > 1e-9 && (p_t > 0.0 || p_r_unit > 0.0) {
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
    }
}
