//! Static closed-hand compatibility validation for multi-yaku chasing targets
//! and scored-hand target matching (including natural yakuman/higher-yaku upgrades).

use crate::ev::{EvModel, EvOptions};
use crate::rules::{PracticeMode, Rules};
use crate::scoring::{ScoreResult, Yaku};

pub(super) fn is_yakuman(y: Yaku) -> bool {
    matches!(
        y,
        Yaku::Tenhou
            | Yaku::Chiihou
            | Yaku::KokushiMusou
            | Yaku::Kokushi13Wait
            | Yaku::Suuankou
            | Yaku::SuuankouTanki
            | Yaku::Daisangen
            | Yaku::Shousuushii
            | Yaku::Daisuushii
            | Yaku::Tsuuiisou
            | Yaku::Chinroutou
            | Yaku::Ryuuiisou
            | Yaku::ChuurenPoutou
            | Yaku::JunseiChuuren
            | Yaku::Suukantsu
    )
}

pub(super) fn has_yaku(targets: &[Yaku], y: Yaku) -> bool {
    targets.contains(&y)
}

pub(super) fn has_any(targets: &[Yaku], list: &[Yaku]) -> bool {
    list.iter().any(|y| targets.contains(y))
}

/// Validates whether a set of target yaku can coexist in a single closed-hand Riichi win
/// under the given rules, EV model, and current `turn`. Returns `Err(reason_key)` when impossible.
pub fn check_yaku_compatibility(
    targets: &[Yaku],
    rules: &Rules,
    options: &EvOptions,
    turn: u8,
) -> Result<(), String> {
    if targets.is_empty() {
        return Err("no_yaku_selected".to_string());
    }

    // Deduplicate check
    let mut uniq = Vec::with_capacity(targets.len());
    for &y in targets {
        if !uniq.contains(&y) {
            uniq.push(y);
        }
    }

    // 1. Yakuman vs Regular Yaku (scoring returns Yakuman without regular yaku)
    let any_yakuman = uniq.iter().any(|&y| is_yakuman(y));
    let any_regular = uniq.iter().any(|&y| !is_yakuman(y));
    if any_yakuman && any_regular {
        return Err("yakuman_overrides_regular".to_string());
    }

    // 2. Kokushi is exclusive of all other yaku
    if has_any(&uniq, &[Yaku::KokushiMusou, Yaku::Kokushi13Wait]) && uniq.len() > 1 {
        return Err("kokushi_exclusive".to_string());
    }

    // 3. Situational rules & Ron/Tsumo requirements
    let allow_ron = options.ev_model == EvModel::Realistic4p && options.realistic_ron;
    // Rollouts start after Turn-1 discard and never call Ankan, so these yaku are unreachable.
    if has_any(
        &uniq,
        &[
            Yaku::Sankantsu,
            Yaku::Suukantsu,
            Yaku::Tenhou,
            Yaku::Chiihou,
            Yaku::Chankan,
        ],
    ) {
        return Err("yaku_unreachable_in_rollout".to_string());
    }
    if has_yaku(&uniq, Yaku::RinshanKaihou) {
        if !rules.kita_enabled() {
            return Err("rinshan_requires_kita".to_string());
        }
        if has_yaku(&uniq, Yaku::Ippatsu) {
            return Err("rinshan_ippatsu_conflict".to_string());
        }
        if has_yaku(&uniq, Yaku::Haitei) {
            return Err("rinshan_haitei_conflict".to_string());
        }
        if has_yaku(&uniq, Yaku::Houtei) {
            return Err("tsumo_ron_conflict".to_string());
        }
    }
    if has_yaku(&uniq, Yaku::DoubleRiichi) && (!rules.double_riichi || turn > 1) {
        return Err("double_riichi_turn1_only".to_string());
    }
    if has_yaku(&uniq, Yaku::DoubleRiichi)
        && has_yaku(&uniq, Yaku::Ippatsu)
        && has_any(&uniq, &[Yaku::Haitei, Yaku::Houtei])
        && rules.effective_max_turns() != 2
    {
        return Err("double_riichi_turn1_only".to_string());
    }
    if has_yaku(&uniq, Yaku::Ippatsu) && !rules.ippatsu {
        return Err("ippatsu_disabled".to_string());
    }
    if has_any(&uniq, &[Yaku::Haitei, Yaku::Houtei]) && !rules.haitei {
        return Err("haitei_disabled".to_string());
    }
    if has_yaku(&uniq, Yaku::Houtei) && !allow_ron {
        return Err("houtei_requires_ron".to_string());
    }
    if has_yaku(&uniq, Yaku::Haitei) && has_yaku(&uniq, Yaku::Houtei) {
        return Err("haitei_houtei_conflict".to_string());
    }
    if has_yaku(&uniq, Yaku::MenzenTsumo) && has_yaku(&uniq, Yaku::Houtei) {
        return Err("tsumo_ron_conflict".to_string());
    }
    // Closed-hand Toitoi on Tsumo (or in Solo Tsumo-only mode) always becomes Suuankou
    if has_yaku(&uniq, Yaku::Toitoi)
        && (!allow_ron
            || has_any(
                &uniq,
                &[Yaku::MenzenTsumo, Yaku::Haitei, Yaku::RinshanKaihou],
            ))
    {
        return Err("toitoi_closed_tsumo_suuankou".to_string());
    }

    // 4. Ryanpeikou supersedes Iipeikou
    if has_yaku(&uniq, Yaku::Iipeikou) && has_yaku(&uniq, Yaku::Ryanpeikou) {
        return Err("ryanpeikou_supersedes_iipeikou".to_string());
    }

    // 5. Chanta vs Junchan (Junchan supersedes Chanta)
    if has_yaku(&uniq, Yaku::Chanta) && has_yaku(&uniq, Yaku::Junchan) {
        return Err("junchan_supersedes_chanta".to_string());
    }

    // 6. Honitsu vs Chinitsu
    if has_yaku(&uniq, Yaku::Honitsu) && has_yaku(&uniq, Yaku::Chinitsu) {
        return Err("flush_conflict".to_string());
    }

    // 7. Chiitoitsu conflicts with all 4-meld yaku
    if has_yaku(&uniq, Yaku::Chiitoitsu) {
        let allowed_with_chiitoi = [
            Yaku::Chiitoitsu,
            Yaku::Tanyao,
            Yaku::Honroutou,
            Yaku::Honitsu,
            Yaku::Chinitsu,
            Yaku::Riichi,
            Yaku::DoubleRiichi,
            Yaku::Ippatsu,
            Yaku::MenzenTsumo,
            Yaku::Haitei,
            Yaku::Houtei,
            Yaku::RinshanKaihou,
        ];
        if uniq.iter().any(|y| !allowed_with_chiitoi.contains(y)) {
            return Err("chiitoitsu_incompatible".to_string());
        }
    }

    // 8. Tanyao conflicts with terminal/honor yaku
    if has_yaku(&uniq, Yaku::Tanyao) {
        let tanyao_conflicts = [
            Yaku::RoundWind,
            Yaku::SeatWind,
            Yaku::Haku,
            Yaku::Hatsu,
            Yaku::Chun,
            Yaku::Ittsu,
            Yaku::Chanta,
            Yaku::Honroutou,
            Yaku::Shousangen,
            Yaku::Honitsu,
            Yaku::Junchan,
        ];
        if has_any(&uniq, &tanyao_conflicts) {
            return Err("tanyao_conflict".to_string());
        }
    }

    // 9. Pinfu conflicts with triplet / honor-meld yaku
    if has_yaku(&uniq, Yaku::Pinfu) {
        let pinfu_conflicts = [
            Yaku::RoundWind,
            Yaku::SeatWind,
            Yaku::Haku,
            Yaku::Hatsu,
            Yaku::Chun,
            Yaku::Toitoi,
            Yaku::Sanankou,
            Yaku::SanshokuDoukou,
            Yaku::Honroutou,
            Yaku::Shousangen,
        ];
        if has_any(&uniq, &pinfu_conflicts) {
            return Err("pinfu_conflict".to_string());
        }
    }

    // 10. Chinitsu conflicts with honor or multi-suit yaku
    if has_yaku(&uniq, Yaku::Chinitsu) {
        let chinitsu_conflicts = [
            Yaku::RoundWind,
            Yaku::SeatWind,
            Yaku::Haku,
            Yaku::Hatsu,
            Yaku::Chun,
            Yaku::SanshokuDoujun,
            Yaku::SanshokuDoukou,
            Yaku::Shousangen,
            Yaku::Honroutou,
            Yaku::Chanta,
        ];
        if has_any(&uniq, &chinitsu_conflicts) {
            return Err("chinitsu_conflict".to_string());
        }
    }

    // 11. Honitsu conflicts with multi-suit or no-honor yaku
    if has_yaku(&uniq, Yaku::Honitsu) {
        let honitsu_conflicts = [Yaku::SanshokuDoujun, Yaku::SanshokuDoukou, Yaku::Junchan];
        if has_any(&uniq, &honitsu_conflicts) {
            return Err("honitsu_conflict".to_string());
        }
    }

    // 12. Junchan conflicts with honor yaku, Ittsu, Toitoi, Honroutou
    if has_yaku(&uniq, Yaku::Junchan) {
        let junchan_conflicts = [
            Yaku::RoundWind,
            Yaku::SeatWind,
            Yaku::Haku,
            Yaku::Hatsu,
            Yaku::Chun,
            Yaku::Shousangen,
            Yaku::Ittsu,
            Yaku::Toitoi,
            Yaku::Honroutou,
        ];
        if has_any(&uniq, &junchan_conflicts) {
            return Err("junchan_conflict".to_string());
        }
    }

    // 13. Chanta conflicts with Ittsu, Toitoi, Honroutou
    if has_yaku(&uniq, Yaku::Chanta)
        && has_any(&uniq, &[Yaku::Ittsu, Yaku::Toitoi, Yaku::Honroutou])
    {
        return Err("chanta_conflict".to_string());
    }

    // 14. Honroutou conflicts with sequence yaku
    if has_yaku(&uniq, Yaku::Honroutou)
        && has_any(
            &uniq,
            &[
                Yaku::Iipeikou,
                Yaku::Ryanpeikou,
                Yaku::SanshokuDoujun,
                Yaku::Ittsu,
            ],
        )
    {
        return Err("honroutou_conflict".to_string());
    }

    // 15. SanshokuDoujun + Ittsu / Ryanpeikou, and Ryanpeikou + Ittsu (2 identical pairs cannot form 123+456+789)
    if has_yaku(&uniq, Yaku::SanshokuDoujun)
        && has_any(
            &uniq,
            &[Yaku::Ittsu, Yaku::Ryanpeikou, Yaku::SanshokuDoukou],
        )
    {
        return Err("meld_budget_exceeded".to_string());
    }
    if has_yaku(&uniq, Yaku::Ryanpeikou) && has_yaku(&uniq, Yaku::Ittsu) {
        return Err("meld_budget_exceeded".to_string());
    }

    // 16. Yakuman pair compatibility
    if any_yakuman && uniq.len() > 1 {
        // Suuankou and Suuankou Tanki are mutually exclusive (single vs double-yakuman variant)
        if has_yaku(&uniq, Yaku::Suuankou) && has_yaku(&uniq, Yaku::SuuankouTanki) {
            return Err("yakuman_incompatible".to_string());
        }
        // Chuuren is incompatible with every other yakuman
        if has_any(&uniq, &[Yaku::ChuurenPoutou, Yaku::JunseiChuuren]) {
            return Err("yakuman_incompatible".to_string());
        }
        // Shousuushii and Daisuushii are mutually exclusive
        if has_yaku(&uniq, Yaku::Shousuushii) && has_yaku(&uniq, Yaku::Daisuushii) {
            return Err("yakuman_incompatible".to_string());
        }
        // Chinroutou cannot combine with honors or green
        if has_yaku(&uniq, Yaku::Chinroutou)
            && has_any(
                &uniq,
                &[
                    Yaku::Daisangen,
                    Yaku::Shousuushii,
                    Yaku::Daisuushii,
                    Yaku::Tsuuiisou,
                    Yaku::Ryuuiisou,
                ],
            )
        {
            return Err("yakuman_incompatible".to_string());
        }
        // Tsuuiisou cannot combine with Ryuuiisou (only 1 green honor tile: Hatsu)
        if has_yaku(&uniq, Yaku::Tsuuiisou) && has_yaku(&uniq, Yaku::Ryuuiisou) {
            return Err("yakuman_incompatible".to_string());
        }
        // Ryuuiisou cannot combine with Daisangen or Wind yakuman
        if has_yaku(&uniq, Yaku::Ryuuiisou)
            && has_any(
                &uniq,
                &[Yaku::Daisangen, Yaku::Shousuushii, Yaku::Daisuushii],
            )
        {
            return Err("yakuman_incompatible".to_string());
        }
        // Daisangen (3 dragon trips) cannot combine with Shousuushii (3 wind trips) or Daisuushii (4 wind trips)
        if has_yaku(&uniq, Yaku::Daisangen)
            && has_any(&uniq, &[Yaku::Shousuushii, Yaku::Daisuushii])
        {
            return Err("yakuman_incompatible".to_string());
        }
    }

    // 17. Meld slot budget check (4 melds maximum in standard hand)
    if !has_yaku(&uniq, Yaku::Chiitoitsu)
        && !has_any(&uniq, &[Yaku::KokushiMusou, Yaku::Kokushi13Wait])
    {
        let same_wind = rules.round_wind == rules.seat_wind;
        let wind_trips = match (
            has_yaku(&uniq, Yaku::RoundWind),
            has_yaku(&uniq, Yaku::SeatWind),
        ) {
            (true, true) => {
                if same_wind {
                    1
                } else {
                    2
                }
            }
            (true, false) | (false, true) => 1,
            (false, false) => 0,
        };
        let explicit_dragons = (has_yaku(&uniq, Yaku::Haku) as u8)
            + (has_yaku(&uniq, Yaku::Hatsu) as u8)
            + (has_yaku(&uniq, Yaku::Chun) as u8);
        // All 3 dragons force Daisangen Yakuman in scoring.rs, which overrides all regular yaku
        if !any_yakuman
            && explicit_dragons == 3
            && uniq.len() > 3
            && !has_yaku(&uniq, Yaku::Shousangen)
        {
            return Err("yakuman_overrides_regular".to_string());
        }
        let dragon_trips = if has_yaku(&uniq, Yaku::Daisangen) {
            3
        } else if has_yaku(&uniq, Yaku::Shousangen) {
            // Shousangen requires 2 dragon trips + 1 dragon pair, so all 3 dragon trips is impossible (that's Daisangen)
            if explicit_dragons == 3 {
                return Err("shousangen_conflict".to_string());
            }
            explicit_dragons.max(2)
        } else {
            explicit_dragons
        };

        let wind_yakuman_trips = if has_yaku(&uniq, Yaku::Daisuushii) {
            4
        } else if has_yaku(&uniq, Yaku::Shousuushii) {
            3
        } else {
            0
        };
        let total_honor_trips = wind_trips.max(wind_yakuman_trips) + dragon_trips;
        // 4 honor triplets + Shousangen dragon pair forces Tsuuiisou Yakuman, overriding regular yaku
        if !any_yakuman && total_honor_trips == 4 && has_yaku(&uniq, Yaku::Shousangen) {
            return Err("yakuman_overrides_regular".to_string());
        }
        let suited_trips = if has_yaku(&uniq, Yaku::SanshokuDoukou) {
            3
        } else {
            0
        };
        let min_trips = (total_honor_trips + suited_trips).max(
            if has_any(&uniq, &[Yaku::Toitoi, Yaku::Suuankou, Yaku::SuuankouTanki]) {
                4
            } else if has_yaku(&uniq, Yaku::Sanankou) {
                3
            } else {
                0
            },
        );

        let mut min_seqs = 0u8;
        if has_yaku(&uniq, Yaku::Pinfu) || has_yaku(&uniq, Yaku::Ryanpeikou) {
            min_seqs = 4;
        } else {
            if has_yaku(&uniq, Yaku::SanshokuDoujun) || has_yaku(&uniq, Yaku::Ittsu) {
                min_seqs = min_seqs.max(3);
            }
            if has_yaku(&uniq, Yaku::Iipeikou) {
                min_seqs = min_seqs.max(2);
            }
            if has_yaku(&uniq, Yaku::Chanta) || has_yaku(&uniq, Yaku::Junchan) {
                min_seqs = min_seqs.max(1);
            }
        }

        // Ittsu + Iipeikou needs 3 distinct seqs + 2 identical seqs = 4 seqs minimum (123,123,456,789) -> fits in 4!
        if has_yaku(&uniq, Yaku::Ittsu) && has_yaku(&uniq, Yaku::Iipeikou) {
            min_seqs = min_seqs.max(4);
        }
        // SanshokuDoujun + Iipeikou needs 4 seqs (e.g. 234m 234m 234p 234s) -> fits in 4!
        if has_yaku(&uniq, Yaku::SanshokuDoujun) && has_yaku(&uniq, Yaku::Iipeikou) {
            min_seqs = min_seqs.max(4);
        }

        if min_trips + min_seqs > 4 {
            return Err("meld_budget_exceeded".to_string());
        }

        // Any closed 4-triplet regular hand on Tsumo unconditionally upgrades to Suuankou Yakuman
        // (scoring.rs discards all regular yaku on Yakuman), making the regular target unreachable.
        let forces_closed_tsumo = !allow_ron
            || has_any(
                &uniq,
                &[Yaku::MenzenTsumo, Yaku::Haitei, Yaku::RinshanKaihou],
            );
        let forces_four_trips = min_trips == 4
            || (min_trips >= 1
                && (has_yaku(&uniq, Yaku::Honroutou) || rules.mode == PracticeMode::Kokushi));
        if !any_yakuman && forces_closed_tsumo && forces_four_trips {
            return Err("toitoi_closed_tsumo_suuankou".to_string());
        }
    }

    // 18. 3P Sanma & Practice mode wall restrictions (impossible to draw missing suits/honors)
    if rules.sanma && has_yaku(&uniq, Yaku::SanshokuDoujun) {
        return Err("sanma_no_sanshoku_doujun".to_string());
    }
    if rules.sanma && has_yaku(&uniq, Yaku::Tanyao) && has_yaku(&uniq, Yaku::SanshokuDoukou) {
        // 3P drops 2m..8m, so SanshokuDoukou can only use 1s/9s (terminals), incompatible with Tanyao
        return Err("tanyao_terminal_conflict".to_string());
    }
    match rules.mode {
        PracticeMode::Chinitsu => {
            // Only Manzu (1m-9m) exists in the deck
            if has_any(
                &uniq,
                &[
                    Yaku::RoundWind,
                    Yaku::SeatWind,
                    Yaku::Haku,
                    Yaku::Hatsu,
                    Yaku::Chun,
                    Yaku::SanshokuDoujun,
                    Yaku::SanshokuDoukou,
                    Yaku::Shousangen,
                    Yaku::Honitsu,
                    Yaku::Chanta,
                    Yaku::Honroutou,
                    Yaku::KokushiMusou,
                    Yaku::Kokushi13Wait,
                    Yaku::Daisangen,
                    Yaku::Shousuushii,
                    Yaku::Daisuushii,
                    Yaku::Tsuuiisou,
                    Yaku::Chinroutou,
                    Yaku::Ryuuiisou,
                ],
            ) {
                return Err("mode_pool_conflict".to_string());
            }
        }
        PracticeMode::Honitsu => {
            // Only Manzu + Honors exist in the deck
            if has_any(
                &uniq,
                &[
                    Yaku::SanshokuDoujun,
                    Yaku::SanshokuDoukou,
                    Yaku::Chinroutou,
                    Yaku::KokushiMusou,
                    Yaku::Kokushi13Wait,
                    Yaku::Ryuuiisou,
                ],
            ) {
                return Err("mode_pool_conflict".to_string());
            }
        }
        PracticeMode::Kokushi => {
            // Only terminals + honors exist in the deck (no simples 2..8!)
            if has_any(
                &uniq,
                &[
                    Yaku::Tanyao,
                    Yaku::Pinfu,
                    Yaku::Iipeikou,
                    Yaku::Ryanpeikou,
                    Yaku::SanshokuDoujun,
                    Yaku::Ittsu,
                    Yaku::Chanta,
                    Yaku::Junchan,
                    Yaku::Chinitsu,
                    Yaku::Ryuuiisou,
                    Yaku::ChuurenPoutou,
                    Yaku::JunseiChuuren,
                ],
            ) {
                return Err("mode_pool_conflict".to_string());
            }
        }
        PracticeMode::Normal => {}
    }

    Ok(())
}

/// Returns true if `score` satisfies all requested `targets` (allowing natural upgrades like
/// SuuankouTanki for Suuankou, Kokushi13Wait for KokushiMusou, Ryanpeikou for Iipeikou, and
/// yakuman hands that strictly imply lower yaku such as Chuuren Poutou for Chinitsu).
pub(super) fn score_matches_targets(score: &ScoreResult, targets: &[Yaku]) -> bool {
    targets.iter().all(|&req| {
        score.yaku.iter().any(|entry| match req {
            Yaku::KokushiMusou => {
                matches!(entry.yaku, Yaku::KokushiMusou | Yaku::Kokushi13Wait)
            }
            Yaku::Suuankou => matches!(entry.yaku, Yaku::Suuankou | Yaku::SuuankouTanki),
            Yaku::ChuurenPoutou => {
                matches!(entry.yaku, Yaku::ChuurenPoutou | Yaku::JunseiChuuren)
            }
            Yaku::Chinitsu => matches!(
                entry.yaku,
                Yaku::Chinitsu | Yaku::ChuurenPoutou | Yaku::JunseiChuuren
            ),
            Yaku::Toitoi => matches!(
                entry.yaku,
                Yaku::Toitoi
                    | Yaku::Suuankou
                    | Yaku::SuuankouTanki
                    | Yaku::Chinroutou
                    | Yaku::Daisuushii
            ),
            Yaku::Sanankou => matches!(
                entry.yaku,
                Yaku::Sanankou | Yaku::Suuankou | Yaku::SuuankouTanki
            ),
            Yaku::Honroutou => matches!(
                entry.yaku,
                Yaku::Honroutou | Yaku::Chinroutou | Yaku::Tsuuiisou
            ),
            Yaku::Haku => matches!(entry.yaku, Yaku::Haku | Yaku::Daisangen),
            Yaku::Hatsu => matches!(entry.yaku, Yaku::Hatsu | Yaku::Daisangen),
            Yaku::Chun => matches!(entry.yaku, Yaku::Chun | Yaku::Daisangen),
            Yaku::Shousangen => matches!(entry.yaku, Yaku::Shousangen | Yaku::Daisangen),
            Yaku::Shousuushii => matches!(entry.yaku, Yaku::Shousuushii | Yaku::Daisuushii),
            Yaku::Riichi => matches!(entry.yaku, Yaku::Riichi | Yaku::DoubleRiichi),
            Yaku::Iipeikou => matches!(entry.yaku, Yaku::Iipeikou | Yaku::Ryanpeikou),
            other => entry.yaku == other,
        })
    })
}
