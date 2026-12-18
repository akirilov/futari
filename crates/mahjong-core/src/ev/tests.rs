//! Unit and mathematical-invariant regression tests for the EV solver,
//! Classic Solo isolation, Riichi/Dama/Pure-Dama parity, Kita, Ankan, and yaku explanations.

use super::*;
use crate::rules::Rules;
use crate::scoring::Yaku;
use crate::shanten::shanten;
use crate::tile::{HandCounts, Tile, NUM_TILES, TILE_NORTH};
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
        false,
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
        rd_haneman.dama_ev, rd_haneman.riichi_ev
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

    // Classic mode exact 0-EV tie (Turn-17 Haitei Kazoe Yakuman 2233440566778m1z cutting 1z):
    // All 3 waits (2m/5m/8m) hit 13+ Han 48,000 in both Riichi and Dama with 0 stick in Classic
    let h13_classic_tie = HandCounts::from_mpsz("2233440566778m").unwrap();
    let mut vis_classic_tie = [0u8; NUM_TILES];
    vis_classic_tie[5] += 1; // 6m dora indicator -> 7m dora
    for &k in &[
        8usize, 9, 17, 18, 26, 28, 29, 30, 31, 32, 33, 9, 17, 18, 26, 28,
    ] {
        vis_classic_tie[k] += 1;
    }
    let opts_classic = EvOptions {
        ev_model: EvModel::Solo,
        ..EvOptions::default()
    };
    let rd_classic_tie = evaluate_riichi_decision(
        &h13_classic_tie,
        &[5], // 6m
        &vis_classic_tie,
        0,
        1u64 << 27,
        17,
        &rules_s,
        &opts_classic,
    );
    assert!(
        (rd_classic_tie.riichi_ev - rd_classic_tie.dama_ev).abs() < 1e-3,
        "Classic Turn-17 Kazoe Yakuman should be an exact 0-EV tie (up to f32 TurnEval precision): riichi={:.6} vs dama={:.6}",
        rd_classic_tie.riichi_ev,
        rd_classic_tie.dama_ev
    );
    assert!((rd_classic_tie.dama_ev - rd_classic_tie.pure_dama_ev).abs() < 1e-6);
    assert!((rd_classic_tie.riichi_avg_win_score - 48_000.0).abs() < 1e-1);
    assert!((rd_classic_tie.dama_avg_win_score - 48_000.0).abs() < 1e-1);

    // Realistic 4P ~0.05 EV Chiitoitsu tie with distinct Win%/Avg/Yaku profiles:
    // 2244m6688p3355s57z cutting 5z (Turn 10, d=5s -> 6s dora, r=3m6m4p4m2z1z1p5p3m)
    let h14_chii_tie = HandCounts::from_mpsz("2244m6688p3355s57z").unwrap();
    let h13_chii_tie = HandCounts::from_mpsz("2244m6688p3355s7z").unwrap();
    let mut vis_chii_tie = [0u8; NUM_TILES];
    vis_chii_tie[22] += 1; // 5s dora indicator -> 6s dora
    let river_chii = [2usize, 5, 12, 3, 28, 27, 9, 13, 2];
    let mut mask_chii = 1u64 << 31; // cut 5z
    for &k in &river_chii {
        vis_chii_tie[k] += 1;
        mask_chii |= 1u64 << k;
    }
    let rd_chii_tie = evaluate_riichi_decision(
        &h13_chii_tie,
        &[22],
        &vis_chii_tie,
        0,
        mask_chii,
        10,
        &rules_s,
        &opts,
    );
    assert!(
        (rd_chii_tie.riichi_ev - rd_chii_tie.dama_ev).abs() < 1.0,
        "Chiitoitsu Realistic 4P near-tie should be < 1 EV apart: riichi={:.4} vs dama={:.4}",
        rd_chii_tie.riichi_ev,
        rd_chii_tie.dama_ev
    );
    assert!(rd_chii_tie.dama_win_prob > rd_chii_tie.riichi_win_prob + 0.05);
    assert!(rd_chii_tie.riichi_avg_win_score > rd_chii_tie.dama_avg_win_score + 2000.0);
    assert!(rd_chii_tie.dama_ev >= rd_chii_tie.pure_dama_ev - 1e-6);

    let exp_chii_r = explain_discard_yaku_with_pure_dama(
        &h14_chii_tie,
        ExplainActionKind::Discard,
        Tile::normal(31), // 5z
        &[22],
        &vis_chii_tie,
        0,
        mask_chii & !(1u64 << 31),
        10,
        0,
        &[],
        Some(false),
        false,
        &rules_s,
        &opts,
    );
    let exp_chii_d = explain_discard_yaku_with_pure_dama(
        &h14_chii_tie,
        ExplainActionKind::Discard,
        Tile::normal(31),
        &[22],
        &vis_chii_tie,
        0,
        mask_chii & !(1u64 << 31),
        10,
        0,
        &[],
        Some(true),
        false,
        &rules_s,
        &opts,
    );
    let exp_chii_pd = explain_discard_yaku_with_pure_dama(
        &h14_chii_tie,
        ExplainActionKind::Discard,
        Tile::normal(31),
        &[22],
        &vis_chii_tie,
        0,
        mask_chii & !(1u64 << 31),
        10,
        0,
        &[],
        Some(true),
        true,
        &rules_s,
        &opts,
    );
    // Immediate Riichi locks 7z (0% Tanyao), while Dama/Pure Dama swap tankis to unlock >40% Tanyao
    assert!(!exp_chii_r.yaku.iter().any(|y| y.yaku == Yaku::Tanyao));
    let dama_tanyao = exp_chii_d
        .yaku
        .iter()
        .find(|y| y.yaku == Yaku::Tanyao)
        .map(|y| y.prob)
        .unwrap_or(0.0);
    assert!(
        dama_tanyao > 0.40,
        "Dama tanki swaps should unlock >40% Tanyao: {:.3}",
        dama_tanyao
    );
    assert!(!exp_chii_pd.yaku.iter().any(|y| y.yaku == Yaku::Riichi));
    assert!((exp_chii_d.win_prob - rd_chii_tie.dama_win_prob).abs() < 0.005);
    assert!((exp_chii_pd.win_prob - rd_chii_tie.pure_dama_win_prob).abs() < 0.005);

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
    let dec_t1_kita =
        evaluate_riichi_decision_full(&h13_3p, &[31], &vis_k, 0, 0, 1, 1, &[], &rules_3p, &opts);
    let dec_t2_kita =
        evaluate_riichi_decision_full(&h13_3p, &[31], &vis_k, 0, 0, 2, 1, &[], &rules_3p, &opts);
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

#[test]
fn test_classic_solo_bit_for_bit_isolation_from_realistic_options_and_ankan() {
    // Randomize/extremize EVERY realistic_* field while EvModel::Solo is active:
    // Classic Solo outputs must be bit-for-bit identical AND Ankan must be suppressed.
    let rules = Rules::mahjong_soul(); // note: rules.ankan == true
    let h14 = HandCounts::from_mpsz("1111m234p567s88p23p").unwrap();
    let vis = [0u8; NUM_TILES];
    let river = 1u64 << 27;

    let opts_a = EvOptions {
        ev_model: EvModel::Solo,
        furiten_mode: FuritenMode::Penalize,
        furiten_k: 2.8,
        realistic_furiten: true,
        realistic_ron: true,
        realistic_cutoff: true,
        realistic_k_riichi: 3.9,
        realistic_k_dama: 3.9,
        realistic_ippatsu_keep: 0.1,
        realistic_wait_weights: true,
        realistic_seat_adjustments: true,
        compute_open_ev: true,
        table_renchan_bonus: 2_500.0,
        ..EvOptions::default()
    };
    let opts_b = EvOptions {
        ev_model: EvModel::Solo,
        furiten_mode: FuritenMode::Penalize,
        furiten_k: 2.8,
        realistic_furiten: false,
        realistic_ron: false,
        realistic_cutoff: false,
        realistic_k_riichi: 1.0,
        realistic_k_dama: 1.0,
        realistic_ippatsu_keep: 1.0,
        realistic_wait_weights: false,
        realistic_seat_adjustments: false,
        compute_open_ev: false,
        table_renchan_bonus: 0.0,
        ..EvOptions::default()
    };

    let ra = analyze_discards_full(&h14, &[0], &vis, 0, river, 6, 0, &[], &rules, &opts_a, None);
    let rb = analyze_discards_full(&h14, &[0], &vis, 0, river, 6, 0, &[], &rules, &opts_b, None);
    assert!(
        ra.ankan_candidates.is_empty() && rb.ankan_candidates.is_empty(),
        "Classic Solo must never recommend Ankan even when rules.ankan == true"
    );
    assert_eq!(ra.candidates.len(), rb.candidates.len());
    for (a, b) in ra.candidates.iter().zip(rb.candidates.iter()) {
        assert_eq!(a.discard, b.discard);
        assert!(!a.open_ev_computed && !b.open_ev_computed);
        assert_eq!(a.expected_score.to_bits(), b.expected_score.to_bits());
        assert_eq!(a.win_prob.to_bits(), b.win_prob.to_bits());
    }

    // Tenpai Riichi vs Dama + Pure Dama + Explain must also be bit-for-bit identical
    let h13_tenpai = HandCounts::from_mpsz("111m234p567s88p23p").unwrap();
    let da = evaluate_riichi_decision_full(
        &h13_tenpai,
        &[0],
        &vis,
        0,
        1u64 << 9, // 1p in river -> furiten on 1p-4p! (directly tests k_dama leak!)
        8,
        0,
        &[],
        &rules,
        &opts_a,
    );
    let db = evaluate_riichi_decision_full(
        &h13_tenpai,
        &[0],
        &vis,
        0,
        1u64 << 9,
        8,
        0,
        &[],
        &rules,
        &opts_b,
    );
    assert_eq!(da.riichi_ev.to_bits(), db.riichi_ev.to_bits());
    assert_eq!(da.dama_ev.to_bits(), db.dama_ev.to_bits());
    assert_eq!(da.pure_dama_ev.to_bits(), db.pure_dama_ev.to_bits());
    assert_eq!(da.riichi_stick_cost, 0.0);
    assert_eq!(da.dama_stick_cost, 0.0);

    let h14_explain = HandCounts::from_mpsz("111m234p567s88p23p7z").unwrap();
    let ea = explain_discard_yaku_with_pure_dama(
        &h14_explain,
        ExplainActionKind::Discard,
        Tile::new(33, false),
        &[0],
        &vis,
        0,
        1u64 << 9,
        8,
        0,
        &[],
        Some(true),
        true,
        &rules,
        &opts_a,
    );
    let eb = explain_discard_yaku_with_pure_dama(
        &h14_explain,
        ExplainActionKind::Discard,
        Tile::new(33, false),
        &[0],
        &vis,
        0,
        1u64 << 9,
        8,
        0,
        &[],
        Some(true),
        true,
        &rules,
        &opts_b,
    );
    assert_eq!(ea.win_prob.to_bits(), eb.win_prob.to_bits());
    assert_eq!(ea.avg_win_score.to_bits(), eb.avg_win_score.to_bits());

    // Riichi Okuri-kan must be disabled in Classic Solo
    let okuri = evaluate_riichi_ankan_decision(
        &h13_tenpai,
        0,
        false,
        &[27],
        &vis,
        0,
        0,
        8,
        0,
        &[],
        false,
        &rules,
        &opts_a,
    );
    assert!(!okuri.can_ankan);
}

#[test]
fn test_riichi_ankan_continuation_awards_zero_phantom_ippatsu() {
    // Already Riichi-locked when drawing 4th 1m: toggling `rules.ippatsu` must NOT change
    // either tsumogiri_ev or ankan_ev because Ippatsu is already gone / cancelled by Kan.
    let mut rules_on = Rules::mahjong_soul();
    rules_on.ippatsu = true;
    let mut rules_off = rules_on;
    rules_off.ippatsu = false;

    let opts = EvOptions {
        ev_model: EvModel::Realistic4p,
        ..EvOptions::default()
    };
    let h13 = HandCounts::from_mpsz("111m22334p56788s").unwrap();
    let vis = [0u8; NUM_TILES];

    let dec_on = evaluate_riichi_ankan_decision(
        &h13,
        0,
        false,
        &[27],
        &vis,
        0,
        0,
        8,
        0,
        &[],
        false,
        &rules_on,
        &opts,
    );
    let dec_off = evaluate_riichi_ankan_decision(
        &h13,
        0,
        false,
        &[27],
        &vis,
        0,
        0,
        8,
        0,
        &[],
        false,
        &rules_off,
        &opts,
    );
    assert!(dec_on.can_ankan && dec_off.can_ankan);
    assert!(
        (dec_on.tsumogiri_ev - dec_off.tsumogiri_ev).abs() < 1e-6,
        "Tsumogiri continuation must not award phantom Ippatsu: {} vs {}",
        dec_on.tsumogiri_ev,
        dec_off.tsumogiri_ev
    );
    assert!(
        (dec_on.ankan_ev - dec_off.ankan_ev).abs() < 1e-6,
        "Post-Ankan continuation must not award phantom Ippatsu: {} vs {}",
        dec_on.ankan_ev,
        dec_off.ankan_ev
    );

    // Double Riichi flag must lift both tsumogiri_ev and ankan_ev when active
    let dec_daburi = evaluate_riichi_ankan_decision(
        &h13,
        0,
        false,
        &[27],
        &vis,
        0,
        0,
        8,
        0,
        &[],
        true,
        &rules_on,
        &opts,
    );
    assert!(dec_daburi.can_ankan);
    assert!(
        dec_daburi.tsumogiri_ev > dec_on.tsumogiri_ev,
        "Double Riichi must boost Okuri-kan tsumogiri EV: {} vs {}",
        dec_daburi.tsumogiri_ev,
        dec_on.tsumogiri_ev
    );
    assert!(
        dec_daburi.ankan_ev > dec_on.ankan_ev,
        "Double Riichi must boost Okuri-kan ankan EV: {} vs {}",
        dec_daburi.ankan_ev,
        dec_on.ankan_ev
    );

    // Final draw (turn == max_turns, rem_draws == 0): Ankan is illegal in Riichi Mahjong
    let dec_final = evaluate_riichi_ankan_decision(
        &h13,
        0,
        false,
        &[27],
        &vis,
        0,
        0,
        rules_on.effective_max_turns(),
        0,
        &[],
        false,
        &rules_on,
        &opts,
    );
    assert!(!dec_final.can_ankan);
    assert!(!dec_final.recommend_ankan);

    let h14_quad = HandCounts::from_mpsz("1111m22334p56788s").unwrap();
    let res_final = analyze_discards_full(
        &h14_quad,
        &[27],
        &vis,
        0,
        0,
        rules_on.effective_max_turns(),
        0,
        &[],
        &rules_on,
        &opts,
        None,
    );
    assert!(
        res_final.ankan_candidates.is_empty(),
        "Root Ankan must not be offered on the final draw"
    );
}

#[test]
fn test_yakuman_breakdown_reports_zero_dora_and_exact_13_han() {
    // Pure Suuankou tenpai (111m999m111p999p5z) — winning by Riichi Tsumo is Yakuman,
    // which ignores all dora/uradora. avg_han must be 13.0 and avg_dora/avg_uradora == 0.
    let rules = Rules::tenhou();
    let opts = EvOptions {
        ev_model: EvModel::Solo,
        ..EvOptions::default()
    };
    let h14 = HandCounts::from_mpsz("111m999m111p999p56z").unwrap();
    let vis = [0u8; NUM_TILES];
    let exp = explain_discard_yaku_with_pure_dama(
        &h14,
        ExplainActionKind::Discard,
        Tile::normal(32), // discard 6z -> tenpai waiting on 5z (Suuankou Tanki)
        &[8],             // 9m indicator makes 1m dora (3 copies in hand!)
        &vis,
        0,
        0,
        8,
        0,
        &[],
        Some(false),
        false,
        &rules,
        &opts,
    );
    assert!(exp.win_prob > 0.0);
    assert!(
        (exp.avg_han - 13.0).abs() < 1e-6,
        "Single Yakuman must report 13.0 han, got {}",
        exp.avg_han
    );
    assert!(exp.avg_dora < 1e-9 && exp.avg_uradora < 1e-9 && exp.avg_akadora < 1e-9);
}

#[test]
fn test_final_turn_kita_prohibited_and_dama_dp_invariants() {
    let mut sanma = Rules::mahjong_soul();
    sanma.sanma = true;
    sanma.sanma_kita = true;
    let opts = EvOptions {
        ev_model: EvModel::Realistic4p,
        ..EvOptions::default()
    };
    let vis = [0u8; NUM_TILES];

    // 1. Final draw (rem_draws == 0): Kita must NOT be offered in analyze_discards_full or explain
    let h14_kita = HandCounts::from_mpsz("111m23456788p23s4z").unwrap();
    let max_t = sanma.effective_max_turns();
    let res_final = analyze_discards_full(
        &h14_kita,
        &[27],
        &vis,
        0,
        0,
        max_t,
        0,
        &[],
        &sanma,
        &opts,
        None,
    );
    assert!(
        res_final.kita_candidate.is_none(),
        "Kita must not be offered on the final Haitei draw"
    );
    let exp_final = explain_discard_yaku(
        &h14_kita,
        ExplainActionKind::Kita,
        Tile::normal(TILE_NORTH as u8),
        &[27],
        &vis,
        0,
        0,
        max_t,
        0,
        &[],
        None,
        &sanma,
        &opts,
    );
    assert_eq!(exp_final.win_prob, 0.0);

    // 2. Final draw (rem_draws == 0): evaluate_riichi_decision_full must NOT recommend Riichi
    let h13_tenpai = HandCounts::from_mpsz("111m23456788p23s").unwrap();
    let r_final =
        evaluate_riichi_decision_full(&h13_tenpai, &[27], &vis, 0, 0, max_t, 0, &[], &sanma, &opts);
    assert!(!r_final.recommend_riichi);

    // 3. Pure Dama must NEVER fall below static Dama in 3P Sanma with unseen Norths (Kita extraction)
    let solver_3p = super::solver::EvSolver::new(&sanma, &opts, &[27], &vis, 0, 0, &[], 0, None);
    let rem = 10usize;
    let static_3p = solver_3p.eval_tenpai_dama_static(&h13_tenpai, 0, 0)[rem].expected_score as f64;
    let dec_3p = evaluate_riichi_decision_full(
        &h13_tenpai,
        &[27],
        &vis,
        0,
        0,
        max_t - (rem as u8),
        0,
        &[],
        &sanma,
        &opts,
    );
    assert!(
        dec_3p.pure_dama_ev + 1e-2 >= static_3p,
        "3P pure_dama_ev ({:.2}) must be >= static_dama_ev ({:.2})",
        dec_3p.pure_dama_ev,
        static_3p
    );

    // 4. Pure Dama must NEVER fall below static Dama in Classic Solo FuritenMode::Penalize (no horizon compounding!)
    let rules_4p = Rules::mahjong_soul();
    let solo_fur = EvOptions {
        ev_model: EvModel::Solo,
        furiten_mode: FuritenMode::Penalize,
        furiten_k: 3.0,
        ..EvOptions::default()
    };
    let h13_fur = HandCounts::from_mpsz("111m234p567s88p23p").unwrap();
    let river_fur = 1u64 << 9; // 1p in river -> furiten on 1p-4p
    let solver_fur =
        super::solver::EvSolver::new(&rules_4p, &solo_fur, &[0], &vis, 0, 0, &[], 0, None);
    let static_fur =
        solver_fur.eval_tenpai_dama_static(&h13_fur, river_fur, 0)[10].expected_score as f64;
    let dec_fur = evaluate_riichi_decision_full(
        &h13_fur,
        &[0],
        &vis,
        0,
        river_fur,
        8,
        0,
        &[],
        &rules_4p,
        &solo_fur,
    );
    assert!(
        dec_fur.pure_dama_ev + 1e-2 >= static_fur,
        "Solo furiten pure_dama_ev ({:.2}) must be >= static_dama_ev ({:.2})",
        dec_fur.pure_dama_ev,
        static_fur
    );
}

#[test]
fn test_red_five_discard_no_phantom_akadora_and_karaten_tegawari_and_furiten_cache() {
    crate::init_tables();
    let rules = Rules::mahjong_soul();

    // 1. Discarding 0s from nobetan 23450s must NEVER simulate redrawing the discarded 0s
    let h_red = HandCounts::from_mpsz("123m456p789s23450s").unwrap();
    let mut vis = [0u8; NUM_TILES];
    vis[0] = 1; // 1m dora indicator
    let opts = EvOptions {
        ev_model: EvModel::Realistic4p,
        ..EvOptions::default()
    };
    let exp_0s = explain_discard_yaku(
        &h_red,
        ExplainActionKind::Discard,
        Tile::new(22, true),
        &[0],
        &vis,
        0,
        0,
        5,
        0,
        &[],
        Some(false),
        &rules,
        &opts,
    );
    assert!(
        exp_0s.avg_akadora < 1e-9,
        "discarding the sole 0s must produce avg_akadora == 0, got {}",
        exp_0s.avg_akadora
    );
    let ana_red = analyze_discards_full(&h_red, &[0], &vis, 0, 0, 5, 0, &[], &rules, &opts, None);
    let cand_0s = ana_red
        .candidates
        .iter()
        .find(|c| c.discard.kind == 22 && c.discard.is_red)
        .expect("0s candidate");
    let cand_5s = ana_red
        .candidates
        .iter()
        .find(|c| c.discard.kind == 22 && !c.discard.is_red)
        .expect("5s candidate");
    assert!(
        cand_5s.expected_score > cand_0s.expected_score + 100.0,
        "keeping 0s (discarding 5s: {:.1}) must strictly beat discarding 0s ({:.1})",
        cand_5s.expected_score,
        cand_0s.expected_score
    );
    // Parity check: analyze_discards static tenpai EV on furiten 0s matches evaluate_riichi_decision's
    // riichi_ev with AKA_SOU marked visible (while full Dama DP finds furiten-escape tegawari > riichi_ev)
    let rd_0s = evaluate_riichi_decision_full(
        &{
            let mut h13 = h_red;
            h13.remove_tile(Tile::new(22, true)).unwrap();
            h13
        },
        &[0],
        &vis,
        crate::tile::AKA_SOU,
        1u64 << 22,
        5,
        0,
        &[],
        &rules,
        &opts,
    );
    assert!(
        (cand_0s.expected_score - rd_0s.riichi_ev).abs() < 2.0,
        "analyze_discards 0s ({:.2}) must match evaluate_riichi_decision riichi_ev with AKA_SOU visible ({:.2})",
        cand_0s.expected_score,
        rd_0s.riichi_ev
    );
    assert!(
        rd_0s.dama_ev > rd_0s.riichi_ev,
        "full Dama DP should beat furiten Riichi via furiten-escape tegawari ({:.2} vs {:.2})",
        rd_0s.dama_ev,
        rd_0s.riichi_ev
    );

    // 2. Karaten 1-shanten (both 13s and 79s dead -> uk.total_count == 0) with Deep Tegawari
    // (budget = 2) must NOT prematurely return 0.0 EV — 2-step tegawari (4s->cut 1s, 6s->cut 9s)
    // transforms both dead kanchans into live 34s + 67s waiting on live 5s!
    let h_kara = HandCounts::from_mpsz("123m456p1379s225z9m").unwrap();
    let mut vis_kara = [0u8; NUM_TILES];
    vis_kara[19] = 4; // all 2s dead
    vis_kara[25] = 4; // all 8s dead
    let opts_deep = EvOptions {
        ev_model: EvModel::Realistic4p,
        allow_tegawari: true,
        ..EvOptions::default()
    };
    let ana_kara = analyze_discards_full(
        &h_kara,
        &[0],
        &vis_kara,
        0,
        0,
        5,
        0,
        &[],
        &rules,
        &opts_deep,
        None,
    );
    let cut_9m = ana_kara
        .candidates
        .iter()
        .find(|c| c.discard.kind == 8)
        .expect("9m candidate");
    assert!(
        cut_9m.expected_score > 10.0 && cut_9m.win_prob > 0.001,
        "karaten 1-shanten with allow_tegawari must evaluate tegawari draws (> 0 EV), got EV={:.2}, wp={:.4}",
        cut_9m.expected_score,
        cut_9m.win_prob
    );

    // 3. relevant_wait_mask must return ALL_TILES_MASK for 6-unique Chiitoitsu 1-shanten
    // and standard 4-of-a-kind karaten 1-shanten so furiten cache keys never collide
    let h_chiitoi_6u = HandCounts::from_mpsz("1133m5577p99s111z").unwrap();
    assert_eq!(
        super::furiten::relevant_wait_mask(&h_chiitoi_6u.counts, 1, 0),
        super::ALL_TILES_MASK
    );
    let h_quad_kara = HandCounts::from_mpsz("1111m234567p678s").unwrap();
    assert_eq!(
        super::furiten::relevant_wait_mask(&h_quad_kara.counts, 1, 0),
        super::ALL_TILES_MASK
    );
}

#[test]
fn test_tegawari_on_trap_ukeire_draws_9m_beats_9s_and_explain_parity() {
    crate::init_tables();
    let mut rules = Rules::mahjong_soul();
    rules.round_wind = crate::rules::Wind::South;
    rules.seat_wind = crate::rules::Wind::East;
    let h14 = HandCounts::from_mpsz("2344569m45p3489s2m").unwrap();
    let dora = [14u8]; // 6p -> 7p dora
    let mut vis = [0u8; NUM_TILES];
    vis[14] += 1;
    let river = [29u8, 28, 32, 29]; // 3z 2z 6z 3z
    let mut river_mask = 0u64;
    for &k in &river {
        vis[k as usize] += 1;
        river_mask |= 1u64 << k;
    }

    for allow_tegawari in [false, true] {
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            improve_1shanten: true,
            allow_tegawari,
            ..EvOptions::default()
        };
        let res = analyze_discards_full(
            &h14,
            &dora,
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
        let c_9m = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 8)
            .expect("9m candidate");
        let c_9s = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 26)
            .expect("9s candidate");
        assert!(
            !res.truncated,
            "allow_tegawari={} should not truncate (states={})",
            allow_tegawari, res.states_visited
        );
        assert!(
            c_9m.expected_score > c_9s.expected_score,
            "allow_tegawari={}: cutting 9m ({:.2} EV) must beat cutting 9s ({:.2} EV) now that trap ukeire draws (4p/5p/3s/4s) allow same-shanten tegawari",
            allow_tegawari,
            c_9m.expected_score,
            c_9s.expected_score
        );

        // Verify explain_discard_yaku stays in exact parity with solver on BOTH 9m and 9s
        for (kind, cand) in [(8u8, c_9m), (26u8, c_9s)] {
            let exp = explain_discard_yaku(
                &h14,
                ExplainActionKind::Discard,
                Tile::normal(kind),
                &dora,
                &vis,
                0,
                river_mask,
                5,
                0,
                &[],
                None,
                &rules,
                &opts,
            );
            assert!(
                (exp.win_prob - cand.win_prob).abs() < 0.003,
                "allow_tegawari={} kind={}: explain win_prob {:.4} vs solver {:.4}",
                allow_tegawari,
                kind,
                exp.win_prob,
                cand.win_prob
            );
            assert!(
                (exp.tenpai_prob - cand.tenpai_prob).abs() < 0.005,
                "allow_tegawari={} kind={}: explain tenpai_prob {:.4} vs solver {:.4}",
                allow_tegawari,
                kind,
                exp.tenpai_prob,
                cand.tenpai_prob
            );
        }
    }

    // Sibling non-terminal kanchan variant (68s instead of 89s — zero terminals in the weak block):
    // Cutting floating 9m must STILL beat cutting 8s in both Standard and Deep Tegawari because
    // uk.tiles same-shanten tegawari is not gated on yaochuu shedding.
    let h14_kanchan = HandCounts::from_mpsz("2344569m45p3468s2m").unwrap();
    for allow_tegawari in [false, true] {
        let opts = EvOptions {
            ev_model: EvModel::Realistic4p,
            improve_1shanten: true,
            allow_tegawari,
            ..EvOptions::default()
        };
        let res = analyze_discards_full(
            &h14_kanchan,
            &dora,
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
        let c_9m = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 8)
            .expect("9m candidate");
        let c_8s = res
            .candidates
            .iter()
            .find(|c| c.discard.kind == 25)
            .expect("8s candidate");
        assert!(
            !res.truncated,
            "kanchan sibling allow_tegawari={} should not truncate (states={})",
            allow_tegawari, res.states_visited
        );
        assert!(
            c_9m.expected_score > c_8s.expected_score,
            "kanchan sibling allow_tegawari={}: cutting 9m ({:.2} EV) must beat cutting 8s ({:.2} EV)",
            allow_tegawari,
            c_9m.expected_score,
            c_8s.expected_score
        );
    }
}
