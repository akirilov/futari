//! Common-Random-Numbers (CRN) wall construction, single-hand chasing rollout engine,
//! and two-phase root-discard screening + refinement (`estimate_yaku_odds`).

use super::compatibility::{check_yaku_compatibility, has_any, has_yaku, score_matches_targets};
use super::heuristic::{chasing_heuristic, inspect_tenpai_waits, ChasePlan};
use super::{
    YakuDiscardCandidate, YakuOddsRequest, YakuOddsResult, MAX_SIMULATIONS, MIN_SIMULATIONS,
};
use crate::ev::{
    effective_cutoff_hazard, effective_realistic_k_riichi, is_tenpai_furiten, wait_ron_weight,
    EvModel, EvOptions, RIICHI_STICK_COST,
};
use crate::rules::Rules;
use crate::scoring::{count_dora_for, score_hand, WinContext, Yaku};
use crate::shanten::shanten;
use crate::tile::{kind_akadora_bit, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER, TILE_NORTH};
use rand::rngs::SmallRng;
use rand::{Rng, SeedableRng};

/// Builds the remaining live wall of concrete `Tile`s (accounting for hand14, visible_outside,
/// practice mode pool, and akadora flags).
fn build_remaining_wall(
    hand14: &HandCounts,
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    rules: &Rules,
) -> (Vec<Tile>, [u8; NUM_TILES]) {
    let mut wall_counts = [0u8; NUM_TILES];
    let mut tiles = Vec::with_capacity(120);

    let aka_used = hand14.akadora | (visible_akadora & 0x07);

    for k in 0..NUM_TILES {
        if !rules.allows_kind(k) {
            continue;
        }
        let used = hand14.counts[k].saturating_add(visible_outside[k]);
        let rem = 4u8.saturating_sub(used);
        wall_counts[k] = rem;
        if rem == 0 {
            continue;
        }
        let aka_bit = kind_akadora_bit(k);
        let has_red_in_wall =
            rules.akadora && rules.allows_akadora(k) && aka_bit != 0 && (aka_used & aka_bit) == 0;
        for idx in 0..rem {
            let is_red = has_red_in_wall && idx == 0;
            tiles.push(Tile::new(k as u8, is_red));
        }
    }
    (tiles, wall_counts)
}

/// Enumerates distinct discard choices from a 14-tile hand on the stack (preferring non-red 5
/// before red 5 when both exist, avoiding per-turn heap allocations during rollouts).
fn distinct_discards(hand14: &HandCounts, rules: &Rules) -> ([Tile; 14], usize) {
    let mut out = [Tile::normal(0); 14];
    let mut len = 0usize;
    for k in 0..NUM_TILES {
        let cnt = hand14.counts[k];
        if cnt == 0 || len >= 14 {
            continue;
        }
        let aka_bit = kind_akadora_bit(k);
        let has_red = rules.akadora && aka_bit != 0 && (hand14.akadora & aka_bit) != 0;
        let is_red = has_red && cnt == 1;
        out[len] = Tile::new(k as u8, is_red);
        len += 1;
    }
    (out, len)
}

#[inline]
fn apply_discard(hand14: &HandCounts, tile: Tile) -> HandCounts {
    let mut h13 = *hand14;
    let k = tile.kind as usize;
    h13.counts[k] = h13.counts[k].saturating_sub(1);
    if tile.is_red {
        h13.akadora &= !tile.akadora_bit();
    }
    h13
}

#[inline]
fn apply_draw(hand13: &HandCounts, tile: Tile, rules: &Rules) -> HandCounts {
    let mut h14 = *hand13;
    let k = tile.kind as usize;
    h14.counts[k] = h14.counts[k].saturating_add(1);
    if tile.is_red && rules.akadora {
        h14.akadora |= tile.akadora_bit();
    }
    h14
}

#[derive(Default, Clone, Copy)]
struct RolloutStats {
    runs: u32,
    target_wins: u32,
    target_tenpai: u32,
    total_wins: u32,
    riichi_stick_losses: u32,
    target_score_sum: f64,
    target_han_sum: f64,
    total_score_sum: f64,
    strict_ev_sq_sum: f64,
    total_ev_sq_sum: f64,
}

impl RolloutStats {
    fn record(&mut self, out: RolloutOutcome) {
        self.runs += 1;
        if out.reached_target_tenpai {
            self.target_tenpai += 1;
        }
        let stick = if out.lost_riichi_stick {
            self.riichi_stick_losses += 1;
            RIICHI_STICK_COST
        } else {
            0.0
        };
        let target_pts = if out.target_won {
            self.target_wins += 1;
            let pts = out.score_points as f64;
            self.target_score_sum += pts;
            self.target_han_sum += out.score_han as f64;
            pts
        } else {
            0.0
        };
        let total_pts = if out.any_won {
            self.total_wins += 1;
            let pts = out.score_points as f64;
            self.total_score_sum += pts;
            pts
        } else {
            0.0
        };
        let x_strict = target_pts - stick;
        let x_total = total_pts - stick;
        self.strict_ev_sq_sum += x_strict * x_strict;
        self.total_ev_sq_sum += x_total * x_total;
    }

    fn target_win_prob(&self) -> f64 {
        if self.runs == 0 {
            0.0
        } else {
            (self.target_wins as f64) / (self.runs as f64)
        }
    }

    fn strict_ev(&self) -> f64 {
        if self.runs == 0 {
            0.0
        } else {
            (self.target_score_sum - (self.riichi_stick_losses as f64) * RIICHI_STICK_COST)
                / (self.runs as f64)
        }
    }

    fn strict_ev_std_err(&self) -> f64 {
        if self.runs <= 1 {
            return 0.0;
        }
        let n = self.runs as f64;
        let mean = self.strict_ev();
        let var = ((self.strict_ev_sq_sum / n) - mean * mean).max(0.0);
        (var / n).sqrt()
    }

    fn total_ev(&self) -> f64 {
        if self.runs == 0 {
            0.0
        } else {
            (self.total_score_sum - (self.riichi_stick_losses as f64) * RIICHI_STICK_COST)
                / (self.runs as f64)
        }
    }

    fn total_ev_std_err(&self) -> f64 {
        if self.runs <= 1 {
            return 0.0;
        }
        let n = self.runs as f64;
        let mean = self.total_ev();
        let var = ((self.total_ev_sq_sum / n) - mean * mean).max(0.0);
        (var / n).sqrt()
    }
}

#[derive(Debug, Clone, Copy)]
struct RolloutOutcome {
    target_won: bool,
    reached_target_tenpai: bool,
    any_won: bool,
    lost_riichi_stick: bool,
    score_points: u32,
    score_han: u8,
}

/// Simulates a single guided rollout starting from a 13-tile hand after the root discard on `start_turn`.
#[allow(clippy::too_many_arguments)]
fn run_single_rollout(
    initial_hand13: &HandCounts,
    initial_discarded_mask: u64,
    shuffled_wall: &[Tile],
    initial_wall_counts: &[u8; NUM_TILES],
    dora_indicators: &[u8],
    targets: &[Yaku],
    plan: &ChasePlan,
    start_turn: u8,
    base_kita_dora: u8,
    rules: &Rules,
    options: &EvOptions,
    strict_target_only: bool,
    rng: &mut SmallRng,
) -> RolloutOutcome {
    let max_turns = rules.effective_max_turns().clamp(1, 24);
    let realistic = options.ev_model == EvModel::Realistic4p;
    let allow_ron = realistic && options.realistic_ron;
    let check_furiten = realistic && options.realistic_furiten;
    let use_cutoff = realistic && options.realistic_cutoff;
    let use_wait_weights = realistic && options.realistic_wait_weights;
    let raw_kd = options.realistic_k_dama.clamp(1.0, 4.0);
    let k_riichi = effective_realistic_k_riichi(
        options.realistic_k_riichi,
        rules,
        options.realistic_seat_adjustments,
    );
    let k_dama = if rules.sanma {
        (1.0 + (raw_kd - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0)
    } else {
        raw_kd
    };
    let ippatsu_keep = options.realistic_ippatsu_keep.clamp(0.0, 1.0);

    let mut hand13 = *initial_hand13;
    let mut discarded_mask = initial_discarded_mask;
    let mut wall_counts = *initial_wall_counts;
    let mut wall_pos = 0usize;
    let wall_len = shuffled_wall.len();
    let mut kita_dora = if rules.kita_enabled() {
        base_kita_dora.min(4)
    } else {
        0
    };
    let should_auto_kita = rules.kita_enabled()
        && !plan.has_kokushi
        && !has_any(
            targets,
            &[Yaku::Tsuuiisou, Yaku::Shousuushii, Yaku::Daisuushii],
        )
        && (!plan.has_chiitoi || plan.needs_rinshan);

    let mut is_riichi = false;
    let mut is_double_riichi = false;
    let mut riichi_turn: u8 = 0;
    let mut riichi_furiten = false;
    let mut ippatsu_canceled = false;
    let mut reached_target_tenpai = false;

    // Helper: sample `dora_indicators.len().clamp(1, 5)` distinct uradora indicators without replacement
    // (optionally excluding one matching copy of a Ron tile sampled from the remaining wall).
    let num_ura = dora_indicators.len().clamp(1, 5);
    let sample_uradora = |counts: &[u8; NUM_TILES],
                          wall: &[Tile],
                          pos: usize,
                          exclude_tile: Option<Tile>,
                          riichi: bool,
                          k_dora: u8,
                          rng: &mut SmallRng|
     -> u8 {
        let avail = wall.len().saturating_sub(pos);
        if !riichi || !rules.uradora || avail == 0 {
            return 0;
        }
        let excluded_idx = exclude_tile.and_then(|et| {
            wall[pos..]
                .iter()
                .position(|t| t.kind == et.kind && t.is_red == et.is_red)
                .or_else(|| wall[pos..].iter().position(|t| t.kind == et.kind))
                .map(|off| pos + off)
        });
        let effective_avail = if excluded_idx.is_some() {
            avail.saturating_sub(1)
        } else {
            avail
        };
        if effective_avail == 0 {
            return 0;
        }
        let draw_n = num_ura.min(effective_avail);
        let mut chosen_idxs = [0usize; 5];
        let mut ura_inds = [0u8; 5];
        for i in 0..draw_n {
            loop {
                let idx = pos + rng.gen_range(0..avail);
                if Some(idx) != excluded_idx && !chosen_idxs[..i].contains(&idx) {
                    chosen_idxs[i] = idx;
                    ura_inds[i] = wall[idx].kind;
                    break;
                }
            }
        }
        count_dora_for(counts, &ura_inds[..draw_n], rules.sanma, k_dora)
    };

    let daburi_eligible = start_turn == 1 && kita_dora == 0 && rules.double_riichi;
    let should_declare_riichi = |t_outs: u8, tot_outs: u8, cur_turn: u8| -> bool {
        if t_outs == 0 {
            return false;
        }
        let turns_left = max_turns.saturating_sub(cur_turn);
        if turns_left == 0 {
            return false;
        }
        if plan.needs_daburi {
            return cur_turn == 1 && daburi_eligible;
        }
        if plan.needs_haitei_turn && (strict_target_only || plan.needs_ippatsu) {
            // Delay Riichi until the penultimate turn so passing early Rons won't cause Riichi-furiten
            // and so Ippatsu aligns with the final Haitei/Houtei turn.
            return plan.needs_riichi && cur_turn + 1 == max_turns;
        }
        if plan.needs_riichi {
            return true;
        }
        !plan.needs_haitei_turn
            && !plan.needs_rinshan
            && (t_outs == tot_outs || turns_left <= 6 || strict_target_only)
    };

    // Check initial post-root-discard tenpai & potential immediate Riichi
    let mut cur_sh = shanten(&hand13.counts);
    if cur_sh == 0 {
        let (t_outs, tot_outs, any_t) = inspect_tenpai_waits(
            &hand13,
            &wall_counts,
            dora_indicators,
            targets,
            plan,
            rules,
            allow_ron,
            start_turn,
            kita_dora,
        );
        if any_t {
            reached_target_tenpai = true;
        }
        if should_declare_riichi(t_outs, tot_outs, start_turn) {
            is_riichi = true;
            is_double_riichi = start_turn == 1 && kita_dora == 0 && rules.double_riichi;
            riichi_turn = start_turn;
        }
    }

    let mut turn = start_turn + 1;
    while turn <= max_turns && wall_pos < wall_len {
        let started_tenpai = cur_sh == 0;
        // 1. Realistic opponent cutoff hazard before our draw when not yet tenpai
        //    (when already tenpai, cutoff applies after this turn's Ron/Tsumo win opportunity, matching ev::solver).
        let cutoff_p =
            effective_cutoff_hazard(turn as usize, rules, options.realistic_seat_adjustments);
        if use_cutoff && !started_tenpai && rng.gen::<f64>() < cutoff_p {
            break;
        }

        // 2. Realistic opponent Ron opportunities while we are tenpai & not furiten,
        //    using exact competing-risks hazard + Houou tile-class wait_ron_weight matching ev::solver.
        if allow_ron && cur_sh == 0 {
            let is_fur = riichi_furiten
                || (check_furiten && is_tenpai_furiten(&hand13.counts, discarded_mask));
            if !is_fur && wall_pos < wall_len {
                let k_eff = if is_riichi { k_riichi } else { k_dama };
                let opp_extra = (k_eff - 1.0).max(0.0);
                let rem_slice = &shuffled_wall[wall_pos..wall_len];
                let rem_len = rem_slice.len() as f64;
                if opp_extra > 0.0 && rem_len > 0.0 {
                    let houtei_prob = if rules.sanma { 0.5 } else { 1.0 / 3.0 };
                    let is_last_turn_houtei = turn == max_turns && rules.haitei;
                    let mut wait_entries: [(usize, f64, bool); 13] = [(0, 0.0, false); 13];
                    let mut wait_count = 0usize;
                    let mut u_ron_weighted = 0.0f64;
                    for (k, &rem_k) in wall_counts.iter().enumerate() {
                        if rem_k == 0 || hand13.counts[k] >= 4 {
                            continue;
                        }
                        let mut test = hand13.counts;
                        test[k] += 1;
                        if shanten(&test) == -1 {
                            // For Dama Ron, exclude yakuless waits (or weight Houtei-only waits by houtei_prob)
                            let mut houtei_only = false;
                            let mut ron_scale = 1.0;
                            if !is_riichi {
                                let base_ctx = WinContext {
                                    win_tile: k as u8,
                                    is_tsumo: false,
                                    is_riichi: false,
                                    is_double_riichi: false,
                                    is_ippatsu: false,
                                    is_haitei: false,
                                    is_rinshan: false,
                                    is_chankan: false,
                                    is_tenhou: false,
                                    is_chiihou: false,
                                    dora: 0,
                                    akadora: hand13.akadora_count(),
                                    uradora: 0,
                                    kita_dora,
                                    ankans: [0; 4],
                                    ankan_count: 0,
                                };
                                if score_hand(&test, &base_ctx, rules).is_none() {
                                    if is_last_turn_houtei {
                                        houtei_only = true;
                                        ron_scale = houtei_prob;
                                    } else {
                                        continue;
                                    }
                                }
                            }
                            let ron_w = if use_wait_weights {
                                wait_ron_weight(k, rules)
                            } else {
                                1.0
                            };
                            let m_k = (rem_k as f64) * ron_w * ron_scale;
                            if m_k > 0.0 && wait_count < wait_entries.len() {
                                wait_entries[wait_count] = (k, m_k, houtei_only);
                                wait_count += 1;
                                u_ron_weighted += m_k;
                            }
                        }
                    }

                    if u_ron_weighted > 1e-9 {
                        let p_r_unit = (u_ron_weighted / rem_len).min(0.999999);
                        let p_ron = 1.0 - (1.0 - p_r_unit).powf(opp_extra);
                        if rng.gen::<f64>() < p_ron {
                            // Sample winning tile kind proportional to effective Ron weight
                            let mut pick = rng.gen::<f64>() * u_ron_weighted;
                            let mut chosen_k = wait_entries[wait_count - 1].0;
                            let mut chosen_houtei_only = wait_entries[wait_count - 1].2;
                            for &(k, m_k, ho) in &wait_entries[..wait_count] {
                                if pick <= m_k {
                                    chosen_k = k;
                                    chosen_houtei_only = ho;
                                    break;
                                }
                                pick -= m_k;
                            }
                            let is_red = if rules.akadora && kind_akadora_bit(chosen_k) != 0 {
                                let rem_k = wall_counts[chosen_k].max(1) as f64;
                                let red_in_wall = rem_slice
                                    .iter()
                                    .any(|t| t.kind as usize == chosen_k && t.is_red);
                                red_in_wall && rng.gen::<f64>() < (1.0 / rem_k)
                            } else {
                                false
                            };
                            let opp_tile = Tile {
                                kind: chosen_k as u8,
                                is_red,
                            };
                            let h14_ron = apply_draw(&hand13, opp_tile, rules);
                            let is_ippatsu = is_riichi
                                && !ippatsu_canceled
                                && turn == riichi_turn + 1
                                && rules.ippatsu
                                && rng.gen::<f64>() < ippatsu_keep;
                            let ura = sample_uradora(
                                &h14_ron.counts,
                                shuffled_wall,
                                wall_pos,
                                Some(opp_tile),
                                is_riichi,
                                kita_dora,
                                rng,
                            );
                            // Houtei triggers only on the last opponent's discard (guaranteed when sampled as Houtei-only)
                            let is_houtei = chosen_houtei_only
                                || (is_last_turn_houtei && rng.gen::<f64>() < houtei_prob);
                            let ctx = WinContext {
                                win_tile: opp_tile.kind,
                                is_tsumo: false,
                                is_riichi,
                                is_double_riichi,
                                is_ippatsu,
                                is_haitei: is_houtei,
                                is_rinshan: false,
                                is_chankan: false,
                                is_tenhou: false,
                                is_chiihou: false,
                                dora: count_dora_for(
                                    &h14_ron.counts,
                                    dora_indicators,
                                    rules.sanma,
                                    kita_dora,
                                ),
                                akadora: h14_ron.akadora_count(),
                                uradora: ura,
                                kita_dora,
                                ankans: [0; 4],
                                ankan_count: 0,
                            };
                            if let Some(sc) = score_hand(&h14_ron.counts, &ctx, rules) {
                                if score_matches_targets(&sc, targets) {
                                    return RolloutOutcome {
                                        target_won: true,
                                        reached_target_tenpai: true,
                                        any_won: true,
                                        lost_riichi_stick: false,
                                        score_points: sc.points,
                                        score_han: sc.han,
                                    };
                                } else if !strict_target_only {
                                    return RolloutOutcome {
                                        target_won: false,
                                        reached_target_tenpai,
                                        any_won: true,
                                        lost_riichi_stick: false,
                                        score_points: sc.points,
                                        score_han: sc.han,
                                    };
                                } else if is_riichi {
                                    // Passing Ron after Riichi makes player permanently furiten
                                    riichi_furiten = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Draw our tile from the wall (auto-extracting Kita on North 4z in 3P when helpful)
        let mut drawn = shuffled_wall[wall_pos];
        wall_pos += 1;
        let mut dk = drawn.kind as usize;
        wall_counts[dk] = wall_counts[dk].saturating_sub(1);
        let mut is_rinshan_draw = false;
        while should_auto_kita
            && turn < max_turns
            && dk == TILE_NORTH
            && kita_dora < 4
            && wall_pos < wall_len
            && shanten(&apply_draw(&hand13, drawn, rules).counts) != -1
        {
            kita_dora += 1;
            if is_riichi {
                ippatsu_canceled = true;
            }
            drawn = shuffled_wall[wall_pos];
            wall_pos += 1;
            dk = drawn.kind as usize;
            wall_counts[dk] = wall_counts[dk].saturating_sub(1);
            is_rinshan_draw = true;
        }

        let h14 = apply_draw(&hand13, drawn, rules);

        // 4. Check Tsumo win
        if shanten(&h14.counts) == -1 {
            let is_ippatsu = is_riichi
                && !ippatsu_canceled
                && !is_rinshan_draw
                && turn == riichi_turn + 1
                && rules.ippatsu
                && (!realistic || rng.gen::<f64>() < ippatsu_keep);
            let ura = sample_uradora(
                &h14.counts,
                shuffled_wall,
                wall_pos,
                None,
                is_riichi,
                kita_dora,
                rng,
            );
            let ctx = WinContext {
                win_tile: drawn.kind,
                is_tsumo: true,
                is_riichi,
                is_double_riichi,
                is_ippatsu,
                is_haitei: turn == max_turns && rules.haitei && !is_rinshan_draw,
                is_rinshan: is_rinshan_draw,
                is_chankan: false,
                is_tenhou: false,
                is_chiihou: false,
                dora: count_dora_for(&h14.counts, dora_indicators, rules.sanma, kita_dora),
                akadora: h14.akadora_count(),
                uradora: ura,
                kita_dora,
                ankans: [0; 4],
                ankan_count: 0,
            };
            if let Some(sc) = score_hand(&h14.counts, &ctx, rules) {
                if score_matches_targets(&sc, targets) {
                    return RolloutOutcome {
                        target_won: true,
                        reached_target_tenpai: true,
                        any_won: true,
                        lost_riichi_stick: false,
                        score_points: sc.points,
                        score_han: sc.han,
                    };
                } else if !strict_target_only {
                    return RolloutOutcome {
                        target_won: false,
                        reached_target_tenpai,
                        any_won: true,
                        lost_riichi_stick: false,
                        score_points: sc.points,
                        score_han: sc.han,
                    };
                } else if is_riichi {
                    // Passing a winning Tsumo after Riichi also causes permanent Riichi-furiten
                    riichi_furiten = true;
                }
            }
        }

        // If we started this turn tenpai and missed both Ron and Tsumo, roll opponent cutoff now
        if use_cutoff && started_tenpai && rng.gen::<f64>() < cutoff_p {
            break;
        }

        // 5. Choose discard
        if is_riichi {
            // Tsumogiri while locked in Riichi
            discarded_mask |= 1u64 << dk;
            turn += 1;
            continue;
        }

        let (cands, cand_len) = distinct_discards(&h14, rules);
        let mut best_tile = drawn;
        let mut best_score = f32::NEG_INFINITY;
        let mut best_h13 = hand13;

        for &cand in &cands[..cand_len] {
            let next_h13 = apply_discard(&h14, cand);
            let next_mask = discarded_mask | (1u64 << cand.kind);
            let sc = chasing_heuristic(
                &next_h13,
                &wall_counts,
                dora_indicators,
                next_mask,
                targets,
                plan,
                rules,
                allow_ron,
                check_furiten,
                turn,
            );
            if sc > best_score
                || ((sc - best_score).abs() < 1e-5
                    && TIE_BREAK_ORDER[cand.kind as usize]
                        < TIE_BREAK_ORDER[best_tile.kind as usize])
            {
                best_score = sc;
                best_tile = cand;
                best_h13 = next_h13;
            }
        }

        hand13 = best_h13;
        discarded_mask |= 1u64 << best_tile.kind;
        cur_sh = shanten(&hand13.counts);

        if cur_sh == 0 {
            let (t_outs, tot_outs, any_t) = inspect_tenpai_waits(
                &hand13,
                &wall_counts,
                dora_indicators,
                targets,
                plan,
                rules,
                allow_ron,
                turn,
                kita_dora,
            );
            if any_t {
                reached_target_tenpai = true;
            }
            if should_declare_riichi(t_outs, tot_outs, turn) {
                is_riichi = true;
                is_double_riichi = false;
                riichi_turn = turn;
            }
        }

        turn += 1;
    }

    RolloutOutcome {
        target_won: false,
        reached_target_tenpai,
        any_won: false,
        lost_riichi_stick: realistic && is_riichi,
        score_points: 0,
        score_han: 0,
    }
}

/// Forward Fisher-Yates partial shuffle for just the `prefix` tiles we might draw during
/// a rollout (preserving the exact unseen tail multiset for random uradora & Ron sampling).
fn shuffle_wall_prefix(wall: &mut [Tile], prefix: usize, rng: &mut SmallRng) {
    let n = wall.len();
    let limit = prefix.min(n.saturating_sub(1));
    for i in 0..limit {
        let j = rng.gen_range(i..n);
        wall.swap(i, j);
    }
}

/// Estimates the probability, expected value, and best chasing discard for achieving
/// all selected `target_yaku` from a 14-tile hand.
pub fn estimate_yaku_odds(req: &YakuOddsRequest) -> Result<YakuOddsResult, String> {
    if req.hand14.len() != 14 {
        return Err("estimate_yaku_odds requires exactly 14 tiles".to_string());
    }
    let mut rules = req.rules;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let max_turns = rules.effective_max_turns().clamp(1, 24);
    let turn = req.turn.clamp(1, max_turns);

    // Deduplicate targets preserving order
    let mut targets = Vec::with_capacity(req.target_yaku.len());
    for &y in &req.target_yaku {
        if !targets.contains(&y) {
            targets.push(y);
        }
    }

    if let Err(reason) = check_yaku_compatibility(&targets, &rules, &req.options, turn) {
        return Ok(YakuOddsResult {
            incompatible: true,
            incompatible_reason: Some(reason),
            simulations: 0,
            target_win_prob: 0.0,
            target_tenpai_prob: 0.0,
            target_avg_score: 0.0,
            target_avg_han: 0.0,
            strict_ev: 0.0,
            strict_ev_std_err: 0.0,
            total_win_prob: 0.0,
            total_ev: 0.0,
            total_ev_std_err: 0.0,
            best_discard: None,
            best_discard_target_prob: 0.0,
            candidate_discards: Vec::new(),
        });
    }
    if has_yaku(&targets, Yaku::DoubleRiichi) && req.rules.kita_enabled() && req.kita_dora > 0 {
        return Ok(YakuOddsResult {
            incompatible: true,
            incompatible_reason: Some("double_riichi_turn1_only".to_string()),
            simulations: 0,
            target_win_prob: 0.0,
            target_tenpai_prob: 0.0,
            target_avg_score: 0.0,
            target_avg_han: 0.0,
            strict_ev: 0.0,
            strict_ev_std_err: 0.0,
            total_win_prob: 0.0,
            total_ev: 0.0,
            total_ev_std_err: 0.0,
            best_discard: None,
            best_discard_target_prob: 0.0,
            candidate_discards: Vec::new(),
        });
    }

    let hand14 = HandCounts::from_tiles(&req.hand14)?;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let mut base_discarded_mask = 0u64;
    for &k in &req.discarded_kinds {
        if (k as usize) < NUM_TILES {
            base_discarded_mask |= 1u64 << k;
        }
    }

    let (base_wall, wall_counts) =
        build_remaining_wall(&hand14, &vis, req.visible_akadora & 0x07, &rules);

    let simulations = req.simulations.clamp(MIN_SIMULATIONS, MAX_SIMULATIONS);
    let plan = ChasePlan::from_targets(&targets, &rules);
    let realistic = req.options.ev_model == EvModel::Realistic4p;
    let allow_ron = realistic && req.options.realistic_ron;
    let check_furiten = realistic && req.options.realistic_furiten;

    // 1. Score all distinct root discards using chasing heuristic and select top candidates to simulate
    let (all_root_arr, all_root_len) = distinct_discards(&hand14, &rules);
    let mut scored_roots: Vec<(Tile, HandCounts, u64, f32)> = all_root_arr[..all_root_len]
        .iter()
        .copied()
        .map(|tile| {
            let h13 = apply_discard(&hand14, tile);
            let mask = base_discarded_mask | (1u64 << tile.kind);
            let heur = chasing_heuristic(
                &h13,
                &wall_counts,
                &req.dora_indicators,
                mask,
                &targets,
                &plan,
                &rules,
                allow_ron,
                check_furiten,
                turn,
            );
            (tile, h13, mask, heur)
        })
        .collect();

    scored_roots.sort_by(|a, b| {
        b.3.partial_cmp(&a.3)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                TIE_BREAK_ORDER[a.0.kind as usize].cmp(&TIE_BREAK_ORDER[b.0.kind as usize])
            })
    });

    // Screen top up to 5 heuristic discards using Common Random Numbers
    let top_m = scored_roots.len().min(5);
    let candidates = &scored_roots[..top_m];
    let screen_sims = if top_m <= 1 {
        simulations
    } else {
        (simulations / (top_m as u32 * 2)).clamp(150, 400)
    };

    // Deterministic seed derived from hand + turn + targets unless caller passes explicit seed
    let seed = req.seed.unwrap_or_else(|| {
        let mut h = 0x9E37_79B9_7F4A_7C15u64 ^ (turn as u64);
        for (i, &cnt) in hand14.counts.iter().enumerate() {
            h = h
                .wrapping_mul(6364136223846793005)
                .wrapping_add((cnt as u64) << (i % 7));
        }
        for &y in &targets {
            h = h
                .wrapping_mul(1442695040888963407)
                .wrapping_add((y as u64) + 1);
        }
        h
    });

    let mut wall_rng = SmallRng::seed_from_u64(seed);
    let mut scratch_wall = base_wall.clone();
    let mut stats = vec![RolloutStats::default(); top_m];

    let shuffle_prefix = (max_turns.saturating_sub(turn) as usize) + 8;

    // Phase 1: True Common-Random-Numbers screening across top_m root discards
    // (shared wall shuffle AND shared opponent cutoff/Ron/uradora RNG stream per rollout)
    for sim_idx in 0..screen_sims {
        shuffle_wall_prefix(&mut scratch_wall, shuffle_prefix, &mut wall_rng);
        let sim_step_seed = seed.wrapping_add((sim_idx as u64).wrapping_mul(0xBF58_476D_1CE4_E5B9));
        for (ci, &(_, ref h13, mask, _)) in candidates.iter().enumerate() {
            let mut step_rng = SmallRng::seed_from_u64(sim_step_seed);
            let out = run_single_rollout(
                h13,
                mask,
                &scratch_wall,
                &wall_counts,
                &req.dora_indicators,
                &targets,
                &plan,
                turn,
                req.kita_dora,
                &rules,
                &req.options,
                req.strict_target_only,
                &mut step_rng,
            );
            stats[ci].record(out);
        }
    }

    // Pick best root discard by target_win_prob, then strict_ev, then total_ev, then heuristic
    let is_better_stat = |ci: usize, best: usize, st: &[RolloutStats]| -> bool {
        let a = st[ci];
        let b = st[best];
        if (a.target_win_prob() - b.target_win_prob()).abs() > 1e-4 {
            a.target_win_prob() > b.target_win_prob()
        } else if (a.strict_ev() - b.strict_ev()).abs() > 1.0 {
            a.strict_ev() > b.strict_ev()
        } else if (a.total_ev() - b.total_ev()).abs() > 1.0 {
            a.total_ev() > b.total_ev()
        } else {
            candidates[ci].3 > candidates[best].3
        }
    };

    let refine_candidate = |target_ci: usize,
                            stats: &mut [RolloutStats],
                            scratch_wall: &mut Vec<Tile>,
                            wall_rng: &mut SmallRng| {
        let extra = simulations.saturating_sub(stats[target_ci].runs);
        if extra == 0 {
            return;
        }
        let (_, ref h13, mask, _) = candidates[target_ci];
        let start_runs = stats[target_ci].runs;
        for sim_idx in 0..extra {
            shuffle_wall_prefix(scratch_wall, shuffle_prefix, wall_rng);
            let mut step_rng = SmallRng::seed_from_u64(
                seed.wrapping_add(
                    ((start_runs + sim_idx) as u64).wrapping_mul(0x94D0_49BB_1331_11EB),
                )
                .wrapping_add((target_ci as u64).wrapping_mul(0xBF58_476D_1CE4_E5B9)),
            );
            let out = run_single_rollout(
                h13,
                mask,
                scratch_wall,
                &wall_counts,
                &req.dora_indicators,
                &targets,
                &plan,
                turn,
                req.kita_dora,
                &rules,
                &req.options,
                req.strict_target_only,
                &mut step_rng,
            );
            stats[target_ci].record(out);
        }
    };

    // Phase 2: Iteratively refine the current leader up to full `simulations` until no
    // unrefined candidate has a higher estimated target_win_prob (guarantees best_discard
    // truly beats all runner-ups at full precision).
    let best_idx = loop {
        let mut best = 0usize;
        for ci in 1..top_m {
            if is_better_stat(ci, best, &stats) {
                best = ci;
            }
        }
        if stats[best].runs >= simulations {
            break best;
        }
        refine_candidate(best, &mut stats, &mut scratch_wall, &mut wall_rng);
    };

    let best_st = stats[best_idx];
    let best_tile = candidates[best_idx].0;
    let runs_f = best_st.runs.max(1) as f64;
    let target_win_prob = (best_st.target_wins as f64) / runs_f;
    let target_tenpai_prob = (best_st.target_tenpai as f64) / runs_f;
    let target_avg_score = if best_st.target_wins > 0 {
        best_st.target_score_sum / (best_st.target_wins as f64)
    } else {
        0.0
    };
    let target_avg_han = if best_st.target_wins > 0 {
        best_st.target_han_sum / (best_st.target_wins as f64)
    } else {
        0.0
    };
    let strict_ev = best_st.strict_ev();
    let strict_ev_std_err = best_st.strict_ev_std_err();
    let total_win_prob = (best_st.total_wins as f64) / runs_f;
    let total_ev = best_st.total_ev();
    let total_ev_std_err = best_st.total_ev_std_err();

    let mut runner_ups: Vec<YakuDiscardCandidate> = candidates
        .iter()
        .enumerate()
        .filter(|(ci, _)| *ci != best_idx)
        .map(|(ci, (tile, _, _, _))| YakuDiscardCandidate {
            discard: *tile,
            target_win_prob: stats[ci].target_win_prob(),
            total_ev: stats[ci].total_ev(),
            strict_ev: stats[ci].strict_ev(),
        })
        .collect();
    runner_ups.sort_by(|a, b| {
        b.target_win_prob
            .partial_cmp(&a.target_win_prob)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.strict_ev
                    .partial_cmp(&a.strict_ev)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    let mut cand_summary = Vec::with_capacity(top_m);
    cand_summary.push(YakuDiscardCandidate {
        discard: best_tile,
        target_win_prob,
        total_ev,
        strict_ev,
    });
    cand_summary.extend(runner_ups);

    Ok(YakuOddsResult {
        incompatible: false,
        incompatible_reason: None,
        simulations: best_st.runs,
        target_win_prob,
        target_tenpai_prob,
        target_avg_score,
        target_avg_han,
        strict_ev,
        strict_ev_std_err,
        total_win_prob,
        total_ev,
        total_ev_std_err,
        best_discard: Some(best_tile),
        best_discard_target_prob: target_win_prob,
        candidate_discards: cand_summary,
    })
}
