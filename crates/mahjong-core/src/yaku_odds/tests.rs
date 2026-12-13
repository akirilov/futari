//! Unit tests for target-yaku compatibility validation, 3P Sanma guards, and CRN rollouts.

use super::*;
use crate::ev::EvModel;
use crate::rules::Rules;
use crate::scoring::Yaku;
use crate::shanten::init_tables;
use crate::tile::{parse_mpsz_tiles, NUM_TILES, TILE_5M};

fn make_req(mpsz: &str, targets: Vec<Yaku>, turn: u8, sims: u32) -> YakuOddsRequest {
    YakuOddsRequest {
        hand14: parse_mpsz_tiles(mpsz).expect("valid hand"),
        target_yaku: targets,
        dora_indicators: vec![0],
        visible_outside: vec![0; NUM_TILES],
        visible_akadora: 0,
        discarded_kinds: vec![],
        turn,
        kita_dora: 0,
        rules: Rules::default(),
        options: EvOptions::default(),
        simulations: sims,
        strict_target_only: false,
        seed: Some(42),
    }
}

#[test]
fn test_conflict_detection() {
    let rules = Rules::default();
    let solo_opts = EvOptions::default();
    let r4p_opts = EvOptions {
        ev_model: EvModel::Realistic4p,
        ..EvOptions::default()
    };

    assert!(
        check_yaku_compatibility(&[Yaku::Tanyao, Yaku::Chanta], &rules, &solo_opts, 1).is_err()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Chiitoitsu, Yaku::Pinfu], &rules, &solo_opts, 1).is_err()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Chinitsu, Yaku::Honitsu], &rules, &solo_opts, 1).is_err()
    );
    assert!(check_yaku_compatibility(
        &[Yaku::KokushiMusou, Yaku::Honroutou],
        &rules,
        &solo_opts,
        1
    )
    .is_err());
    assert!(
        check_yaku_compatibility(&[Yaku::Suuankou, Yaku::Tanyao], &rules, &solo_opts, 1).is_err()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Ittsu, Yaku::SanshokuDoujun], &rules, &solo_opts, 1)
            .is_err()
    );

    // Situational conflicts
    assert!(check_yaku_compatibility(&[Yaku::DoubleRiichi], &rules, &solo_opts, 1).is_ok());
    assert!(check_yaku_compatibility(&[Yaku::DoubleRiichi], &rules, &solo_opts, 2).is_err());
    assert!(check_yaku_compatibility(&[Yaku::Houtei], &rules, &solo_opts, 1).is_err());
    assert!(check_yaku_compatibility(&[Yaku::Houtei], &rules, &r4p_opts, 1).is_ok());
    assert!(check_yaku_compatibility(&[Yaku::Haitei, Yaku::Houtei], &rules, &r4p_opts, 1).is_err());
    assert!(
        check_yaku_compatibility(&[Yaku::MenzenTsumo, Yaku::Houtei], &rules, &r4p_opts, 1).is_err()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Toitoi, Yaku::MenzenTsumo], &rules, &r4p_opts, 1).is_err()
    );

    // Toitoi in Solo (Tsumo-only) becomes Suuankou, but is valid in Realistic 4P (closed Ron)
    assert!(check_yaku_compatibility(&[Yaku::Toitoi], &rules, &solo_opts, 1).is_err());
    assert!(check_yaku_compatibility(&[Yaku::Toitoi], &rules, &r4p_opts, 1).is_ok());

    // Valid multi-yaku combos
    assert!(check_yaku_compatibility(
        &[Yaku::Tanyao, Yaku::Pinfu, Yaku::SanshokuDoujun],
        &rules,
        &solo_opts,
        1
    )
    .is_ok());
    assert!(
        check_yaku_compatibility(&[Yaku::Honitsu, Yaku::Chiitoitsu], &rules, &solo_opts, 1).is_ok()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Chinitsu, Yaku::Ittsu], &rules, &solo_opts, 1).is_ok()
    );
    assert!(
        check_yaku_compatibility(&[Yaku::Suuankou, Yaku::Daisangen], &rules, &solo_opts, 1).is_ok()
    );
    assert!(check_yaku_compatibility(
        &[Yaku::Riichi, Yaku::Ippatsu, Yaku::MenzenTsumo, Yaku::Haitei],
        &rules,
        &r4p_opts,
        5
    )
    .is_ok());
}

#[test]
fn test_situational_yaku_odds() {
    init_tables();
    // Already tenpai on 5m/8m after discarding 1z
    let mut req_riichi = make_req("234m345p456s67m55s1z", vec![Yaku::Riichi], 5, 600);
    req_riichi.options.ev_model = EvModel::Realistic4p;
    let res_r = estimate_yaku_odds(&req_riichi).unwrap();
    assert!(!res_r.incompatible);
    assert_eq!(res_r.best_discard.unwrap().kind, 27);
    assert!(
        res_r.target_win_prob > 0.35,
        "riichi win prob={}",
        res_r.target_win_prob
    );

    // Ippatsu on tenpai hand should produce non-zero hits strictly below overall Riichi win prob
    let mut req_ipp = make_req("234m345p456s67m55s1z", vec![Yaku::Ippatsu], 5, 1000);
    req_ipp.options.ev_model = EvModel::Realistic4p;
    let res_ipp = estimate_yaku_odds(&req_ipp).unwrap();
    assert!(!res_ipp.incompatible);
    assert!(
        res_ipp.target_win_prob > 0.02 && res_ipp.target_win_prob < res_r.target_win_prob,
        "ippatsu={}, riichi={}",
        res_ipp.target_win_prob,
        res_r.target_win_prob
    );

    // Double Riichi works on turn 1 and reports incompatible on turn 2
    let req_daburi_t1 = make_req("234m345p456s67m55s1z", vec![Yaku::DoubleRiichi], 1, 500);
    let res_d1 = estimate_yaku_odds(&req_daburi_t1).unwrap();
    assert!(!res_d1.incompatible);
    assert!(res_d1.target_win_prob > 0.30);

    let req_daburi_t2 = make_req("234m345p456s67m55s1z", vec![Yaku::DoubleRiichi], 2, 500);
    let res_d2 = estimate_yaku_odds(&req_daburi_t2).unwrap();
    assert!(res_d2.incompatible);
    assert_eq!(
        res_d2.incompatible_reason.as_deref(),
        Some("double_riichi_turn1_only")
    );

    let mut req_daburi_t1_kita = make_req("111m345p456s67p55s1z", vec![Yaku::DoubleRiichi], 1, 500);
    req_daburi_t1_kita.rules.sanma = true;
    req_daburi_t1_kita.kita_dora = 1;
    let res_d1_kita = estimate_yaku_odds(&req_daburi_t1_kita).unwrap();
    assert!(res_d1_kita.incompatible);
    assert_eq!(
        res_d1_kita.incompatible_reason.as_deref(),
        Some("double_riichi_turn1_only")
    );

    // Haitei and Houtei on turn 17 (1 draw/discard left) in Realistic 4P
    let mut req_haitei = make_req("234m345p456s67m55s1z", vec![Yaku::Haitei], 17, 1000);
    req_haitei.options.ev_model = EvModel::Realistic4p;
    let res_hai = estimate_yaku_odds(&req_haitei).unwrap();
    assert!(!res_hai.incompatible);
    assert!(
        res_hai.target_win_prob > 0.01,
        "haitei={}",
        res_hai.target_win_prob
    );

    let mut req_houtei = make_req("234m345p456s67m55s1z", vec![Yaku::Houtei], 17, 1000);
    req_houtei.options.ev_model = EvModel::Realistic4p;
    let res_hou = estimate_yaku_odds(&req_houtei).unwrap();
    assert!(!res_hou.incompatible);
    assert!(
        res_hou.target_win_prob > 0.01,
        "houtei={}",
        res_hou.target_win_prob
    );
}

#[test]
fn test_chinitsu_near_tenpai_high_odds() {
    init_tables();
    // 13 manzu + 1 honor (1z) -> discarding 1z leaves Chinitsu tenpai!
    let req = make_req("1112345678999m1z", vec![Yaku::Chinitsu], 5, 600);
    let res = estimate_yaku_odds(&req).unwrap();
    assert!(!res.incompatible);
    assert_eq!(res.best_discard.unwrap().kind, 27); // Discard 1z
    assert!(
        res.target_win_prob > 0.75,
        "expected high Chinitsu win prob, got {}",
        res.target_win_prob
    );
    assert!(res.target_avg_han >= 6.0);
    assert!(res.target_tenpai_prob >= res.target_win_prob);
}

#[test]
fn test_tanyao_pinfu_combo() {
    init_tables();
    // Already tenpai for Tanyao + Pinfu after discarding 1z
    let req = make_req(
        "234m345p456s67m55s1z",
        vec![Yaku::Tanyao, Yaku::Pinfu],
        6,
        600,
    );
    let res = estimate_yaku_odds(&req).unwrap();
    assert!(!res.incompatible);
    assert_eq!(res.best_discard.unwrap().kind, 27); // Discard 1z
    assert!(res.target_win_prob > 0.35, "got {}", res.target_win_prob);
    assert!(res.target_tenpai_prob > 0.99);
}

#[test]
fn test_kokushi_tenpai_chooses_simple_discard() {
    init_tables();
    // 13-wait Kokushi + 5m -> discarding 5m leaves 13-wait tenpai!
    let req = make_req("19m19p19s1234567z5m", vec![Yaku::KokushiMusou], 4, 500);
    let res = estimate_yaku_odds(&req).unwrap();
    assert!(!res.incompatible);
    assert_eq!(res.best_discard.unwrap().kind, TILE_5M as u8);
    assert!(res.target_win_prob > 0.90, "got {}", res.target_win_prob);
    assert!(res.target_avg_score >= 32_000.0);
}

#[test]
fn test_realistic_4p_toitoi() {
    init_tables();
    let mut req = make_req("222m555p888s33p66s1z", vec![Yaku::Toitoi], 5, 600);
    req.options.ev_model = EvModel::Realistic4p;
    req.strict_target_only = true;
    let res = estimate_yaku_odds(&req).unwrap();
    assert!(!res.incompatible);
    assert_eq!(res.best_discard.unwrap().kind, 27); // Discard 1z -> shanpon tenpai for 3p/6s
    assert!(
        res.target_win_prob > 0.05,
        "expected Ron Toitoi wins, got {}",
        res.target_win_prob
    );
}

#[test]
fn test_sanma_yaku_odds_sanshoku_conflict_and_pinzu_chinitsu() {
    init_tables();
    // Sanshoku Doujun is impossible in 3-player mahjong (2m-8m removed)
    let mut req_sanshoku = make_req("111p234p567s899s1z1z", vec![Yaku::SanshokuDoujun], 3, 200);
    req_sanshoku.rules.sanma = true;
    let res_s = estimate_yaku_odds(&req_sanshoku).unwrap();
    assert!(res_s.incompatible);
    assert_eq!(
        res_s.incompatible_reason.as_deref(),
        Some("sanma_no_sanshoku_doujun")
    );

    // Pinzu Chinitsu near-tenpai works cleanly in 3P
    let mut req_chin = make_req("1112345678999p1z", vec![Yaku::Chinitsu], 5, 500);
    req_chin.rules.sanma = true;
    req_chin.rules.sanma_kita = true;
    let res_c = estimate_yaku_odds(&req_chin).unwrap();
    assert!(!res_c.incompatible);
    assert_eq!(res_c.best_discard.unwrap().kind, 27);
    assert!(
        res_c.target_win_prob > 0.75,
        "expected high 3P Chinitsu win prob, got {}",
        res_c.target_win_prob
    );
}

#[test]
fn test_realistic_yaku_odds_riichi_stick_and_wait_weights() {
    init_tables();
    // Tenpai for Pinfu on 5m-8m (inner simple 5m has 0.80x Ron weight) on late Turn 15:
    // Realistic mode must deduct -1,000 Riichi stick on losing Riichis, and enabling
    // wait_ron_weight should reduce win probability on an inner-simple wait (4m/7m or 5m/6m).
    let mut req_weighted = make_req("234m234p456s45m99s1z", vec![Yaku::Pinfu], 15, 3000);
    req_weighted.options.ev_model = EvModel::Realistic4p;
    req_weighted.options.realistic_wait_weights = true;
    req_weighted.seed = Some(42);
    let res_w = estimate_yaku_odds(&req_weighted).unwrap();

    let mut req_unweighted = req_weighted.clone();
    req_unweighted.options.realistic_wait_weights = false;
    let res_u = estimate_yaku_odds(&req_unweighted).unwrap();

    // With 3m (0.95x) and 6m (0.80x) waits, wait_ron_weight lowers opponent Ron win rate
    assert!(
        res_w.target_win_prob < res_u.target_win_prob,
        "expected wait_ron_weight to lower inner-simple Pinfu win prob: weighted={} vs unweighted={}",
        res_w.target_win_prob,
        res_u.target_win_prob
    );
    // On a late Turn 15 Riichi with low win probability, Riichi stick deduction makes
    // total_ev noticeably lower than pure win_prob * avg_score
    let pure_win_ev = res_w.target_win_prob * res_w.target_avg_score;
    assert!(
        res_w.strict_ev < pure_win_ev - 400.0,
        "expected Riichi stick deduction on non-winning Riichis: strict_ev={} vs pure={}",
        res_w.strict_ev,
        pure_win_ev
    );
    assert!(
        res_w.total_ev_std_err > 10.0 && res_w.strict_ev_std_err > 10.0,
        "expected non-zero Monte Carlo SE: total_se={}, strict_se={}",
        res_w.total_ev_std_err,
        res_w.strict_ev_std_err
    );

    // Increasing simulations should shrink the Monte Carlo standard error
    let mut req_10k = req_weighted.clone();
    req_10k.simulations = 10_000;
    let res_10k = estimate_yaku_odds(&req_10k).unwrap();
    assert!(
        res_10k.total_ev_std_err < res_w.total_ev_std_err,
        "10k SE ({:.1}) should be smaller than 3k SE ({:.1})",
        res_10k.total_ev_std_err,
        res_w.total_ev_std_err
    );
}

#[test]
fn test_yaku_compatibility_regression_fixes() {
    let rules = Rules::mahjong_soul();
    let opts = EvOptions {
        ev_model: EvModel::Realistic4p,
        ..EvOptions::default()
    };

    // Suukantsu is a Yakuman and unreachable in non-Ankan rollouts
    assert!(check_yaku_compatibility(&[Yaku::Suukantsu, Yaku::Tanyao], &rules, &opts, 5).is_err());
    assert!(check_yaku_compatibility(&[Yaku::Sankantsu], &rules, &opts, 5).is_err());
    assert!(check_yaku_compatibility(&[Yaku::Tenhou], &rules, &opts, 1).is_err());
    assert!(check_yaku_compatibility(&[Yaku::RinshanKaihou], &rules, &opts, 5).is_err());

    // Ryanpeikou + Ittsu is impossible; Suuankou + SuuankouTanki is mutually exclusive
    assert!(check_yaku_compatibility(&[Yaku::Ryanpeikou, Yaku::Ittsu], &rules, &opts, 5).is_err());
    assert!(
        check_yaku_compatibility(&[Yaku::Suuankou, Yaku::SuuankouTanki], &rules, &opts, 5).is_err()
    );

    // 3P Sanma: Tanyao + SanshokuDoukou is impossible (2m..8m removed)
    let mut sanma = rules;
    sanma.sanma = true;
    sanma.sanma_kita = true;
    assert!(
        check_yaku_compatibility(&[Yaku::Tanyao, Yaku::SanshokuDoukou], &sanma, &opts, 5).is_err()
    );

    // 3P Kita: RinshanKaihou is allowed alone / with Riichi, but incompatible with Ippatsu / Haitei / Houtei / Toitoi
    assert!(check_yaku_compatibility(&[Yaku::RinshanKaihou], &sanma, &opts, 5).is_ok());
    assert!(
        check_yaku_compatibility(&[Yaku::Riichi, Yaku::RinshanKaihou], &sanma, &opts, 5).is_ok()
    );
    assert_eq!(
        check_yaku_compatibility(&[Yaku::RinshanKaihou, Yaku::Ippatsu], &sanma, &opts, 5)
            .unwrap_err(),
        "rinshan_ippatsu_conflict"
    );
    assert_eq!(
        check_yaku_compatibility(&[Yaku::RinshanKaihou, Yaku::Haitei], &sanma, &opts, 5)
            .unwrap_err(),
        "rinshan_haitei_conflict"
    );
    assert_eq!(
        check_yaku_compatibility(&[Yaku::RinshanKaihou, Yaku::Houtei], &sanma, &opts, 5)
            .unwrap_err(),
        "tsumo_ron_conflict"
    );
    assert_eq!(
        check_yaku_compatibility(&[Yaku::RinshanKaihou, Yaku::Toitoi], &sanma, &opts, 5)
            .unwrap_err(),
        "toitoi_closed_tsumo_suuankou"
    );

    // Chasing [Riichi, RinshanKaihou] on a 3P Kita tenpai hand must recognize target waits & declare Riichi
    init_tables();
    let mut req = make_req(
        "111m23456788p23s4z",
        vec![Yaku::Riichi, Yaku::RinshanKaihou],
        1,
        1500,
    );
    req.rules = sanma;
    req.options = opts.clone();
    req.seed = Some(4242);
    let res = estimate_yaku_odds(&req).expect("valid rinshan request");
    assert!(!res.incompatible);
    assert!(
        res.target_win_prob > 0.0,
        "Expected nonzero target_win_prob chasing [Riichi, RinshanKaihou] in 3P Kita, got 0.0"
    );

    // Legal 3P Kita [Chiitoitsu, RinshanKaihou] must be accepted
    assert!(
        check_yaku_compatibility(&[Yaku::Chiitoitsu, Yaku::RinshanKaihou], &sanma, &opts, 5)
            .is_ok()
    );
    // All 3 dragons + another regular yaku forces Daisangen Yakuman (overrides regular yaku)
    assert_eq!(
        check_yaku_compatibility(
            &[Yaku::Haku, Yaku::Hatsu, Yaku::Chun, Yaku::Riichi],
            &rules,
            &opts,
            5
        )
        .unwrap_err(),
        "yakuman_overrides_regular"
    );
    // Closed 4-triplet regular hands on Tsumo upgrade to Suuankou Yakuman
    let solo_opts = EvOptions {
        ev_model: EvModel::Solo,
        ..EvOptions::default()
    };
    assert_eq!(
        check_yaku_compatibility(&[Yaku::Honroutou, Yaku::Haku], &rules, &solo_opts, 5)
            .unwrap_err(),
        "toitoi_closed_tsumo_suuankou"
    );
    assert_eq!(
        check_yaku_compatibility(&[Yaku::SanshokuDoukou, Yaku::Haku], &rules, &solo_opts, 5)
            .unwrap_err(),
        "toitoi_closed_tsumo_suuankou"
    );

    // [DoubleRiichi, Ippatsu, Haitei/Houtei] is impossible unless max_turns == 2
    assert_eq!(
        check_yaku_compatibility(
            &[Yaku::DoubleRiichi, Yaku::Ippatsu, Yaku::Haitei],
            &rules,
            &opts,
            1
        )
        .unwrap_err(),
        "double_riichi_turn1_only"
    );
    // [Shousangen, RoundWind, SeatWind] with distinct winds forces Tsuuiisou Yakuman
    let mut distinct_wind_rules = Rules::mahjong_soul();
    distinct_wind_rules.round_wind = crate::rules::Wind::East;
    distinct_wind_rules.seat_wind = crate::rules::Wind::South;
    assert_eq!(
        check_yaku_compatibility(
            &[Yaku::Shousangen, Yaku::RoundWind, Yaku::SeatWind],
            &distinct_wind_rules,
            &opts,
            5
        )
        .unwrap_err(),
        "yakuman_overrides_regular"
    );

    // [Haitei, Ippatsu] under default strict_target_only = false must delay Riichi to turn max_turns - 1
    let mut haitei_ip_req = make_req(
        "234m345p456s67m55s1z",
        vec![Yaku::Haitei, Yaku::Ippatsu],
        1,
        2000,
    );
    haitei_ip_req.strict_target_only = false;
    haitei_ip_req.seed = Some(777);
    let haitei_ip_res = estimate_yaku_odds(&haitei_ip_req).expect("valid haitei+ippatsu req");
    assert!(!haitei_ip_res.incompatible);
    assert!(
        haitei_ip_res.target_win_prob > 0.0,
        "Expected nonzero target_win_prob for [Haitei, Ippatsu] with strict_target_only=false, got 0.0"
    );
}
