//! Dynamic Dama / Pure Dama tenpai tegawari DP (`eval_dama_dp`) and Riichi vs. Dama /
//! Riichi Okuri-kan judgment entry points.

use super::calibration::furiten_penalty_ratio;
use super::furiten::is_tenpai_furiten_with_melds;
use super::solver::EvSolver;
use super::{
    DamaCache, EvModel, EvOptions, RiichiAnkanDecisionResult, RiichiDecisionResult, TenpaiVecCache,
    ALL_TILES_MASK, MAX_TURNS_CAP,
};
use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_ankans, expected_score_with_unknown_indicators, is_valid_riichi_ankan,
    pack_ankans, WinContext,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{kind_akadora_bit, HandCounts, NUM_TILES, TILE_NORTH};
use rustc_hash::FxHashMap;

/// Maximum number of tenpai-to-tenpai tegawari swaps modeled inside `eval_dama_dp`.
/// Tsumogiri (staying on the same tenpai hand) does not consume depth, so depth=2 models
/// waiting any number of turns, upgrading once (still able to wait or upgrade again), and
/// upgrading a second time into static Dama or Riichi — bounded to ~600 states even on Turn-1 tankis.
pub(super) const MAX_DAMA_TEGAWARI_DEPTH: u8 = 2;

#[allow(clippy::too_many_arguments)]
pub(super) fn eval_dama_dp(
    solver: &EvSolver<'_>,
    hand: HandCounts,
    rem: usize,
    fur_horizon: usize,
    discarded_mask: u64,
    kita_dora: u8,
    allow_riichi: bool,
    tegawari_depth: u8,
    dama_cache: &mut DamaCache,
    riichi_cache: &mut TenpaiVecCache,
    static_dama_cache: &mut TenpaiVecCache,
) -> (f64, f64, f64) {
    if rem == 0 {
        return (0.0, 0.0, 0.0);
    }
    let track_fur = solver.tracks_furiten();
    let mask_key = if track_fur { discarded_mask } else { 0 };
    let kita_tag = kita_dora & 0x07;
    let eff_fur_h = if !solver.use_realistic_ron() && track_fur {
        fur_horizon.max(rem).min(MAX_TURNS_CAP)
    } else {
        0
    };
    let meta_key = (kita_tag as u16) | ((eff_fur_h as u16) << 3);
    let key = (
        hand.to_u128_key((rem as u8) | ((tegawari_depth & 0x03) << 5)),
        mask_key,
        meta_key,
    );
    if let Some(&res) = dama_cache.get(&key) {
        return res;
    }
    if dama_cache.len() >= 60_000 {
        // Safety bound: evaluate using dedicated static Dama & Riichi caches (never poisoning riichi_cache)
        let s_key = (hand.to_u128_key(kita_tag), mask_key);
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
    let realistic_ron = solver.use_realistic_ron();
    let use_wait_weights = solver.use_wait_weights();
    let renchan = solver.renchan_bonus();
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
                    solver.effective_wait_ron_weight(c)
                } else {
                    1.0
                };
                let aka_bit = kind_akadora_bit(c);
                let splits = solver.red_five_splits(&hand, c, rem_c);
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
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora,
                        akadora: h14.akadora_count(),
                        uradora: 0,
                        kita_dora,
                        ankans: solver.locked_ankans,
                        ankan_count: solver.ankan_count,
                    };
                    let mut win_wall = wall;
                    win_wall[c] = win_wall[c].saturating_sub(1);
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &h14.counts,
                        &win_wall,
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
                ron_turn_ev = ron_turn_prob * (weighted_ron_pts / u_ron + renchan);
            }
        }
    }

    // In Solo furiten mode (or Realistic with Ron OFF + Furiten ON), scale direct Dama Tsumo
    // wins using the full staying horizon (`eff_fur_h`) so per-turn recursion matches the
    // closed-form horizon penalty in `eval_tenpai_dama_static` without compounding as `rem` shrinks.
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

    let mut draw_ev = 0.0f64;
    let mut draw_gross_ev = 0.0f64;
    let mut draw_wp = 0.0f64;

    // Baseline tsumogiri staying dama (preserves tegawari_depth and fur_horizon)
    let (stay_ev, stay_gross_ev, stay_wp) = eval_dama_dp(
        solver,
        hand,
        next_rem,
        eff_fur_h,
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
        let splits = solver.red_five_splits(&hand, c, rem_c);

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
                    is_chankan: false,
                    is_tenhou: false,
                    is_chiihou: false,
                    dora,
                    akadora: h14.akadora_count(),
                    uradora: 0,
                    kita_dora,
                    ankans: solver.locked_ankans,
                    ankan_count: solver.ankan_count,
                };
                let mut win_wall = wall;
                win_wall[c] = win_wall[c].saturating_sub(1);
                if let Some(pts) = expected_score_with_unknown_indicators(
                    &h14.counts,
                    &win_wall,
                    &ctx,
                    solver.rules,
                    solver.unknown_dama_indicators(),
                ) {
                    let ev_term = (w as f64) * inv_r * (pts + renchan) * dama_win_scale;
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
                let self_r_key = (hand.to_u128_key(kita_tag), mask_key);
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
                            let rk = (h13.to_u128_key(kita_tag), next_mask_key);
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
                            let sk = (h13.to_u128_key(kita_tag), next_mask_key);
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

            let mut step_ev = best_ev * opp_surv;
            let mut step_gross = best_gross * opp_surv;
            let mut step_wp = best_wp * opp_surv;

            // In 3P Sanma (before the final Haitei draw), drawing non-winning North (4z) also
            // permits extracting Kita: immediate Rinshan Kaihou Tsumo + continuing with `kita_dora + 1`.
            if solver.rules.kita_enabled() && c == TILE_NORTH && kita_dora < 4 && next_rem > 0 {
                let next_kita = kita_dora + 1;
                let next_kita_tag = next_kita & 0x07;
                let (k_wall, k_unseen) = solver.wall_for_hand_with_kita(&hand, next_kita);
                if k_unseen > 0 {
                    let inv_kr = 1.0 / (k_unseen as f64);
                    let uk_k = ukeire_with_melds(&hand.counts, &k_wall, solver.ankan_count);
                    let mut rin_wp = 0.0f64;
                    let mut rin_ev = 0.0f64;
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
                                solver.unknown_dama_indicators(),
                            ) {
                                let p_hit = (uw as f64) * inv_kr;
                                rin_wp += p_hit;
                                rin_ev += p_hit * (pts + renchan);
                            }
                        }
                    }
                    let p_miss = (1.0 - rin_wp).max(0.0);
                    let (mut cont_ev, mut cont_gross, mut cont_wp) = eval_dama_dp(
                        solver,
                        hand,
                        next_rem,
                        eff_fur_h,
                        discarded_mask,
                        next_kita,
                        allow_riichi,
                        tegawari_depth,
                        dama_cache,
                        riichi_cache,
                        static_dama_cache,
                    );
                    if allow_riichi {
                        let rk = (hand.to_u128_key(next_kita_tag), mask_key);
                        let rv = riichi_cache.entry(rk).or_insert_with(|| {
                            solver.eval_tenpai_riichi(&hand, false, discarded_mask, next_kita)
                        });
                        let r_ev = rv[next_rem].expected_score as f64;
                        if r_ev > cont_ev {
                            cont_ev = r_ev;
                            cont_gross = r_ev + (rv[next_rem].riichi_stick_cost as f64);
                            cont_wp = rv[next_rem].win_prob as f64;
                        }
                    }
                    let k_ev = rin_ev * dama_win_scale + p_miss * opp_surv * cont_ev;
                    let k_gross = rin_ev * dama_win_scale + p_miss * opp_surv * cont_gross;
                    let k_wp = rin_wp * dama_win_scale + p_miss * opp_surv * cont_wp;
                    if k_ev > step_ev {
                        step_ev = k_ev;
                        step_gross = k_gross;
                        step_wp = k_wp;
                    }
                }
            }

            draw_ev += (w as f64) * inv_r * step_ev;
            draw_gross_ev += (w as f64) * inv_r * step_gross;
            draw_wp += (w as f64) * inv_r * step_wp;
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
    let turn = turn.max(1);
    let max_turns = solver.max_turns;
    let rem_draws = (max_turns.saturating_sub(turn as usize)).min(MAX_TURNS_CAP);

    let is_daburi_eligible = turn == 1 && clamped_kita == 0 && locked_ankans.is_empty();
    let riichi_vec =
        solver.eval_tenpai_riichi(hand13, is_daburi_eligible, river_mask, clamped_kita);
    let r_eval = riichi_vec[rem_draws];

    // Turn-layered DP for Dama (may win Dama Tsumo/Ron, or improve tenpai / escape furiten & choose Riichi vs Dama)
    let mut dama_cache: DamaCache = FxHashMap::default();
    let mut riichi_cache: TenpaiVecCache = FxHashMap::default();
    let mut static_dama_cache: TenpaiVecCache = FxHashMap::default();

    let (dama_ev, dama_gross_ev, dama_wp) = eval_dama_dp(
        &solver,
        *hand13,
        rem_draws,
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
    let mut pure_dama_cache: DamaCache = FxHashMap::default();
    let (pure_dama_ev, _pure_dama_gross_ev, pure_dama_wp) = eval_dama_dp(
        &solver,
        *hand13,
        rem_draws,
        rem_draws,
        river_mask,
        clamped_kita,
        false,
        MAX_DAMA_TEGAWARI_DEPTH,
        &mut pure_dama_cache,
        &mut riichi_cache,
        &mut static_dama_cache,
    );

    let renchan = solver.renchan_bonus();
    let riichi_ev = r_eval.expected_score as f64;
    let riichi_wp = r_eval.win_prob as f64;
    let riichi_stick_cost = (r_eval.riichi_stick_cost as f64).max(0.0);
    let riichi_gross_ev = riichi_ev + riichi_stick_cost;
    let dama_stick_cost = (dama_gross_ev - dama_ev).max(0.0);

    RiichiDecisionResult {
        is_tenpai: true,
        is_furiten: hand_is_furiten,
        riichi_ev,
        riichi_win_prob: riichi_wp,
        riichi_avg_win_score: if riichi_wp > 1e-9 {
            ((riichi_gross_ev - riichi_wp * renchan) / riichi_wp).max(0.0)
        } else {
            0.0
        },
        riichi_stick_cost,
        dama_ev,
        dama_win_prob: dama_wp,
        dama_avg_win_score: if dama_wp > 1e-9 {
            ((dama_gross_ev - dama_wp * renchan) / dama_wp).max(0.0)
        } else {
            0.0
        },
        dama_stick_cost,
        pure_dama_ev,
        pure_dama_win_prob: pure_dama_wp,
        pure_dama_avg_win_score: if pure_dama_wp > 1e-9 {
            ((pure_dama_ev - pure_dama_wp * renchan) / pure_dama_wp).max(0.0)
        } else {
            0.0
        },
        recommend_riichi: rem_draws > 0 && riichi_wp > 0.0 && riichi_ev >= dama_ev,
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
    is_double_riichi: bool,
    rules: &Rules,
    options: &EvOptions,
) -> RiichiAnkanDecisionResult {
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    let turn = turn.max(1);
    let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
    let rem_draws = max_turns.saturating_sub(turn as usize).min(MAX_TURNS_CAP);
    // Riichi Mahjong prohibits declaring Kan on the final draw (Haitei / 0 live draws left).
    if (options.ev_model == EvModel::Solo && !options.com_solo_ankan)
        || !rules.ankan_enabled()
        || rem_draws == 0
        || !is_valid_riichi_ankan(&closed13.counts, locked_ankans, drawn_tile)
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
    let effective_daburi = is_double_riichi && rules.double_riichi;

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
    // Already Riichi-locked: Ippatsu is gone after drawing and tsumogiri'ing the 4th tile
    let t_vec = t_solver.eval_tenpai_riichi_gross_no_ippatsu(
        closed13,
        effective_daburi,
        t_mask,
        clamped_kita,
    );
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
                    is_double_riichi: effective_daburi,
                    is_ippatsu: false, // Own Kan breaks own Ippatsu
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
                let a_renchan = a_solver.renchan_bonus();
                if let Some(ev_pts) = expected_score_with_unknown_indicators(
                    &win_c, &win_wall, &ctx, rules, unknown_r,
                ) {
                    let p = (w as f64) * inv_r;
                    rin_wp += p;
                    rin_ev += p * (ev_pts + a_renchan);
                }
            }
            win_c[c] -= 1;
            win_wall[c] += 1;
        }
        // Own Ankan cancels Ippatsu on all subsequent turns
        let cont_vec = a_solver.eval_tenpai_riichi_gross_no_ippatsu(
            &h_after,
            effective_daburi,
            river_mask,
            clamped_kita,
        );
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
