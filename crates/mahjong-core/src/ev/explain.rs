//! Exact DP-propagated winning-yaku and tenpai-wait breakdown explanations
//! (`explain_discard_yaku` and `explain_discard_yaku_with_pure_dama`).

use super::calibration::{competing_risks_split, furiten_penalty_ratio};
use super::dama_dp::{eval_dama_dp, MAX_DAMA_TEGAWARI_DEPTH};
use super::furiten::{
    advance_tegawari_budget, connected_tiles_mask, is_tenpai_furiten_with_melds,
    relevant_wait_mask, root_tegawari_budget, yaochuu_count,
};
use super::solver::EvSolver;
use super::{EvModel, EvOptions, TurnEval, ALL_TILES_MASK, MAX_TURNS_CAP};
use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_ankans, expected_score_with_unknown_indicators, pack_ankans, score_hand,
    WinContext, Yaku, ALL_YAKU, NUM_YAKU,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{kind_akadora_bit, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER, TILE_NORTH};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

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
        let is_yakuman = sc.yakuman_mult > 0;
        let exp_ura = if !is_yakuman && extra_ura_indicators > 0 {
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
        let exp_kandora = if !is_yakuman && extra_kandora_count > 0 {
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
        self.dora_sum += weight * ((sc.dora as f64) + exp_kandora);
        self.aka_sum += weight * (sc.akadora as f64);
        self.ura_sum += weight * exp_ura;
        self.kita_sum += weight * (sc.kita_dora as f64);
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
    allow_ippatsu: bool,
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
    let realistic_ron = solver.use_realistic_ron();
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
                solver.effective_wait_ron_weight(c)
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
                    is_chankan: false,
                    is_tenhou: false,
                    is_chiihou: false,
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
    let ippatsu_keep = solver.ippatsu_keep();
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

        let (p_hit, wt, wr) = competing_risks_split(p_t, p_r_unit, ron_mult);

        let p_j = surv * p_hit;
        total_wp_for_fur += p_j;
        if !use_dama && allow_ippatsu && j == 1 {
            tsumo_w[haitei_bit | 1] += p_j * wt * ippatsu_keep;
            tsumo_w[haitei_bit] += p_j * wt * (1.0 - ippatsu_keep);
            ron_w_arr[haitei_bit | 1] += p_j * wr * ippatsu_keep;
            ron_w_arr[haitei_bit] += p_j * wr * (1.0 - ippatsu_keep);
        } else {
            tsumo_w[haitei_bit] += p_j * wt;
            ron_w_arr[haitei_bit] += p_j * wr;
        }

        let turn_cutoff_surv = if use_cutoff {
            let table_turn = solver.max_turns.saturating_sub(rem) + j;
            1.0 - solver.cutoff_hazard(table_turn)
        } else {
            1.0
        };

        if can_kita_in_tenpai && j < rem {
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
                total_wp_for_fur += p_kita_j * p_rinshan;
                let rem_after = rem - j;
                if rem_after > 0 {
                    kita_cont_weights[rem_after] += p_kita_j * (1.0 - p_rinshan) * turn_cutoff_surv;
                }
            }
            surv *= p_not_hit * (1.0 - p_kita_cond) * turn_cutoff_surv;
        } else {
            surv *= (1.0 - p_hit) * turn_cutoff_surv;
        }

        if surv <= 1e-12 {
            break;
        }
    }

    let fur_scale = if !realistic_ron && is_furiten {
        let k_fur = if use_dama {
            solver.effective_k_dama()
        } else {
            solver.effective_k_riichi()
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
            solver.effective_wait_ron_weight(c)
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
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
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
                            is_chankan: false,
                            is_tenhou: false,
                            is_chiihou: false,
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
                    is_chankan: false,
                    is_tenhou: false,
                    is_chiihou: false,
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
                // Pass `branch_weight * w_cont` (not `scale * w_cont`) so furiten penalty is applied once
                // per tier, and `allow_ippatsu = false` because Kita cancels Ippatsu.
                accumulate_tenpai_yaku(
                    solver,
                    hand,
                    use_daburi,
                    false,
                    discarded_mask,
                    kita_dora + 1,
                    rem_after,
                    Some(use_dama),
                    branch_weight * w_cont,
                    acc,
                );
            }
        }
    }
}

/// Traces the exact optimal DP policy forward from a non-tenpai 13-tile hand to compute
/// exact conditional winning yaku probabilities `P(yaku | win)` matching `ev::solver`.
#[allow(clippy::too_many_arguments)]
fn propagate_dp_yaku(
    solver: &mut EvSolver<'_>,
    root_h13: HandCounts,
    root_sh: i8,
    root_budget: u8,
    root_mask: u64,
    root_kita: u8,
    start_rem: usize,
    skip_first_cutoff: bool,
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
            dmask & relevant_wait_mask(&hand.counts, sh, budget)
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
        let table_opp_surv = if use_cutoff {
            let table_turn = solver.max_turns.saturating_sub(rem) + 1;
            1.0 - solver.cutoff_hazard(table_turn)
        } else {
            1.0
        };
        let opp_surv = if skip_first_cutoff && rem == start_rem {
            1.0
        } else {
            table_opp_surv
        };
        if opp_surv <= 1e-12 {
            break;
        }

        let mut next_frontier: FxHashMap<(u128, u64), FrontierEntry> = FxHashMap::default();

        // Process Kita tiers 0..=4 in ascending order so same-turn Kita rerolls feed into `kita + 1`
        // at the same `rem` layer (without multiplying `opp_surv` twice!).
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
                let can_tegawari = ent.budget > 0 && (ent.shanten == 1 || ent.shanten == 2);
                if uk.total_count == 0 && !can_tegawari {
                    continue;
                }
                let inv_r = 1.0 / (total_unseen as f64);
                let step_scale = ent.mass * opp_surv * inv_r;
                let kita_step_scale = ent.mass * inv_r;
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
                let kita_eval = if kita_rem > 0 && prev_rem > 0 {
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

                let run_tegawari_here = ent.budget > 0 && (ent.shanten == 1 || ent.shanten == 2);
                let prune_tegawari = ent.shanten == 2 || (ent.shanten == 1 && ent.budget >= 2);
                let base_uk_total = if run_tegawari_here && prune_tegawari {
                    uk.total_count
                } else {
                    0
                };
                let base_dora_total = if run_tegawari_here && prune_tegawari {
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
                let base_max_suit = if run_tegawari_here && prune_tegawari {
                    max_suit_cnt(&ent.hand.counts)
                } else {
                    0
                };
                let base_yaochuu = if run_tegawari_here && prune_tegawari {
                    yaochuu_count(&ent.hand.counts)
                } else {
                    0
                };

                let mut eff_kind_mask = 0u64;
                let mut accounted_w = 0u32;
                let mut north_handled = false;

                // 1. Shanten-reducing effective draws (plus same-shanten tegawari / furiten-aware
                // refusal when `run_tegawari_here` is active, mirroring `eval_shanten_rec`).
                for ut in &uk.tiles {
                    let c = ut.kind as usize;
                    let rem_c = ut.remaining;
                    eff_kind_mask |= 1u64 << c;
                    accounted_w += rem_c as u32;
                    if c == TILE_NORTH {
                        north_handled = true;
                    }

                    let aka_bit = kind_akadora_bit(c);
                    let splits = solver.red_five_splits(&ent.hand, c, rem_c);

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
                        let mut best_child: Option<(HandCounts, i8, u8, u64)> = None;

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
                            let sh13 = shanten_with_melds(&h13.counts, solver.ankan_count);
                            if sh13 == target_sh {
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
                                    best_child = Some((h13, target_sh, next_budget, next_mask));
                                }
                            } else if run_tegawari_here && sh13 == ent.shanten {
                                if ent.shanten == 1 && ent.budget >= 2 && d != c {
                                    let (w13, _) = solver.wall_for_hand_with_kita(&h13, ent.kita);
                                    let uk13 =
                                        ukeire_with_melds(&h13.counts, &w13, solver.ankan_count);
                                    let dora13 = count_dora_for_with_ankans(
                                        &h13.counts,
                                        solver.locked_ankans_slice(),
                                        solver.dora_indicators,
                                        solver.rules.sanma,
                                        ent.kita,
                                    ) + h13.akadora_count();
                                    let suit13 = max_suit_cnt(&h13.counts);
                                    let yao13 = yaochuu_count(&h13.counts);
                                    if uk13.total_count < base_uk_total
                                        && dora13 <= base_dora_total
                                        && suit13 <= base_max_suit
                                        && yao13 >= base_yaochuu
                                    {
                                        continue;
                                    }
                                }
                                let next_mask = if track_fur {
                                    ent.discarded_mask | (1u64 << d)
                                } else {
                                    0
                                };
                                let same_budget = ent.budget - 1;
                                let e = lookup_eval(
                                    solver,
                                    &h13,
                                    ent.shanten,
                                    same_budget,
                                    ent.kita,
                                    next_mask,
                                    prev_rem,
                                );
                                let tie = TIE_BREAK_ORDER[d];
                                if best_child.is_none() || is_better(e, tie, best_eval, best_tie) {
                                    best_eval = e;
                                    best_tie = tie;
                                    best_child = Some((h13, ent.shanten, same_budget, next_mask));
                                }
                            }
                        }

                        let draw_mass = step_scale * (w as f64);
                        if c == TILE_NORTH {
                            if let Some(ke) = kita_eval {
                                if best_child.is_none()
                                    || ke.expected_score
                                        > best_eval.expected_score * (table_opp_surv as f32)
                                {
                                    let kita_mass = kita_step_scale * (w as f64);
                                    let kk = make_key(
                                        &ent.hand,
                                        ent.shanten,
                                        ent.budget,
                                        ent.kita + 1,
                                        ent.discarded_mask,
                                    );
                                    frontier
                                        .entry(kk)
                                        .and_modify(|x| x.mass += kita_mass)
                                        .or_insert(FrontierEntry {
                                            hand: ent.hand,
                                            shanten: ent.shanten,
                                            budget: ent.budget,
                                            kita: ent.kita + 1,
                                            discarded_mask: ent.discarded_mask,
                                            mass: kita_mass,
                                        });
                                    continue;
                                }
                            }
                        }

                        if let Some((child_h13, child_sh, child_budget, child_mask)) = best_child {
                            if child_sh <= 0 {
                                record_tenpai_hand(
                                    solver, &child_h13, child_mask, ent.kita, draw_mass, acc,
                                );
                                if prev_rem > 0 {
                                    accumulate_tenpai_yaku(
                                        solver, &child_h13, false, true, child_mask, ent.kita,
                                        prev_rem, None, draw_mass, acc,
                                    );
                                }
                            } else if prev_rem > 0 {
                                let ck = make_key(
                                    &child_h13,
                                    child_sh,
                                    child_budget,
                                    ent.kita,
                                    child_mask,
                                );
                                next_frontier
                                    .entry(ck)
                                    .and_modify(|x| x.mass += draw_mass)
                                    .or_insert(FrontierEntry {
                                        hand: child_h13,
                                        shanten: child_sh,
                                        budget: child_budget,
                                        kita: ent.kita,
                                        discarded_mask: child_mask,
                                        mass: draw_mass,
                                    });
                            }
                        }
                    }
                }

                // 2. Same-shanten tegawari draws on non-ukeire connected tiles (mirroring eval_hand_13)
                if run_tegawari_here {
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
                                        let yao13 = yaochuu_count(&h13.counts);
                                        let skip = if ent.shanten == 2 {
                                            uk13.total_count <= base_uk_total
                                                && dora13 <= base_dora_total
                                                && suit13 <= base_max_suit
                                                && yao13 >= base_yaochuu
                                        } else {
                                            uk13.total_count < base_uk_total
                                                && dora13 <= base_dora_total
                                                && suit13 <= base_max_suit
                                                && yao13 >= base_yaochuu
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
                                    if ke.expected_score
                                        > best_eval.expected_score * (table_opp_surv as f32)
                                    {
                                        let kita_mass = kita_step_scale * (w as f64);
                                        let kk = make_key(
                                            &ent.hand,
                                            ent.shanten,
                                            ent.budget,
                                            ent.kita + 1,
                                            ent.discarded_mask,
                                        );
                                        frontier
                                            .entry(kk)
                                            .and_modify(|x| x.mass += kita_mass)
                                            .or_insert(FrontierEntry {
                                                hand: ent.hand,
                                                shanten: ent.shanten,
                                                budget: ent.budget,
                                                kita: ent.kita + 1,
                                                discarded_mask: ent.discarded_mask,
                                                mass: kita_mass,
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
                        if ke.expected_score >= stay_eval.expected_score * (table_opp_surv as f32) {
                            let kita_mass = kita_step_scale * (kita_rem as f64);
                            let kk = make_key(
                                &ent.hand,
                                ent.shanten,
                                ent.budget,
                                ent.kita + 1,
                                ent.discarded_mask,
                            );
                            frontier
                                .entry(kk)
                                .and_modify(|x| x.mass += kita_mass)
                                .or_insert(FrontierEntry {
                                    hand: ent.hand,
                                    shanten: ent.shanten,
                                    budget: ent.budget,
                                    kita: ent.kita + 1,
                                    discarded_mask: ent.discarded_mask,
                                    mass: kita_mass,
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
#[allow(clippy::too_many_arguments)]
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

    let mut dama_cache: super::DamaCache = FxHashMap::default();
    let mut riichi_cache: super::TenpaiVecCache = FxHashMap::default();
    let mut static_dama_cache: super::TenpaiVecCache = FxHashMap::default();
    let _ = eval_dama_dp(
        solver,
        hand13,
        rem_draws,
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
    let realistic_ron = solver.use_realistic_ron();
    let use_wait_weights = solver.use_wait_weights();
    let unknown_d = solver.unknown_dama_indicators();

    let init_fur_h = if !realistic_ron && track_fur {
        rem_draws
    } else {
        0
    };
    // Key: (hand_key(depth | (kita << 3)), mask_key, fur_horizon) -> (hand, mask, depth, kita, fur_h, mass)
    type DamaFrontierVal = (HandCounts, u64, u8, u8, usize, f64);
    let mut frontier: FxHashMap<(u128, u64, u8), DamaFrontierVal> = FxHashMap::default();
    let init_mask_key = if track_fur { river_mask } else { 0 };
    frontier.insert(
        (
            hand13.to_u128_key((MAX_DAMA_TEGAWARI_DEPTH & 0x07) | ((kita_dora & 0x07) << 3)),
            init_mask_key,
            init_fur_h as u8,
        ),
        (
            hand13,
            river_mask,
            MAX_DAMA_TEGAWARI_DEPTH,
            kita_dora,
            init_fur_h,
            1.0,
        ),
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
        let mut next_frontier: FxHashMap<(u128, u64, u8), DamaFrontierVal> = FxHashMap::default();

        for (_, (hand, discarded_mask, depth, cur_kita, cur_fur_h, mass)) in frontier {
            if mass <= 1e-10 {
                continue;
            }
            let (wall, total_unseen) = solver.wall_for_hand_with_kita(&hand, cur_kita);
            if total_unseen == 0 {
                record_tenpai_hand(solver, &hand, discarded_mask, cur_kita, mass, acc);
                continue;
            }
            let inv_r = 1.0 / (total_unseen as f64);
            let mask_key = if track_fur { discarded_mask } else { 0 };
            let kita_tag = cur_kita & 0x07;
            let eff_fur_h = if !realistic_ron && track_fur {
                cur_fur_h.max(rem).min(MAX_TURNS_CAP)
            } else {
                0
            };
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
                            solver.effective_wait_ron_weight(c)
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
                                cur_kita,
                            );
                            let ctx_r = WinContext {
                                win_tile: c as u8,
                                is_tsumo: false,
                                is_riichi: false,
                                is_double_riichi: false,
                                is_ippatsu: false,
                                is_haitei,
                                is_rinshan: false,
                                is_chankan: false,
                                is_tenhou: false,
                                is_chiihou: false,
                                dora,
                                akadora: h14.akadora_count(),
                                uradora: 0,
                                kita_dora: cur_kita,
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
                        record_tenpai_hand(solver, &hand, discarded_mask, cur_kita, ron_mass, acc);
                        for (w_eff, win_counts, ctx_r) in valid_rons {
                            let mut win_wall = wall;
                            let wk = ctx_r.win_tile as usize;
                            win_wall[wk] = win_wall[wk].saturating_sub(1);
                            acc.record_win(
                                ron_mass * (w_eff / u_ron),
                                &win_counts,
                                &win_wall,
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
                    1.0 - (1.0 - p_step).powi(eff_fur_h.max(rem) as i32)
                };
                let k_val = solver.effective_k_dama();
                furiten_penalty_ratio(p_stay, k_val)
            } else {
                1.0
            };

            let (stay_ev, _, _) = eval_dama_dp(
                solver,
                hand,
                next_rem,
                eff_fur_h,
                discarded_mask,
                cur_kita,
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
                let splits = solver.red_five_splits(&hand, c, rem_c);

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
                        record_tenpai_hand(solver, &hand, discarded_mask, cur_kita, draw_p, acc);
                        let dora = count_dora_for_with_ankans(
                            &h14.counts,
                            solver.locked_ankans_slice(),
                            solver.dora_indicators,
                            solver.rules.sanma,
                            cur_kita,
                        );
                        let ctx = WinContext {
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
                            akadora: h14.akadora_count(),
                            uradora: 0,
                            kita_dora: cur_kita,
                            ankans: solver.locked_ankans,
                            ankan_count: solver.ankan_count,
                        };
                        let mut win_wall = wall;
                        win_wall[c] = win_wall[c].saturating_sub(1);
                        acc.record_win(
                            draw_p * dama_win_scale,
                            &h14.counts,
                            &win_wall,
                            &ctx,
                            solver.rules,
                            unknown_d,
                            0,
                        );
                        continue;
                    }

                    if next_rem == 0 {
                        record_tenpai_hand(solver, &hand, discarded_mask, cur_kita, draw_p, acc);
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
                    let mut chosen_fur_h = eff_fur_h;

                    if allow_riichi {
                        let self_r_key = (hand.to_u128_key(kita_tag), mask_key);
                        let r_self = riichi_cache.entry(self_r_key).or_insert_with(|| {
                            solver.eval_tenpai_riichi(&hand, false, discarded_mask, cur_kita)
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
                                    let rk = (h13.to_u128_key(kita_tag), next_mask_key);
                                    let rv = riichi_cache.entry(rk).or_insert_with(|| {
                                        solver.eval_tenpai_riichi(&h13, false, next_mask, cur_kita)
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
                                        next_rem,
                                        next_mask,
                                        cur_kita,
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
                                        chosen_fur_h = next_rem;
                                    }
                                } else {
                                    let sk = (h13.to_u128_key(kita_tag), next_mask_key);
                                    let sv = static_dama_cache.entry(sk).or_insert_with(|| {
                                        solver.eval_tenpai_dama_static(&h13, next_mask, cur_kita)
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

                    // 3P Kita extraction branch matching `eval_dama_dp`
                    if solver.rules.kita_enabled() && c == TILE_NORTH && cur_kita < 4 {
                        let next_kita = cur_kita + 1;
                        let next_kita_tag = next_kita & 0x07;
                        let (k_wall, k_unseen) = solver.wall_for_hand_with_kita(&hand, next_kita);
                        if k_unseen > 0 {
                            let inv_kr = 1.0 / (k_unseen as f64);
                            let uk_k = ukeire_with_melds(&hand.counts, &k_wall, solver.ankan_count);
                            let mut rin_wp = 0.0f64;
                            let mut rin_ev = 0.0f64;
                            let mut rin_wins: Vec<(f64, [u8; NUM_TILES], WinContext)> = Vec::new();
                            for ut in &uk_k.tiles {
                                let uc = ut.kind as usize;
                                let u_rem = ut.remaining;
                                let u_aka = kind_akadora_bit(uc);
                                let u_splits = solver.red_five_splits(&hand, uc, u_rem);
                                for &(uw, u_red) in &u_splits {
                                    if uw == 0 {
                                        continue;
                                    }
                                    let mut win_h = hand;
                                    win_h.counts[uc] += 1;
                                    if u_red {
                                        win_h.akadora |= u_aka;
                                    }
                                    let dora_k = count_dora_for_with_ankans(
                                        &win_h.counts,
                                        solver.locked_ankans_slice(),
                                        solver.dora_indicators,
                                        solver.rules.sanma,
                                        next_kita,
                                    );
                                    let ctx_k = WinContext {
                                        win_tile: uc as u8,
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
                                        akadora: win_h.akadora_count(),
                                        uradora: 0,
                                        kita_dora: next_kita,
                                        ankans: solver.locked_ankans,
                                        ankan_count: solver.ankan_count,
                                    };
                                    let mut win_wall = k_wall;
                                    win_wall[uc] = win_wall[uc].saturating_sub(1);
                                    if let Some(pts) = expected_score_with_unknown_indicators(
                                        &win_h.counts,
                                        &win_wall,
                                        &ctx_k,
                                        solver.rules,
                                        unknown_d,
                                    ) {
                                        let p_hit = (uw as f64) * inv_kr;
                                        rin_wp += p_hit;
                                        rin_ev += p_hit * (pts + solver.renchan_bonus());
                                        rin_wins.push((p_hit, win_h.counts, ctx_k));
                                    }
                                }
                            }
                            let p_miss = (1.0 - rin_wp).max(0.0);
                            let (mut cont_ev, _, _) = eval_dama_dp(
                                solver,
                                hand,
                                next_rem,
                                eff_fur_h,
                                discarded_mask,
                                next_kita,
                                allow_riichi,
                                depth,
                                &mut dama_cache,
                                &mut riichi_cache,
                                &mut static_dama_cache,
                            );
                            let mut cont_riichi = false;
                            if allow_riichi {
                                let rk = (hand.to_u128_key(next_kita_tag), mask_key);
                                let rv = riichi_cache.entry(rk).or_insert_with(|| {
                                    solver.eval_tenpai_riichi(
                                        &hand,
                                        false,
                                        discarded_mask,
                                        next_kita,
                                    )
                                });
                                let r_ev = rv[next_rem].expected_score as f64;
                                if r_ev > cont_ev {
                                    cont_ev = r_ev;
                                    cont_riichi = true;
                                }
                            }
                            let k_ev = rin_ev * dama_win_scale + p_miss * opp_surv * cont_ev;
                            if k_ev > best_ev * opp_surv {
                                if rin_wp > 1e-12 {
                                    record_tenpai_hand(
                                        solver,
                                        &hand,
                                        discarded_mask,
                                        next_kita,
                                        draw_p * rin_wp,
                                        acc,
                                    );
                                    for (p_hit, win_c, ctx_k) in rin_wins {
                                        let mut win_wall = k_wall;
                                        let wk = ctx_k.win_tile as usize;
                                        win_wall[wk] = win_wall[wk].saturating_sub(1);
                                        acc.record_win(
                                            draw_p * p_hit * dama_win_scale,
                                            &win_c,
                                            &win_wall,
                                            &ctx_k,
                                            solver.rules,
                                            unknown_d,
                                            0,
                                        );
                                    }
                                }
                                let k_cutoff = draw_p * p_miss * (1.0 - opp_surv);
                                if k_cutoff > 1e-12 {
                                    record_tenpai_hand(
                                        solver,
                                        &hand,
                                        discarded_mask,
                                        next_kita,
                                        k_cutoff,
                                        acc,
                                    );
                                }
                                let k_surv = draw_p * p_miss * opp_surv;
                                if k_surv > 1e-12 {
                                    if cont_riichi {
                                        record_tenpai_hand(
                                            solver,
                                            &hand,
                                            discarded_mask,
                                            next_kita,
                                            k_surv,
                                            acc,
                                        );
                                        accumulate_tenpai_yaku(
                                            solver,
                                            &hand,
                                            false,
                                            true,
                                            discarded_mask,
                                            next_kita,
                                            next_rem,
                                            Some(false),
                                            k_surv,
                                            acc,
                                        );
                                    } else {
                                        let ck = (
                                            hand.to_u128_key((depth & 0x07) | (next_kita_tag << 3)),
                                            mask_key,
                                            eff_fur_h as u8,
                                        );
                                        next_frontier
                                            .entry(ck)
                                            .and_modify(|e| e.5 += k_surv)
                                            .or_insert((
                                                hand,
                                                discarded_mask,
                                                depth,
                                                next_kita,
                                                eff_fur_h,
                                                k_surv,
                                            ));
                                    }
                                }
                                continue;
                            }
                        }
                    }

                    let cutoff_p = draw_p * (1.0 - opp_surv);
                    if cutoff_p > 1e-12 {
                        record_tenpai_hand(solver, &hand, discarded_mask, cur_kita, cutoff_p, acc);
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
                                cur_kita,
                                surv_p,
                                acc,
                            );
                            accumulate_tenpai_yaku(
                                solver,
                                &chosen_hand,
                                false,
                                true,
                                chosen_mask,
                                cur_kita,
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
                                cur_kita,
                                surv_p,
                                acc,
                            );
                            accumulate_tenpai_yaku(
                                solver,
                                &chosen_hand,
                                false,
                                true,
                                chosen_mask,
                                cur_kita,
                                next_rem,
                                Some(true),
                                surv_p,
                                acc,
                            );
                        }
                        DamaBranch::Recurse => {
                            let ck = (
                                chosen_hand.to_u128_key((chosen_depth & 0x07) | (kita_tag << 3)),
                                if track_fur { chosen_mask } else { 0 },
                                chosen_fur_h as u8,
                            );
                            next_frontier
                                .entry(ck)
                                .and_modify(|e| e.5 += surv_p)
                                .or_insert((
                                    chosen_hand,
                                    chosen_mask,
                                    chosen_depth,
                                    cur_kita,
                                    chosen_fur_h,
                                    surv_p,
                                ));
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
    let turn = turn.max(1);
    let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP) as u8;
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
                visible_akadora | tile.akadora_bit(),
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
                        true,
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
                    false,
                    &mut acc,
                );
            }
        }
        ExplainActionKind::Kita => {
            if !rules.kita_enabled()
                || rem_draws == 0
                || hand14.counts[TILE_NORTH] == 0
                || clamped_kita >= 4
            {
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
                if sh_kita <= 0 {
                    record_tenpai_hand(&k_solver, &h13_kita, river_mask, next_kita, 1.0, &mut acc);
                }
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
                            is_chankan: false,
                            is_tenhou: false,
                            is_chiihou: false,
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
                    &k_solver, &h13_kita, false, true, river_mask, next_kita, rem_draws, None,
                    p_miss, &mut acc,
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
                    true,
                    &mut acc,
                );
            }
        }
        ExplainActionKind::Ankan => {
            let k = tile.kind as usize;
            if options.ev_model == EvModel::Solo
                || !rules.ankan_enabled()
                || rem_draws == 0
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
                if sh_kan <= 0 {
                    record_tenpai_hand(
                        &a_solver,
                        &h_after,
                        river_mask,
                        clamped_kita,
                        1.0,
                        &mut acc,
                    );
                }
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
                            is_chankan: false,
                            is_tenhou: false,
                            is_chiihou: false,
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
                    true,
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
                    true,
                    &mut acc,
                );
            }
        }
    }

    acc.into_result()
}
