use crate::ev::{
    effective_cutoff_hazard, effective_realistic_k_riichi, is_tenpai_furiten, wait_ron_weight,
    EvModel, EvOptions, RIICHI_STICK_COST,
};
use crate::rules::{PracticeMode, Rules};
use crate::scoring::{count_dora_for, score_hand, ScoreResult, WinContext, Yaku};
use crate::shanten::{chiitoitsu_shanten, kokushi_shanten, shanten};
use crate::tile::{
    is_dragon, is_honor, is_simple, is_terminal_or_honor, kind_akadora_bit, HandCounts, Tile,
    NUM_TILES, TIE_BREAK_ORDER, TILE_1M, TILE_1P, TILE_1S, TILE_9M, TILE_9P, TILE_9S, TILE_GREEN,
    TILE_NORTH, TILE_RED, TILE_WHITE,
};
use rand::rngs::SmallRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};

const DEFAULT_SIMULATIONS: u32 = 3_000;
const MIN_SIMULATIONS: u32 = 200;
const MAX_SIMULATIONS: u32 = 15_000;

fn default_simulations() -> u32 {
    DEFAULT_SIMULATIONS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuOddsRequest {
    pub hand14: Vec<Tile>,
    pub target_yaku: Vec<Yaku>,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    pub rules: Rules,
    #[serde(default)]
    pub options: EvOptions,
    #[serde(default = "default_simulations")]
    pub simulations: u32,
    /// When true, player passes on backup wins that lack the target yaku and keeps chasing.
    #[serde(default)]
    pub strict_target_only: bool,
    #[serde(default)]
    pub seed: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuDiscardCandidate {
    pub discard: Tile,
    pub target_win_prob: f64,
    pub total_ev: f64,
    pub strict_ev: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuOddsResult {
    pub incompatible: bool,
    /// Machine-readable incompatibility reason key (localized in UI).
    pub incompatible_reason: Option<String>,
    pub simulations: u32,
    pub target_win_prob: f64,
    pub target_tenpai_prob: f64,
    pub target_avg_score: f64,
    pub target_avg_han: f64,
    /// Expected score counting ONLY wins that achieve all selected target yaku.
    pub strict_ev: f64,
    /// Monte Carlo standard error (±1σ) of `strict_ev`.
    #[serde(default)]
    pub strict_ev_std_err: f64,
    /// Total win probability including backup wins (equals target_win_prob when strict_target_only).
    pub total_win_prob: f64,
    /// Expected score including backup wins (equals strict_ev when strict_target_only).
    pub total_ev: f64,
    /// Monte Carlo standard error (±1σ) of `total_ev`.
    #[serde(default)]
    pub total_ev_std_err: f64,
    pub best_discard: Option<Tile>,
    pub best_discard_target_prob: f64,
    pub candidate_discards: Vec<YakuDiscardCandidate>,
}

fn is_yakuman(y: Yaku) -> bool {
    matches!(
        y,
        Yaku::Tenhou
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
    )
}

fn is_green_tile(kind: usize) -> bool {
    matches!(kind, 19 | 20 | 21 | 23 | 25 | TILE_GREEN)
}

fn has_yaku(targets: &[Yaku], y: Yaku) -> bool {
    targets.contains(&y)
}

fn has_any(targets: &[Yaku], list: &[Yaku]) -> bool {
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
    if has_yaku(&uniq, Yaku::DoubleRiichi) && (!rules.double_riichi || turn > 1) {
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
        && (!allow_ron || has_any(&uniq, &[Yaku::MenzenTsumo, Yaku::Haitei]))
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

    // 15. SanshokuDoujun + Ittsu / Ryanpeikou
    if has_yaku(&uniq, Yaku::SanshokuDoujun)
        && has_any(
            &uniq,
            &[Yaku::Ittsu, Yaku::Ryanpeikou, Yaku::SanshokuDoukou],
        )
    {
        return Err("meld_budget_exceeded".to_string());
    }

    // 16. Yakuman pair compatibility
    if any_yakuman && uniq.len() > 1 {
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
    }

    // 18. 3P Sanma & Practice mode wall restrictions (impossible to draw missing suits/honors)
    if rules.sanma && has_yaku(&uniq, Yaku::SanshokuDoujun) {
        return Err("sanma_no_sanshoku_doujun".to_string());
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
fn score_matches_targets(score: &ScoreResult, targets: &[Yaku]) -> bool {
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

/// Evaluates a 13-tile tenpai hand (`shanten == 0`):
/// returns `(target_wait_outs, total_wait_outs, has_any_target_wait_kind)`.
#[allow(clippy::too_many_arguments)]
fn inspect_tenpai_waits(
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
                is_rinshan: false,
                is_tenhou: false,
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
struct ChasePlan {
    has_chiitoi: bool,
    has_kokushi: bool,
    has_tanyao: bool,
    has_chanta_or_junchan: bool,
    has_honitsu: bool,
    has_chinitsu: bool,
    has_chuuren: bool,
    has_ittsu: bool,
    has_toitoi_or_suuankou: bool,
    needs_riichi: bool,
    needs_daburi: bool,
    needs_ippatsu: bool,
    needs_haitei_turn: bool,
    round_wind_kind: usize,
    seat_wind_kind: usize,
}

impl ChasePlan {
    fn from_targets(targets: &[Yaku], rules: &Rules) -> Self {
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
            round_wind_kind: rules.round_wind.tile_kind(),
            seat_wind_kind: rules.seat_wind.tile_kind(),
        }
    }
}

/// Computes a fast heuristic score (higher is better) for a 13-tile hand chasing `targets`.
#[allow(clippy::too_many_arguments)]
fn chasing_heuristic(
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
    let best_suit: Option<usize> = if plan.has_chinitsu || plan.has_honitsu || plan.has_chuuren {
        let mut best_s = 0usize;
        let mut best_cnt = -1i32;
        for s in 0..3 {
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
                    None => 0..=2,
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
                    None => 0..=2,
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
                    None => 0..=2,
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
fn triplet_deficit(c: &[u8; NUM_TILES], wall: &[u8; NUM_TILES], k: usize) -> f32 {
    let need = 3u8.saturating_sub(c[k]) as f32;
    if c[k] + wall[k] < 3 {
        need + 14.0
    } else {
        need
    }
}

#[inline]
fn count_trips_and_pairs(c: &[u8; NUM_TILES]) -> (i32, i32) {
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

/// Enumerates distinct discard choices from a 14-tile hand (preferring non-red 5 before red 5
/// when both exist, and keeping deterministic tie-break ordering).
fn distinct_discards(hand14: &HandCounts, rules: &Rules) -> Vec<Tile> {
    let mut out = Vec::with_capacity(14);
    for k in 0..NUM_TILES {
        let cnt = hand14.counts[k];
        if cnt == 0 {
            continue;
        }
        let aka_bit = kind_akadora_bit(k);
        let has_red = rules.akadora && aka_bit != 0 && (hand14.akadora & aka_bit) != 0;
        if has_red {
            if cnt >= 2 {
                // Only offer non-red discard unless red is the sole copy
                out.push(Tile::new(k as u8, false));
            } else {
                out.push(Tile::new(k as u8, true));
            }
        } else {
            out.push(Tile::new(k as u8, false));
        }
    }
    out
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
            &[
                Yaku::Tsuuiisou,
                Yaku::Shousuushii,
                Yaku::Daisuushii,
                Yaku::Chiitoitsu,
            ],
        );

    let mut is_riichi = false;
    let mut is_double_riichi = false;
    let mut riichi_turn: u8 = 0;
    let mut riichi_furiten = false;
    let mut ippatsu_canceled = false;
    let mut reached_target_tenpai = false;

    // Helper: pick uradora indicator from remaining wall if Riichi + rules.uradora
    let sample_uradora = |counts: &[u8; NUM_TILES],
                          wall: &[Tile],
                          pos: usize,
                          riichi: bool,
                          k_dora: u8,
                          rng: &mut SmallRng|
     -> u8 {
        if !riichi || !rules.uradora || pos >= wall.len() {
            return 0;
        }
        let idx = pos + rng.gen_range(0..(wall.len() - pos));
        let ura_ind = [wall[idx].kind];
        count_dora_for(counts, &ura_ind, rules.sanma, k_dora)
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
        if plan.needs_haitei_turn && strict_target_only {
            // Delay Riichi until the penultimate turn so passing early Rons won't cause Riichi-furiten
            return plan.needs_riichi && cur_turn + 1 == max_turns;
        }
        if plan.needs_riichi {
            return true;
        }
        !plan.needs_haitei_turn && (t_outs == tot_outs || turns_left <= 6 || strict_target_only)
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
        // 1. Realistic opponent cutoff hazard before our turn
        let cutoff_p =
            effective_cutoff_hazard(turn as usize, rules, options.realistic_seat_adjustments);
        if use_cutoff && rng.gen::<f64>() < cutoff_p {
            break;
        }

        // 2. Realistic opponent Ron opportunities while we are tenpai & not furiten,
        //    using exact competing-risks hazard + Houou tile-class wait_ron_weight matching ev.rs.
        if allow_ron && cur_sh == 0 {
            let is_fur = riichi_furiten
                || (check_furiten && is_tenpai_furiten(&hand13.counts, discarded_mask));
            if !is_fur && wall_pos < wall_len {
                let k_eff = if is_riichi { k_riichi } else { k_dama };
                let opp_extra = (k_eff - 1.0).max(0.0);
                let rem_slice = &shuffled_wall[wall_pos..wall_len];
                let rem_len = rem_slice.len() as f64;
                if opp_extra > 0.0 && rem_len > 0.0 {
                    let mut wait_entries: [(usize, f64); 13] = [(0, 0.0); 13];
                    let mut wait_count = 0usize;
                    let mut u_ron_weighted = 0.0f64;
                    for (k, &rem_k) in wall_counts.iter().enumerate() {
                        if rem_k == 0 || hand13.counts[k] >= 4 {
                            continue;
                        }
                        let mut test = hand13.counts;
                        test[k] += 1;
                        if shanten(&test) == -1 {
                            let ron_w = if use_wait_weights {
                                wait_ron_weight(k, rules)
                            } else {
                                1.0
                            };
                            let m_k = (rem_k as f64) * ron_w;
                            if m_k > 0.0 && wait_count < wait_entries.len() {
                                wait_entries[wait_count] = (k, m_k);
                                wait_count += 1;
                                u_ron_weighted += m_k;
                            }
                        }
                    }

                    if u_ron_weighted > 1e-9 {
                        let p_r_unit = (u_ron_weighted / rem_len).min(0.999999);
                        let p_ron = 1.0 - (1.0 - p_r_unit).powf(opp_extra);
                        if rng.gen::<f64>() < p_ron {
                            // Sample winning tile kind proportional to rem_k * wait_ron_weight(k)
                            let mut pick = rng.gen::<f64>() * u_ron_weighted;
                            let mut chosen_k = wait_entries[wait_count - 1].0;
                            for &(k, m_k) in &wait_entries[..wait_count] {
                                if pick <= m_k {
                                    chosen_k = k;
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
                                is_riichi,
                                kita_dora,
                                rng,
                            );
                            let is_houtei = turn == max_turns
                                && rules.haitei
                                && rng.gen::<f64>() < (1.0 / opp_extra.max(1.0));
                            let ctx = WinContext {
                                win_tile: opp_tile.kind,
                                is_tsumo: false,
                                is_riichi,
                                is_double_riichi,
                                is_ippatsu,
                                is_haitei: is_houtei,
                                is_rinshan: false,
                                is_tenhou: false,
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
                is_tenhou: false,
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
                }
            }
        }

        // 5. Choose discard
        if is_riichi {
            // Tsumogiri while locked in Riichi
            discarded_mask |= 1u64 << dk;
            turn += 1;
            continue;
        }

        let cands = distinct_discards(&h14, rules);
        let mut best_tile = drawn;
        let mut best_score = f32::NEG_INFINITY;
        let mut best_h13 = hand13;

        for cand in cands {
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

/// Fisher-Yates partial shuffle for just the turns we might draw (plus buffer for opponent Ron + uradora).
fn shuffle_wall(wall: &mut [Tile], rng: &mut SmallRng) {
    let n = wall.len();
    for i in (1..n).rev() {
        let j = rng.gen_range(0..=i);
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
    if has_yaku(&targets, Yaku::DoubleRiichi) && req.kita_dora > 0 {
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
    let all_root_discards = distinct_discards(&hand14, &rules);
    let mut scored_roots: Vec<(Tile, HandCounts, u64, f32)> = all_root_discards
        .into_iter()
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

    // Phase 1: True Common-Random-Numbers screening across top_m root discards
    // (shared wall shuffle AND shared opponent cutoff/Ron/uradora RNG stream per rollout)
    for sim_idx in 0..screen_sims {
        shuffle_wall(&mut scratch_wall, &mut wall_rng);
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
            shuffle_wall(scratch_wall, wall_rng);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shanten::init_tables;
    use crate::tile::{parse_mpsz_tiles, TILE_5M};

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
            check_yaku_compatibility(&[Yaku::Chiitoitsu, Yaku::Pinfu], &rules, &solo_opts, 1)
                .is_err()
        );
        assert!(
            check_yaku_compatibility(&[Yaku::Chinitsu, Yaku::Honitsu], &rules, &solo_opts, 1)
                .is_err()
        );
        assert!(check_yaku_compatibility(
            &[Yaku::KokushiMusou, Yaku::Honroutou],
            &rules,
            &solo_opts,
            1
        )
        .is_err());
        assert!(
            check_yaku_compatibility(&[Yaku::Suuankou, Yaku::Tanyao], &rules, &solo_opts, 1)
                .is_err()
        );
        assert!(check_yaku_compatibility(
            &[Yaku::Ittsu, Yaku::SanshokuDoujun],
            &rules,
            &solo_opts,
            1
        )
        .is_err());

        // Situational conflicts
        assert!(check_yaku_compatibility(&[Yaku::DoubleRiichi], &rules, &solo_opts, 1).is_ok());
        assert!(check_yaku_compatibility(&[Yaku::DoubleRiichi], &rules, &solo_opts, 2).is_err());
        assert!(check_yaku_compatibility(&[Yaku::Houtei], &rules, &solo_opts, 1).is_err());
        assert!(check_yaku_compatibility(&[Yaku::Houtei], &rules, &r4p_opts, 1).is_ok());
        assert!(
            check_yaku_compatibility(&[Yaku::Haitei, Yaku::Houtei], &rules, &r4p_opts, 1).is_err()
        );
        assert!(
            check_yaku_compatibility(&[Yaku::MenzenTsumo, Yaku::Houtei], &rules, &r4p_opts, 1)
                .is_err()
        );
        assert!(
            check_yaku_compatibility(&[Yaku::Toitoi, Yaku::MenzenTsumo], &rules, &r4p_opts, 1)
                .is_err()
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
        assert!(check_yaku_compatibility(
            &[Yaku::Honitsu, Yaku::Chiitoitsu],
            &rules,
            &solo_opts,
            1
        )
        .is_ok());
        assert!(
            check_yaku_compatibility(&[Yaku::Chinitsu, Yaku::Ittsu], &rules, &solo_opts, 1).is_ok()
        );
        assert!(check_yaku_compatibility(
            &[Yaku::Suuankou, Yaku::Daisangen],
            &rules,
            &solo_opts,
            1
        )
        .is_ok());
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

        let mut req_daburi_t1_kita =
            make_req("111m345p456s67p55s1z", vec![Yaku::DoubleRiichi], 1, 500);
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
}
