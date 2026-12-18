//! Root-level discard, 3P Kita, and Closed Kan (Ankan) EV analysis entry points.

use super::furiten::{
    estimate_1shanten_furiten_prob_with_melds, is_tenpai_furiten_with_melds, root_tegawari_budget,
};
use super::open::{root_open_tegawari_budget, CallEvalOptions, OpenEvSolver};
use super::solver::EvSolver;
use super::{
    AnkanAnalysis, AssistGrade, DiscardAnalysis, EvOptions, HandAnalysisResult, KitaAnalysis,
    ALL_TILES_MASK, MAX_TURNS_CAP,
};
use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_ankans, expected_score_with_unknown_indicators, pack_ankans, WinContext,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{kind_akadora_bit, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER, TILE_NORTH};
use std::sync::atomic::AtomicBool;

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
    let (packed_ankans, ankan_cnt) = pack_ankans(ankans);
    let locked_ankans = &packed_ankans[..ankan_cnt as usize];
    let cur_sh = shanten_with_melds(&hand14.counts, ankan_cnt);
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
    let turn = turn.max(1);
    let max_turns = solver.max_turns as u8;
    let rem_draws = (max_turns.saturating_sub(turn) as usize).min(MAX_TURNS_CAP);
    let mut total_states_visited = 0usize;
    let mut any_truncated = false;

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
            let disc_aka_bit = disc.akadora_bit();
            let vec = if rules.akadora && disc_aka_bit != 0 && (visible_akadora & disc_aka_bit) == 0
            {
                // Isolate red-five discards with the discarded akadora marked visible so DP
                // cannot simulate redrawing the discarded red five or poison the shared cache.
                let mut red_solver = EvSolver::new(
                    rules,
                    options,
                    dora_indicators,
                    visible_outside,
                    visible_akadora | disc_aka_bit,
                    clamped_kita,
                    locked_ankans,
                    0,
                    cancel,
                );
                let v = if sh13 == 0 {
                    red_solver.eval_tenpai_best(
                        &h13,
                        is_daburi_eligible,
                        cand_discarded_mask,
                        clamped_kita,
                    )
                } else {
                    let budget = root_tegawari_budget(options, sh13);
                    red_solver.eval_hand_13(h13, sh13, budget, cand_discarded_mask, clamped_kita)
                };
                total_states_visited += red_solver.cache.len();
                any_truncated |= red_solver.truncated;
                v
            } else if sh13 == 0 {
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

        // Recover exact gross winning hand average score by adding back the exact tracked Riichi
        // stick cost and subtracting match-aware Dealer renchan equity (if active on a live table).
        let renchan = solver.renchan_bonus();
        let gross_ev = ev_val + stick_cost - wp_val * renchan;
        let avg_win_score = if wp_val > 1e-9 {
            (gross_ev / wp_val).max(0.0)
        } else {
            0.0
        };

        // Optional call-enabled open-hand EV alongside closed EV (Realistic mode only; never Classic Solo)
        let (open_ev_computed, open_ev_val, open_wp_val, open_tp_val, open_avg_val, open_cost_val) =
            if solver.is_realistic()
                && options.compute_open_ev
                && locked_ankans.is_empty()
                && allow_ev
                && sh13 <= super::DEFAULT_MAX_OPEN_SHANTEN
                && !solver.is_cancelled()
            {
                let mut vis_open = *visible_outside;
                vis_open[disc.kind as usize] =
                    vis_open[disc.kind as usize].saturating_add(1).min(4);
                let vis_aka_open = visible_akadora | disc.akadora_bit();
                let open_opts = CallEvalOptions::default();
                let mut open_solver = OpenEvSolver::new(
                    rules,
                    options,
                    &open_opts,
                    dora_indicators,
                    &vis_open,
                    vis_aka_open,
                    clamped_kita,
                    0,
                    cancel,
                );
                let ob = root_open_tegawari_budget(options, sh13);
                let ovec = open_solver.eval_hand_open(
                    h13,
                    &[],
                    sh13,
                    ob,
                    cand_discarded_mask,
                    clamped_kita,
                );
                let ote = ovec[rem_draws];
                let oev = ote.expected_score as f64;
                let owp = ote.win_prob as f64;
                let ocost = (ote.riichi_stick_cost as f64).max(0.0);
                let orenchan = open_solver.renchan_bonus();
                let oavg = if owp > 1e-9 {
                    ((oev + ocost - owp * orenchan) / owp).max(0.0)
                } else {
                    0.0
                };
                (true, oev, owp, ote.tenpai_prob as f64, oavg, ocost)
            } else {
                (false, 0.0, 0.0, 0.0, 0.0, 0.0)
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
            open_ev_computed,
            open_expected_score: open_ev_val,
            open_win_prob: open_wp_val,
            open_tenpai_prob: open_tp_val,
            open_avg_win_score: open_avg_val,
            open_call_defense_cost: open_cost_val,
        });
    }

    // Evaluate 3P Kita (北抜き) action if holding North (4z), Kita is enabled, and live draws remain
    // (Kita is illegal on the final Haitei draw in Tenhou / Mahjong Soul Sanma).
    let mut kita_candidate: Option<KitaAnalysis> = None;
    if rules.kita_enabled() && rem_draws > 0 && hand14.counts[TILE_NORTH] > 0 && clamped_kita < 4 {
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
            let k_renchan = k_solver.renchan_bonus();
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
                        if let Some(pts) =
                            expected_score_with_unknown_indicators(&win_c, &k_wall, &ctx, rules, 0)
                        {
                            let p = (w as f64) * inv_r;
                            rin_wp += p;
                            rin_ev += p * (pts + k_renchan);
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
                // Non-tenpai: immediate Rinshan replacement draw on the SAME turn (zero opponent
                // turns before this draw, so divide out the top-layer cutoff factor).
                let budget = root_tegawari_budget(options, sh_kita);
                let rem_idx = (rem_draws + 1).min(k_solver.max_turns);
                let vec = k_solver.eval_hand_13(h13_kita, sh_kita, budget, river_mask, next_kita);
                let te = vec[rem_idx];
                let inv_first_surv = if k_solver.use_cutoff() && rem_idx > 0 {
                    let table_turn = k_solver.max_turns.saturating_sub(rem_idx) + 1;
                    let s = 1.0 - k_solver.cutoff_hazard(table_turn);
                    if s > 1e-6 {
                        1.0 / s
                    } else {
                        1.0
                    }
                } else {
                    1.0
                };
                let ev_k = (te.expected_score as f64) * inv_first_surv;
                let wp_k = (te.win_prob as f64) * inv_first_surv;
                let tp_k = (te.tenpai_prob as f64) * inv_first_surv;
                let gross_k =
                    ((te.expected_score as f64) + (te.riichi_stick_cost as f64)) * inv_first_surv;
                (ev_k, wp_k, tp_k, gross_k)
            };
            total_states_visited += k_solver.cache.len();
            any_truncated |= k_solver.truncated;

            any_ev_computed = true;
            if k_ev > best_ev {
                best_ev = k_ev;
            }
            let k_avg_win = if k_wp > 1e-9 {
                ((k_gross_ev - k_wp * k_renchan) / k_wp).max(0.0)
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
    // (strictly disabled in Classic Solo mode to preserve HMR parity, and illegal on the final draw)
    let mut ankan_candidates: Vec<AnkanAnalysis> = Vec::new();
    if solver.ankan_enabled() && rem_draws > 0 && (ankan_cnt as usize) < 4 {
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
                let a_renchan = a_solver.renchan_bonus();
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
                            if let Some(ev_pts) = expected_score_with_unknown_indicators(
                                &win_c, &win_wall, &ctx, rules,
                                1, // 1 unflipped Kandora indicator
                            ) {
                                let p = (w as f64) * inv_r;
                                rin_wp += p;
                                rin_ev += p * (ev_pts + a_renchan);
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
                    // Non-tenpai after Ankan: immediate Rinshan draw on the SAME turn (zero opponent
                    // turns before this draw, so divide out the top-layer cutoff factor).
                    let budget = root_tegawari_budget(options, sh_kan);
                    let rem_idx = (rem_draws + 1).min(a_solver.max_turns);
                    let vec =
                        a_solver.eval_hand_13(h_after, sh_kan, budget, river_mask, clamped_kita);
                    let te = vec[rem_idx];
                    let inv_first_surv = if a_solver.use_cutoff() && rem_idx > 0 {
                        let table_turn = a_solver.max_turns.saturating_sub(rem_idx) + 1;
                        let s = 1.0 - a_solver.cutoff_hazard(table_turn);
                        if s > 1e-6 {
                            1.0 / s
                        } else {
                            1.0
                        }
                    } else {
                        1.0
                    };
                    let ev_a = (te.expected_score as f64) * inv_first_surv;
                    let wp_a = (te.win_prob as f64) * inv_first_surv;
                    let tp_a = (te.tenpai_prob as f64) * inv_first_surv;
                    let gross_a = ((te.expected_score as f64) + (te.riichi_stick_cost as f64))
                        * inv_first_surv;
                    (ev_a, wp_a, tp_a, gross_a)
                };
                total_states_visited += a_solver.cache.len();
                any_truncated |= a_solver.truncated;

                any_ev_computed = true;
                if a_ev > best_ev {
                    best_ev = a_ev;
                }
                let a_avg_win = if a_wp > 1e-9 {
                    ((a_gross_ev - a_wp * a_renchan) / a_wp).max(0.0)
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
        states_visited: solver.cache.len() + total_states_visited,
        truncated: solver.truncated || any_truncated,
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
