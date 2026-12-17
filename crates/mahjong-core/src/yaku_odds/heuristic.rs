//! Target-aware discard heuristic (`chasing_heuristic`) and tenpai wait inspection
//! guiding Monte Carlo rollouts toward the selected combination of target yaku.

use super::compatibility::{has_any, has_yaku, score_matches_targets};
use crate::ev::is_tenpai_furiten;
use crate::rules::Rules;
use crate::scoring::{count_dora_for, score_hand, WinContext, Yaku};
use crate::shanten::{chiitoitsu_shanten, kokushi_shanten, shanten};
use crate::tile::{
    is_dragon, is_green_tile, is_honor, is_simple, is_terminal_or_honor, HandCounts, NUM_TILES,
    TILE_1M, TILE_1P, TILE_1S, TILE_9M, TILE_9P, TILE_9S, TILE_GREEN, TILE_RED, TILE_WHITE,
};

/// Evaluates a 13-tile tenpai hand (`shanten == 0`):
/// returns `(target_wait_outs, total_wait_outs, has_any_target_wait_kind)`.
#[allow(clippy::too_many_arguments)]
pub(super) fn inspect_tenpai_waits(
    hand13: &HandCounts,
    wall_counts: &[u8; NUM_TILES],
    dora_indicators: &[u8],
    targets: &[Yaku],
    plan: &ChasePlan,
    rules: &Rules,
    allow_ron: bool,
    cur_turn: u8,
    kita_dora: u8,
) -> (u8, u8, bool) {
    let mut target_outs = 0u8;
    let mut total_outs = 0u8;
    let mut any_target_kind = false;
    let mut test = hand13.counts;

    let sim_daburi = plan.needs_daburi && cur_turn == 1 && kita_dora == 0 && rules.double_riichi;
    let sim_riichi = plan.needs_riichi || sim_daburi;
    let sim_ippatsu = plan.needs_ippatsu && rules.ippatsu;
    let sim_haitei = plan.needs_haitei_turn && rules.haitei;
    let sim_rinshan = plan.needs_rinshan && rules.kita_enabled();

    for k in 0..NUM_TILES {
        if test[k] >= 4 {
            continue;
        }
        test[k] += 1;
        let wins = shanten(&test) == -1;
        if wins {
            let rem = wall_counts[k];
            let dora = count_dora_for(&test, dora_indicators, rules.sanma, 0);
            // Check Tsumo first
            let ctx_tsumo = WinContext {
                win_tile: k as u8,
                is_tsumo: true,
                is_riichi: sim_riichi,
                is_double_riichi: sim_daburi,
                is_ippatsu: sim_ippatsu,
                is_haitei: sim_haitei,
                is_rinshan: sim_rinshan,
                is_chankan: false,
                is_tenhou: false,
                is_chiihou: false,
                dora,
                akadora: hand13.akadora_count(),
                uradora: 0,
                kita_dora: 0,
                ankans: [0; 4],
                ankan_count: 0,
            };
            let mut matches_target = false;
            let mut valid_win = false;
            if let Some(sc) = score_hand(&test, &ctx_tsumo, rules) {
                valid_win = true;
                if score_matches_targets(&sc, targets) {
                    matches_target = true;
                }
            }
            // If closed Ron is active (e.g. for Toitoi or Houtei), check Ron too
            if allow_ron && !matches_target {
                let ctx_ron = WinContext {
                    is_tsumo: false,
                    ..ctx_tsumo
                };
                if let Some(sc) = score_hand(&test, &ctx_ron, rules) {
                    valid_win = true;
                    if score_matches_targets(&sc, targets) {
                        matches_target = true;
                    }
                }
            }
            if valid_win {
                total_outs = total_outs.saturating_add(rem);
            }
            if matches_target {
                any_target_kind = true;
                target_outs = target_outs.saturating_add(rem);
            }
        }
        test[k] -= 1;
    }

    (target_outs, total_outs, any_target_kind)
}

#[derive(Debug, Clone, Copy)]
pub(super) struct ChasePlan {
    pub(super) has_chiitoi: bool,
    pub(super) has_kokushi: bool,
    pub(super) has_tanyao: bool,
    pub(super) has_chanta_or_junchan: bool,
    pub(super) has_honitsu: bool,
    pub(super) has_chinitsu: bool,
    pub(super) has_chuuren: bool,
    pub(super) has_ittsu: bool,
    pub(super) has_toitoi_or_suuankou: bool,
    pub(super) needs_riichi: bool,
    pub(super) needs_daburi: bool,
    pub(super) needs_ippatsu: bool,
    pub(super) needs_haitei_turn: bool,
    pub(super) needs_rinshan: bool,
    pub(super) round_wind_kind: usize,
    pub(super) seat_wind_kind: usize,
}

impl ChasePlan {
    pub(super) fn from_targets(targets: &[Yaku], rules: &Rules) -> Self {
        let needs_daburi = has_yaku(targets, Yaku::DoubleRiichi);
        let needs_ippatsu = has_yaku(targets, Yaku::Ippatsu);
        Self {
            has_chiitoi: has_yaku(targets, Yaku::Chiitoitsu),
            has_kokushi: has_any(targets, &[Yaku::KokushiMusou, Yaku::Kokushi13Wait]),
            has_tanyao: has_yaku(targets, Yaku::Tanyao),
            has_chanta_or_junchan: has_any(targets, &[Yaku::Chanta, Yaku::Junchan]),
            has_honitsu: has_yaku(targets, Yaku::Honitsu),
            has_chinitsu: has_yaku(targets, Yaku::Chinitsu),
            has_chuuren: has_any(targets, &[Yaku::ChuurenPoutou, Yaku::JunseiChuuren]),
            has_ittsu: has_yaku(targets, Yaku::Ittsu),
            has_toitoi_or_suuankou: has_any(
                targets,
                &[Yaku::Toitoi, Yaku::Suuankou, Yaku::SuuankouTanki],
            ),
            needs_riichi: has_yaku(targets, Yaku::Riichi) || needs_daburi || needs_ippatsu,
            needs_daburi,
            needs_ippatsu,
            needs_haitei_turn: has_any(targets, &[Yaku::Haitei, Yaku::Houtei]),
            needs_rinshan: has_yaku(targets, Yaku::RinshanKaihou),
            round_wind_kind: rules.round_wind.tile_kind(),
            seat_wind_kind: rules.seat_wind.tile_kind(),
        }
    }
}

/// Computes a fast heuristic score (higher is better) for a 13-tile hand chasing `targets`.
#[allow(clippy::too_many_arguments)]
pub(super) fn chasing_heuristic(
    hand13: &HandCounts,
    wall: &[u8; NUM_TILES],
    dora_indicators: &[u8],
    discarded_mask: u64,
    targets: &[Yaku],
    plan: &ChasePlan,
    rules: &Rules,
    allow_ron: bool,
    check_furiten: bool,
    cur_turn: u8,
) -> f32 {
    let c = &hand13.counts;

    // 1. Structural shanten component
    let base_sh = if plan.has_kokushi {
        kokushi_shanten(c)
    } else if plan.has_chiitoi {
        chiitoitsu_shanten(c)
    } else {
        shanten(c)
    };

    // If tenpai, inspect actual winning outs toward the target yaku!
    let mut tenpai_bonus = 0.0f32;
    if base_sh == 0 {
        let (target_outs, total_outs, any_target_kind) = inspect_tenpai_waits(
            hand13,
            wall,
            dora_indicators,
            targets,
            plan,
            rules,
            allow_ron,
            cur_turn,
            0,
        );
        if target_outs > 0 {
            let fur_pen = if check_furiten && is_tenpai_furiten(c, discarded_mask) {
                0.70
            } else {
                1.0
            };
            tenpai_bonus = 60.0 + (target_outs as f32) * 8.0 * fur_pen;
            if target_outs == total_outs {
                tenpai_bonus += 6.0;
            }
        } else if any_target_kind {
            // Valid target tenpai shape, just 0 outs left right now
            tenpai_bonus = 2.0;
        } else {
            // Tenpai for a non-target hand: don't over-reward it over advancing toward the target
            tenpai_bonus = -1.5;
        }
    }

    // 2. Choose joint preferred suit if any single-suit target is active
    //    (in 3P Sanma, Manzu only has 1m and 9m, so skip Manzu for full-suit/sequence targets)
    let min_seq_suit = if rules.sanma { 1usize } else { 0usize };
    let best_suit: Option<usize> = if plan.has_chinitsu || plan.has_honitsu || plan.has_chuuren {
        let mut best_s = min_seq_suit;
        let mut best_cnt = -1i32;
        for s in min_seq_suit..3 {
            let base = s * 9;
            let mut cnt: i32 = c[base..base + 9].iter().map(|&x| x as i32).sum();
            // Small tiebreak for wall richness / Chuuren alignment
            if plan.has_chuuren {
                cnt += c[base].min(3) as i32 + c[base + 8].min(3) as i32;
            }
            if plan.has_ittsu {
                let distinct: i32 = (0..9).filter(|&r| c[base + r] > 0).count() as i32;
                cnt += distinct;
            }
            if cnt > best_cnt {
                best_cnt = cnt;
                best_s = s;
            }
        }
        Some(best_s)
    } else {
        None
    };

    // 3. Per-target structural deficit (lower = closer to target yaku)
    let mut deficit = 0.0f32;

    for &y in targets {
        match y {
            Yaku::Tanyao => {
                let bad: u8 = (0..NUM_TILES)
                    .filter(|&k| !is_simple(k))
                    .map(|k| c[k])
                    .sum();
                deficit += (bad as f32) * 2.2;
            }
            Yaku::Pinfu => {
                let mut pen = 0.0f32;
                for (k, &cnt) in c.iter().enumerate() {
                    if cnt == 0 {
                        continue;
                    }
                    if cnt >= 3 {
                        pen += 2.0;
                    }
                    if is_honor(k) {
                        let is_val =
                            is_dragon(k) || k == plan.round_wind_kind || k == plan.seat_wind_kind;
                        if is_val {
                            pen += (cnt as f32) * 1.4;
                        } else if cnt == 1 {
                            pen += 0.6;
                        }
                    }
                }
                // Reward ryanmen connectors (23..78)
                let mut ryanmen_shapes = 0.0f32;
                for s in 0..3 {
                    let b = s * 9;
                    for r in 1..7 {
                        if c[b + r] > 0 && c[b + r + 1] > 0 {
                            ryanmen_shapes += 0.35;
                        }
                    }
                }
                deficit += pen - ryanmen_shapes.min(2.5);
            }
            Yaku::Iipeikou => {
                let mut best_d = 99.0f32;
                let s_range = match best_suit {
                    Some(s) => s..=s,
                    None => min_seq_suit..=2,
                };
                for s in s_range {
                    let b = s * 9;
                    for r in 0..7 {
                        if plan.has_tanyao && (r == 0 || r == 6) {
                            continue;
                        }
                        if plan.has_chanta_or_junchan && r != 0 && r != 6 {
                            continue;
                        }
                        let mut d = 0.0f32;
                        for j in 0..3 {
                            let k = b + r + j;
                            let need = 2u8.saturating_sub(c[k]);
                            d += need as f32;
                            if c[k] + wall[k] < 2 {
                                d += 12.0;
                            }
                        }
                        if d < best_d {
                            best_d = d;
                        }
                    }
                }
                deficit += best_d * 1.6;
            }
            Yaku::Ryanpeikou => {
                // Find best pair of sequence-pairs (s1, s2)
                let mut seq_defs = [(0usize, 0.0f32); 21];
                let mut n = 0usize;
                let s_range = match best_suit {
                    Some(s) => s..=s,
                    None => min_seq_suit..=2,
                };
                for s in s_range {
                    let b = s * 9;
                    for r in 0..7 {
                        if plan.has_tanyao && (r == 0 || r == 6) {
                            continue;
                        }
                        if plan.has_chanta_or_junchan && r != 0 && r != 6 {
                            continue;
                        }
                        let mut d = 0.0f32;
                        for j in 0..3 {
                            let k = b + r + j;
                            let need = 2u8.saturating_sub(c[k]);
                            d += need as f32;
                            if c[k] + wall[k] < 2 {
                                d += 12.0;
                            }
                        }
                        seq_defs[n] = (b + r, d);
                        n += 1;
                    }
                }
                // Pick top 2 non-overlapping (or valid overlapping with enough tiles)
                let mut best_pair = 99.0f32;
                for i in 0..n {
                    for j in i..n {
                        let k1 = seq_defs[i].0;
                        let k2 = seq_defs[j].0;
                        let same_suit = k1 / 9 == k2 / 9;
                        let overlap = same_suit && k1.abs_diff(k2) < 3;
                        let d = if !overlap {
                            seq_defs[i].1 + seq_defs[j].1
                        } else {
                            // Exact multiset deficit for overlapping double-sequences
                            let mut req = [0u8; 9];
                            let base = (k1 / 9) * 9;
                            for o in 0..3 {
                                req[(k1 % 9) + o] += 2;
                                req[(k2 % 9) + o] += 2;
                            }
                            let mut od = 0.0f32;
                            for (r, &need) in req.iter().enumerate() {
                                if need > 0 {
                                    let k = base + r;
                                    od += need.saturating_sub(c[k]) as f32;
                                    if c[k] + wall[k] < need {
                                        od += 14.0;
                                    }
                                }
                            }
                            od
                        };
                        if d < best_pair {
                            best_pair = d;
                        }
                    }
                }
                deficit += best_pair * 1.4;
            }
            Yaku::RoundWind => {
                deficit += triplet_deficit(c, wall, plan.round_wind_kind) * 2.4;
            }
            Yaku::SeatWind => {
                if !has_yaku(targets, Yaku::RoundWind)
                    || plan.seat_wind_kind != plan.round_wind_kind
                {
                    deficit += triplet_deficit(c, wall, plan.seat_wind_kind) * 2.4;
                }
            }
            Yaku::Haku => deficit += triplet_deficit(c, wall, TILE_WHITE) * 2.4,
            Yaku::Hatsu => deficit += triplet_deficit(c, wall, TILE_GREEN) * 2.4,
            Yaku::Chun => deficit += triplet_deficit(c, wall, TILE_RED) * 2.4,
            Yaku::SanshokuDoujun => {
                let mut best_d = 99.0f32;
                for r in 0..7 {
                    if plan.has_tanyao && (r == 0 || r == 6) {
                        continue;
                    }
                    if plan.has_chanta_or_junchan && r != 0 && r != 6 {
                        continue;
                    }
                    let mut d = 0.0f32;
                    for s in 0..3 {
                        for j in 0..3 {
                            let k = s * 9 + r + j;
                            if c[k] == 0 {
                                d += 1.0;
                                if wall[k] == 0 {
                                    d += 12.0;
                                }
                            }
                        }
                    }
                    if d < best_d {
                        best_d = d;
                    }
                }
                deficit += best_d * 1.9;
            }
            Yaku::SanshokuDoukou => {
                let mut best_d = 99.0f32;
                for r in 0..9 {
                    if plan.has_tanyao && (r == 0 || r == 8) {
                        continue;
                    }
                    if plan.has_chanta_or_junchan && r != 0 && r != 8 {
                        continue;
                    }
                    let mut d = 0.0f32;
                    for s in 0..3 {
                        let k = s * 9 + r;
                        d += triplet_deficit(c, wall, k);
                    }
                    if d < best_d {
                        best_d = d;
                    }
                }
                deficit += best_d * 1.9;
            }
            Yaku::Ittsu => {
                let mut best_d = 99.0f32;
                let s_range = match best_suit {
                    Some(s) => s..=s,
                    None => min_seq_suit..=2,
                };
                for s in s_range {
                    let b = s * 9;
                    let mut d = 0.0f32;
                    for r in 0..9 {
                        let k = b + r;
                        if c[k] == 0 {
                            d += 1.0;
                            if wall[k] == 0 {
                                d += 12.0;
                            }
                        }
                    }
                    if d < best_d {
                        best_d = d;
                    }
                }
                deficit += best_d * 1.9;
            }
            Yaku::Chanta => {
                let mut bad = 0.0f32;
                for s in 0..3 {
                    let b = s * 9;
                    // 4, 5, 6 can never be part of a terminal sequence or terminal triplet
                    bad += (c[b + 3] + c[b + 4] + c[b + 5]) as f32 * 2.4;
                    // 2, 3, 7, 8 without matching terminal are slightly weaker
                    if c[b] == 0 && (c[b + 1] > 0 || c[b + 2] > 0) {
                        bad += 0.3;
                    }
                    if c[b + 8] == 0 && (c[b + 6] > 0 || c[b + 7] > 0) {
                        bad += 0.3;
                    }
                }
                let honors: u8 = c[27..34].iter().sum();
                if honors == 0 {
                    bad += 2.0;
                } else if honors == 1 {
                    bad += 0.8;
                }
                deficit += bad;
            }
            Yaku::Junchan => {
                let mut bad = 0.0f32;
                for s in 0..3 {
                    let b = s * 9;
                    bad += (c[b + 3] + c[b + 4] + c[b + 5]) as f32 * 2.5;
                }
                let honors: u8 = c[27..34].iter().sum();
                bad += (honors as f32) * 2.5;
                deficit += bad;
            }
            Yaku::Chiitoitsu => {
                // Already drives base_sh, add extra penalty for 3+/4 copies of a kind
                let excess: u8 = c.iter().map(|&cnt| cnt.saturating_sub(2)).sum();
                deficit += (excess as f32) * 2.0;
            }
            Yaku::Toitoi | Yaku::Suuankou | Yaku::SuuankouTanki => {
                let (trips, pairs) = count_trips_and_pairs(c);
                let toitoi_sh = 8i32 - 2 * trips - pairs.min(5 - trips);
                deficit += (toitoi_sh.max(0) as f32) * 2.2;
            }
            Yaku::Sanankou => {
                let (trips, pairs) = count_trips_and_pairs(c);
                let need_t = (3 - trips).max(0);
                let usable_p = pairs.min(need_t);
                let san_def = (need_t * 2 - usable_p).max(0);
                deficit += (san_def as f32) * 1.9;
            }
            Yaku::Honroutou => {
                let simples: u8 = (0..27).filter(|&k| is_simple(k)).map(|k| c[k]).sum();
                let (trips, pairs) = count_trips_and_pairs(c);
                deficit += (simples as f32) * 2.5 - (trips as f32) * 0.8 - (pairs as f32) * 0.35;
            }
            Yaku::Shousangen => {
                let mut best_d = 99.0f32;
                for pair_d in 31..34 {
                    let mut d = 2u8.saturating_sub(c[pair_d]) as f32;
                    if c[pair_d] + wall[pair_d] < 2 {
                        d += 14.0;
                    }
                    for other_d in 31..34 {
                        if other_d != pair_d {
                            d += triplet_deficit(c, wall, other_d);
                        }
                    }
                    if d < best_d {
                        best_d = d;
                    }
                }
                deficit += best_d * 2.2;
            }
            Yaku::Daisangen => {
                let mut d = 0.0f32;
                for k in 31..34 {
                    d += triplet_deficit(c, wall, k);
                }
                deficit += d * 2.5;
            }
            Yaku::Shousuushii => {
                let mut best_d = 99.0f32;
                for pair_w in 27..31 {
                    let mut d = 2u8.saturating_sub(c[pair_w]) as f32;
                    if c[pair_w] + wall[pair_w] < 2 {
                        d += 14.0;
                    }
                    for other_w in 27..31 {
                        if other_w != pair_w {
                            d += triplet_deficit(c, wall, other_w);
                        }
                    }
                    if d < best_d {
                        best_d = d;
                    }
                }
                deficit += best_d * 2.4;
            }
            Yaku::Daisuushii => {
                let mut d = 0.0f32;
                for k in 27..31 {
                    d += triplet_deficit(c, wall, k);
                }
                deficit += d * 2.5;
            }
            Yaku::Honitsu => {
                let s = best_suit.unwrap_or(0);
                let b = s * 9;
                let suit_cnt: u8 = c[b..b + 9].iter().sum();
                let honor_cnt: u8 = c[27..34].iter().sum();
                let off_suit = 13u8.saturating_sub(suit_cnt + honor_cnt);
                let mut d = (off_suit as f32) * 2.3;
                if honor_cnt == 0 {
                    d += 2.2;
                } else if honor_cnt == 1 {
                    d += 0.9;
                }
                deficit += d;
            }
            Yaku::Chinitsu => {
                let s = best_suit.unwrap_or(0);
                let b = s * 9;
                let suit_cnt: u8 = c[b..b + 9].iter().sum();
                let off = 13u8.saturating_sub(suit_cnt);
                deficit += (off as f32) * 2.5;
            }
            Yaku::KokushiMusou | Yaku::Kokushi13Wait => {
                // Already drives base_sh via kokushi_shanten
                let non_yao: u8 = (0..NUM_TILES)
                    .filter(|&k| !is_terminal_or_honor(k))
                    .map(|k| c[k])
                    .sum();
                deficit += (non_yao as f32) * 1.5;
            }
            Yaku::Tsuuiisou => {
                let non_honors: u8 = c[0..27].iter().sum();
                let (trips, pairs) = count_trips_and_pairs(c);
                deficit += (non_honors as f32) * 2.6 - (trips as f32) * 0.7 - (pairs as f32) * 0.35;
            }
            Yaku::Chinroutou => {
                let terms: u8 =
                    c[TILE_1M] + c[TILE_9M] + c[TILE_1P] + c[TILE_9P] + c[TILE_1S] + c[TILE_9S];
                let non_terms = 13u8.saturating_sub(terms);
                let (trips, pairs) = count_trips_and_pairs(c);
                deficit += (non_terms as f32) * 2.6 - (trips as f32) * 0.7 - (pairs as f32) * 0.35;
            }
            Yaku::Ryuuiisou => {
                let greens: u8 = (0..NUM_TILES)
                    .filter(|&k| is_green_tile(k))
                    .map(|k| c[k])
                    .sum();
                let non_greens = 13u8.saturating_sub(greens);
                deficit += (non_greens as f32) * 2.6;
            }
            Yaku::ChuurenPoutou | Yaku::JunseiChuuren => {
                let s = best_suit.unwrap_or(0);
                let b = s * 9;
                const REQ: [u8; 9] = [3, 1, 1, 1, 1, 1, 1, 1, 3];
                let mut missing = 0.0f32;
                for (r, &req_cnt) in REQ.iter().enumerate() {
                    let k = b + r;
                    let need = req_cnt.saturating_sub(c[k]);
                    missing += need as f32;
                    if c[k] + wall[k] < req_cnt {
                        missing += 14.0;
                    }
                }
                let suit_cnt: u8 = c[b..b + 9].iter().sum();
                let off = 13u8.saturating_sub(suit_cnt);
                deficit += missing * 2.2 + (off as f32) * 1.4;
            }
            // Situational yaku (Riichi, MenzenTsumo, Ippatsu, Haitei, etc.) -> just play fast
            _ => {}
        }
    }

    // 4. Live tile efficiency tie-breaker (fast O(34) connectivity / pair-live bonus)
    let mut live_bonus = 0.0f32;
    if !plan.has_kokushi && !plan.has_toitoi_or_suuankou && !plan.has_chiitoi {
        for s in 0..3 {
            let b = s * 9;
            for r in 0..9 {
                let k = b + r;
                if c[k] == 0 {
                    continue;
                }
                // Connected neighbors in suit
                if r > 0 && c[k - 1] > 0 {
                    live_bonus += 0.12;
                }
                if r + 1 < 9 && c[k + 1] > 0 {
                    live_bonus += 0.12;
                }
                if r + 2 < 9 && c[k + 2] > 0 {
                    live_bonus += 0.06;
                }
            }
        }
    }
    // Slight preference to keep live pairs/dora when tied
    let dora_cnt = count_dora_for(c, dora_indicators, rules.sanma, 0) + hand13.akadora_count();
    live_bonus += (dora_cnt as f32) * 0.08;

    // Combine: shanten weight + target deficit weight + tenpai bonus
    let sh_weight = if plan.has_kokushi || plan.has_chiitoi {
        5.5
    } else if plan.has_toitoi_or_suuankou {
        2.0
    } else {
        3.2
    };

    tenpai_bonus - (base_sh as f32) * sh_weight - deficit + live_bonus
}

#[inline]
pub(super) fn triplet_deficit(c: &[u8; NUM_TILES], wall: &[u8; NUM_TILES], k: usize) -> f32 {
    let need = 3u8.saturating_sub(c[k]) as f32;
    if c[k] + wall[k] < 3 {
        need + 14.0
    } else {
        need
    }
}

#[inline]
pub(super) fn count_trips_and_pairs(c: &[u8; NUM_TILES]) -> (i32, i32) {
    let mut trips = 0i32;
    let mut pairs = 0i32;
    for &cnt in c {
        if cnt >= 3 {
            trips += 1;
        } else if cnt == 2 {
            pairs += 1;
        }
    }
    (trips, pairs)
}
