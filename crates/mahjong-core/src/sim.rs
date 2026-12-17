//! Wall dealing, custom-scenario continuation walls, single-hand/batch COM simulation,
//! and multi-tab detailed analytics aggregation.

use crate::ev::{analyze_discards_full, evaluate_riichi_ankan_decision, EvOptions};
use crate::rules::{PracticeMode, Rules};
use crate::scoring::{
    count_dora_for_with_ankans, pack_ankans, score_hand, ScoreResult, WinContext, Yaku,
};
use crate::shanten::{shanten, shanten_with_melds};
use crate::tile::{
    indicator_to_dora_for, HandCounts, Tile, NUM_TILES, TILE_5M, TILE_5P, TILE_5S, TILE_NORTH,
};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::SeedableRng;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Full wall + starting hand dealt for a solo session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DealtHand {
    pub hand13: Vec<Tile>,
    pub draws: Vec<Tile>,
    /// Dead-wall replacement draws for 3P Kita (北抜き) and Closed Kan (Ankan / 暗槓).
    #[serde(default)]
    pub rinshan_draws: Vec<Tile>,
    pub dora_indicator: Tile,
    pub uradora_indicator: Tile,
    /// Up to 4 additional Kandora indicators flipped upon calling Ankan.
    #[serde(default)]
    pub kandora_indicators: Vec<Tile>,
    /// Up to 4 additional Kan-uradora indicators revealed on Riichi win after calling Ankan.
    #[serde(default)]
    pub kan_uradora_indicators: Vec<Tile>,
    pub seed: u64,
}

/// Shuffled remaining wall for continuing a custom scenario (Hand Editor, Quiz URL, or Review).
/// Built after subtracting all placed tiles (`hand`, `dora`, `discards`, `kita`, `ankans`) so
/// future draws and dead-wall replacement tiles never collide with placed tiles or shrink `max_turns`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinuationWall {
    pub draws: Vec<Tile>,
    pub rinshan_draws: Vec<Tile>,
    pub uradora_indicator: Tile,
    pub kandora_indicators: Vec<Tile>,
    pub kan_uradora_indicators: Vec<Tile>,
    pub seed: u64,
}

fn build_shuffled_wall(rules: &Rules, placed_tiles: &[Tile], seed: u64) -> Vec<Tile> {
    let mut rng = SmallRng::seed_from_u64(seed);
    let mut placed_counts = [0u8; NUM_TILES];
    let mut placed_red = [false; NUM_TILES];
    for t in placed_tiles {
        let k = t.kind as usize;
        if k < NUM_TILES {
            placed_counts[k] = placed_counts[k].saturating_add(1).min(4);
            if t.is_red {
                placed_red[k] = true;
            }
        }
    }

    let mut wall = Vec::with_capacity(rules.wall_tile_count());
    for k in 0..NUM_TILES {
        if !rules.allows_kind(k) {
            continue;
        }
        let rem_total = 4u8.saturating_sub(placed_counts[k]);
        if rem_total == 0 {
            continue;
        }
        let has_red = rules.akadora
            && rules.allows_akadora(k)
            && matches!(k, TILE_5M | TILE_5P | TILE_5S)
            && !placed_red[k];
        if has_red {
            wall.push(Tile::new(k as u8, true));
            for _ in 0..rem_total.saturating_sub(1) {
                wall.push(Tile::normal(k as u8));
            }
        } else {
            for _ in 0..rem_total {
                wall.push(Tile::normal(k as u8));
            }
        }
    }
    wall.shuffle(&mut rng);
    wall
}

/// Deals a collision-free continuation wall for custom scenarios given all already-placed tiles.
/// Returns `future_count` live draws plus dead-wall uradora, rinshan, and kandora slots.
pub fn deal_continuation_wall(
    rules: &Rules,
    placed_tiles: &[Tile],
    future_count: usize,
    seed: u64,
) -> ContinuationWall {
    let mut wall = build_shuffled_wall(rules, placed_tiles, seed);
    let fallback_kind = (0..NUM_TILES).find(|&k| rules.allows_kind(k)).unwrap_or(0) as u8;
    let uradora_indicator = wall.pop().unwrap_or_else(|| Tile::normal(fallback_kind));
    let max_live = future_count.min(wall.len());
    let spare = wall.len().saturating_sub(max_live);
    let kita_slots = if rules.kita_enabled() {
        4.min(spare)
    } else {
        0
    };
    let spare_after_kita = spare.saturating_sub(kita_slots);
    let kan_slots = if rules.ankan_enabled() {
        4.min(spare_after_kita / 3)
    } else {
        0
    };

    let mut rinshan_draws = Vec::with_capacity(kita_slots + kan_slots);
    for _ in 0..(kita_slots + kan_slots) {
        if let Some(t) = wall.pop() {
            rinshan_draws.push(t);
        }
    }
    let mut kandora_indicators = Vec::with_capacity(kan_slots);
    for _ in 0..kan_slots {
        if let Some(t) = wall.pop() {
            kandora_indicators.push(t);
        }
    }
    let mut kan_uradora_indicators = Vec::with_capacity(kan_slots);
    for _ in 0..kan_slots {
        if let Some(t) = wall.pop() {
            kan_uradora_indicators.push(t);
        }
    }
    let draws: Vec<Tile> = wall.into_iter().take(max_live).collect();

    ContinuationWall {
        draws,
        rinshan_draws,
        uradora_indicator,
        kandora_indicators,
        kan_uradora_indicators,
        seed,
    }
}

/// Generates a shuffled wall for the active `PracticeMode` and `Rules`, returning a `DealtHand`.
pub fn deal_hand(rules: &Rules, seed: u64) -> DealtHand {
    let mut wall = build_shuffled_wall(rules, &[], seed);

    let dora_indicator = wall.pop().unwrap_or_else(|| Tile::normal(0));
    let uradora_indicator = wall.pop().unwrap_or_else(|| Tile::normal(0));
    let max_draws = rules.effective_max_turns() as usize;
    let spare = wall.len().saturating_sub(13 + max_draws);
    let kita_slots = if rules.kita_enabled() {
        4.min(spare)
    } else {
        0
    };
    let spare_after_kita = spare.saturating_sub(kita_slots);
    let kan_slots = if rules.ankan_enabled() {
        4.min(spare_after_kita / 3)
    } else {
        0
    };

    let mut rinshan_draws = Vec::with_capacity(kita_slots + kan_slots);
    for _ in 0..(kita_slots + kan_slots) {
        if let Some(t) = wall.pop() {
            rinshan_draws.push(t);
        }
    }
    let mut kandora_indicators = Vec::with_capacity(kan_slots);
    for _ in 0..kan_slots {
        if let Some(t) = wall.pop() {
            kandora_indicators.push(t);
        }
    }
    let mut kan_uradora_indicators = Vec::with_capacity(kan_slots);
    for _ in 0..kan_slots {
        if let Some(t) = wall.pop() {
            kan_uradora_indicators.push(t);
        }
    }
    let deal_len = 13.min(wall.len());
    let mut hand13: Vec<Tile> = wall.drain(0..deal_len).collect();
    hand13.sort_by_key(|t| (t.kind, !t.is_red));

    let draws: Vec<Tile> = wall.into_iter().take(max_draws).collect();

    DealtHand {
        hand13,
        draws,
        rinshan_draws,
        dora_indicator,
        uradora_indicator,
        kandora_indicators,
        kan_uradora_indicators,
        seed,
    }
}

/// Classic HMR `Z` hotkey helper: finds the first isolated honor tile in a 14-tile hand
/// that is NOT a dora tile (and skips North `4z` when 3P Kita is enabled).
pub fn find_isolated_non_dora_honor_for(
    hand14: &HandCounts,
    dora_indicators: &[u8],
    sanma: bool,
    kita_enabled: bool,
) -> Option<Tile> {
    let mut is_dora = [false; NUM_TILES];
    for &ind in dora_indicators {
        is_dora[indicator_to_dora_for(ind as usize, sanma)] = true;
    }
    for k in 27..NUM_TILES {
        if kita_enabled && k == TILE_NORTH {
            continue;
        }
        if hand14.counts[k] == 1 && !is_dora[k] {
            return Some(Tile::normal(k as u8));
        }
    }
    None
}

/// Classic 4-player HMR `Z` hotkey helper.
pub fn find_isolated_non_dora_honor(hand14: &HandCounts, dora_indicators: &[u8]) -> Option<Tile> {
    find_isolated_non_dora_honor_for(hand14, dora_indicators, false, false)
}

/// Complete record of a finished solo hand (persisted in IndexedDB / SQLite and used by 6-tab Detailed Analysis).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandRecord {
    #[serde(default)]
    pub id: u64,
    pub timestamp_ms: u64,
    pub profile_id: String,
    pub mode: PracticeMode,
    #[serde(default)]
    pub sanma: bool,
    #[serde(default)]
    pub kita_count: u8,
    #[serde(default)]
    pub ankan_count: u8,
    pub preset_name: String,
    pub starting_shanten: i8,
    pub ending_shanten: i8,
    /// Shanten after each turn 1..=turns_played (indexed 0..18)
    pub shanten_by_turn: Vec<i8>,
    pub won: bool,
    pub tenpai: bool,
    pub riichi: bool,
    pub riichi_turn: Option<u8>,
    pub tenpai_turn: Option<u8>,
    pub win_turn: Option<u8>,
    pub score: u32,
    pub han: u8,
    pub fu: u8,
    pub yaku: Vec<Yaku>,
    pub dora: u8,
    pub akadora: u8,
    pub uradora: u8,
    #[serde(with = "crate::tile::serde_counts")]
    pub final_hand_counts: [u8; NUM_TILES],
    pub winning_tile: Option<u8>,
    pub dora_indicator: u8,
    /// Cumulative EV loss across player's decisions in this hand (for Blunder Review)
    pub total_ev_loss: f64,
    /// Starting 13-tile hand in MPSZ for replay
    pub initial_mpsz: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum YakuFilterLogic {
    And,
    Or,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AnalysisFilter {
    pub recent_n: Option<usize>,
    pub mode: Option<PracticeMode>,
    #[serde(default)]
    pub sanma: Option<bool>,
    pub min_start_shanten: Option<i8>,
    pub max_start_shanten: Option<i8>,
    pub min_end_shanten: Option<i8>,
    pub max_end_shanten: Option<i8>,
    pub riichi: Option<bool>,
    pub required_yaku: Vec<Yaku>,
    pub yaku_logic: Option<YakuFilterLogic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuStatRow {
    pub yaku: Yaku,
    pub count: usize,
    pub pct_of_wins: f64,
    pub pct_of_all_hands: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TileStatRow {
    pub kind: u8,
    pub in_tenpai_count: usize,
    pub in_win_count: usize,
    pub winning_tile_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoreBucket {
    pub label: String,
    pub min_score: u32,
    pub max_score: u32,
    pub count: usize,
    pub pct_of_wins: f64,
}

/// Complete 6-tab Detailed Analysis output matching Ara's `詳細解析` dialog.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetailedAnalysisReport {
    // Tab 1: Overview
    pub hands_played: usize,
    pub expected_value: f64,
    pub avg_win_score: f64,
    pub win_count: usize,
    pub tenpai_count: usize,
    pub noten_count: usize,
    pub win_rate: f64,
    pub tenpai_rate: f64,
    pub noten_rate: f64,
    pub riichi_count: usize,
    pub riichi_rate: f64,
    pub riichi_win_count: usize,
    pub riichi_success_rate: f64,
    pub avg_riichi_turn: f64,
    pub avg_tenpai_turn: f64,
    pub avg_win_turn: f64,
    pub avg_ev_loss_per_hand: f64,

    // Tab 2: Shanten
    pub avg_shanten_by_turn: Vec<f64>,
    pub start_shanten_dist: BTreeMap<i8, usize>,
    pub end_shanten_dist: BTreeMap<i8, usize>,

    // Tab 3 & Tab 6: Winning Yaku & Detailed Yaku Analysis
    pub yaku_stats: Vec<YakuStatRow>,

    // Tab 4: Winning Score Distribution
    pub score_buckets: Vec<ScoreBucket>,

    // Tab 5: Tile Analysis
    pub tile_stats: Vec<TileStatRow>,
}

pub fn compute_detailed_analysis(
    records: &[HandRecord],
    filter: &AnalysisFilter,
) -> DetailedAnalysisReport {
    let mut filtered: Vec<&HandRecord> = records
        .iter()
        .filter(|r| {
            if let Some(m) = filter.mode {
                if r.mode != m {
                    return false;
                }
            }
            if let Some(s) = filter.sanma {
                if r.sanma != s {
                    return false;
                }
            }
            if let Some(min_s) = filter.min_start_shanten {
                if r.starting_shanten < min_s {
                    return false;
                }
            }
            if let Some(max_s) = filter.max_start_shanten {
                if r.starting_shanten > max_s {
                    return false;
                }
            }
            if let Some(min_e) = filter.min_end_shanten {
                if r.ending_shanten < min_e {
                    return false;
                }
            }
            if let Some(max_e) = filter.max_end_shanten {
                if r.ending_shanten > max_e {
                    return false;
                }
            }
            if let Some(req_r) = filter.riichi {
                if r.riichi != req_r {
                    return false;
                }
            }
            if !filter.required_yaku.is_empty() {
                let logic = filter.yaku_logic.unwrap_or(YakuFilterLogic::And);
                let matched = match logic {
                    YakuFilterLogic::And => filter.required_yaku.iter().all(|y| r.yaku.contains(y)),
                    YakuFilterLogic::Or => filter.required_yaku.iter().any(|y| r.yaku.contains(y)),
                };
                if !matched {
                    return false;
                }
            }
            true
        })
        .collect();

    if let Some(n) = filter.recent_n {
        if filtered.len() > n {
            filtered = filtered[filtered.len() - n..].to_vec();
        }
    }

    let n = filtered.len();
    let mut win_count = 0usize;
    let mut tenpai_count = 0usize;
    let mut riichi_count = 0usize;
    let mut riichi_win_count = 0usize;
    let mut total_score = 0u64;
    let mut sum_riichi_turn = 0u64;
    let mut riichi_turn_samples = 0usize;
    let mut sum_tenpai_turn = 0u64;
    let mut tenpai_turn_samples = 0usize;
    let mut sum_win_turn = 0u64;
    let mut win_turn_samples = 0usize;
    let mut sum_ev_loss = 0.0f64;

    let mut shanten_sum_turn = [0i64; 24];
    let mut shanten_cnt_turn = [0usize; 24];
    let mut max_turn_observed = 18usize;
    let mut start_shanten_dist: BTreeMap<i8, usize> = BTreeMap::new();
    let mut end_shanten_dist: BTreeMap<i8, usize> = BTreeMap::new();
    let mut yaku_counts: BTreeMap<usize, (Yaku, usize)> = BTreeMap::new();

    let mut tile_tenpai = [0usize; NUM_TILES];
    let mut tile_win = [0usize; NUM_TILES];
    let mut tile_winning = [0usize; NUM_TILES];

    let bucket_defs: [(&str, u32, u32); 8] = [
        ("1,000 - 2,900", 1, 2_999),
        ("3,000 - 5,900", 3_000, 5_999),
        ("6,000 - 7,900", 6_000, 7_999),
        ("8,000 - 11,900", 8_000, 11_999),
        ("12,000 - 17,900 (Mangan)", 12_000, 17_999),
        ("18,000 - 23,900 (Haneman)", 18_000, 23_999),
        ("24,000 - 35,900 (Baiman)", 24_000, 35_999),
        ("36,000+ (Sanbaiman / Yakuman)", 36_000, u32::MAX),
    ];
    let mut bucket_counts = [0usize; 8];

    for r in &filtered {
        *start_shanten_dist.entry(r.starting_shanten).or_insert(0) += 1;
        *end_shanten_dist.entry(r.ending_shanten).or_insert(0) += 1;
        if r.total_ev_loss.is_finite() {
            sum_ev_loss += r.total_ev_loss;
        }

        for (t_idx, &sh) in r.shanten_by_turn.iter().take(24).enumerate() {
            shanten_sum_turn[t_idx] += sh as i64;
            shanten_cnt_turn[t_idx] += 1;
            if t_idx + 1 > max_turn_observed {
                max_turn_observed = t_idx + 1;
            }
        }

        if r.tenpai || r.won {
            tenpai_count += 1;
            if let Some(tt) = r.tenpai_turn {
                sum_tenpai_turn += tt as u64;
                tenpai_turn_samples += 1;
            }
            for k in 0..NUM_TILES {
                if r.final_hand_counts[k] > 0 {
                    tile_tenpai[k] += 1;
                }
            }
        }
        if r.riichi {
            riichi_count += 1;
            if let Some(rt) = r.riichi_turn {
                sum_riichi_turn += rt as u64;
                riichi_turn_samples += 1;
            }
            if r.won {
                riichi_win_count += 1;
            }
        }
        if r.won {
            win_count += 1;
            total_score += r.score as u64;
            if let Some(wt) = r.win_turn {
                sum_win_turn += wt as u64;
                win_turn_samples += 1;
            }
            for &y in &r.yaku {
                let entry = yaku_counts.entry(y as usize).or_insert((y, 0));
                entry.1 += 1;
            }
            for k in 0..NUM_TILES {
                if r.final_hand_counts[k] > 0 {
                    tile_win[k] += 1;
                }
            }
            if let Some(wk) = r.winning_tile {
                if (wk as usize) < NUM_TILES {
                    tile_winning[wk as usize] += 1;
                }
            }
            for (bi, &(_, lo, hi)) in bucket_defs.iter().enumerate() {
                if r.score >= lo && r.score <= hi {
                    bucket_counts[bi] += 1;
                    break;
                }
            }
        }
    }

    let n_f = n.max(1) as f64;
    let w_f = win_count.max(1) as f64;
    let noten_count = n.saturating_sub(tenpai_count);

    let avg_shanten_by_turn: Vec<f64> = (0..max_turn_observed)
        .map(|i| {
            if shanten_cnt_turn[i] > 0 {
                (shanten_sum_turn[i] as f64) / (shanten_cnt_turn[i] as f64)
            } else {
                0.0
            }
        })
        .collect();

    let mut yaku_stats: Vec<YakuStatRow> = yaku_counts
        .into_values()
        .map(|(yaku, count)| YakuStatRow {
            yaku,
            count,
            pct_of_wins: if win_count > 0 {
                (count as f64) * 100.0 / w_f
            } else {
                0.0
            },
            pct_of_all_hands: if n > 0 {
                (count as f64) * 100.0 / n_f
            } else {
                0.0
            },
        })
        .collect();
    yaku_stats.sort_by_key(|a| std::cmp::Reverse(a.count));

    let score_buckets: Vec<ScoreBucket> = bucket_defs
        .iter()
        .enumerate()
        .map(|(i, &(label, min_score, max_score))| ScoreBucket {
            label: label.to_string(),
            min_score,
            max_score,
            count: bucket_counts[i],
            pct_of_wins: if win_count > 0 {
                (bucket_counts[i] as f64) * 100.0 / w_f
            } else {
                0.0
            },
        })
        .collect();

    let tile_stats: Vec<TileStatRow> = (0..NUM_TILES)
        .map(|k| TileStatRow {
            kind: k as u8,
            in_tenpai_count: tile_tenpai[k],
            in_win_count: tile_win[k],
            winning_tile_count: tile_winning[k],
        })
        .collect();

    DetailedAnalysisReport {
        hands_played: n,
        expected_value: if n > 0 {
            (total_score as f64) / n_f
        } else {
            0.0
        },
        avg_win_score: if win_count > 0 {
            (total_score as f64) / w_f
        } else {
            0.0
        },
        win_count,
        tenpai_count,
        noten_count,
        win_rate: if n > 0 { (win_count as f64) / n_f } else { 0.0 },
        tenpai_rate: if n > 0 {
            (tenpai_count as f64) / n_f
        } else {
            0.0
        },
        noten_rate: if n > 0 {
            (noten_count as f64) / n_f
        } else {
            0.0
        },
        riichi_count,
        riichi_rate: if n > 0 {
            (riichi_count as f64) / n_f
        } else {
            0.0
        },
        riichi_win_count,
        riichi_success_rate: if riichi_count > 0 {
            (riichi_win_count as f64) / (riichi_count as f64)
        } else {
            0.0
        },
        avg_riichi_turn: if riichi_turn_samples > 0 {
            (sum_riichi_turn as f64) / (riichi_turn_samples as f64)
        } else {
            0.0
        },
        avg_tenpai_turn: if tenpai_turn_samples > 0 {
            (sum_tenpai_turn as f64) / (tenpai_turn_samples as f64)
        } else {
            0.0
        },
        avg_win_turn: if win_turn_samples > 0 {
            (sum_win_turn as f64) / (win_turn_samples as f64)
        } else {
            0.0
        },
        avg_ev_loss_per_hand: if n > 0 { sum_ev_loss / n_f } else { 0.0 },
        avg_shanten_by_turn,
        start_shanten_dist,
        end_shanten_dist,
        yaku_stats,
        score_buckets,
        tile_stats,
    }
}

/// Configuration for COM Batch Simulation (parity with HMR's `SimShan` & batch simulator).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimulationConfig {
    pub num_hands: usize,
    /// Maximum shanten to run exact EV during AI play (HMR default = 1, i.e. SimShan=2 -> 1-shanten & tenpai).
    /// Higher shanten uses instant max-ukeire discard for high throughput.
    pub ev_shanten_threshold: i8,
    pub seed: u64,
}

/// Simulates a single solo hand with the built-in COM AI (maximizes EV at `<= ev_shanten_threshold`,
/// max ukeire otherwise, immediate Riichi upon Tenpai).
pub fn simulate_single_hand(
    rules: &Rules,
    ev_shanten_threshold: i8,
    seed: u64,
    hand_id: u64,
) -> HandRecord {
    let dealt = deal_hand(rules, seed);
    let mut hand = HandCounts::from_tiles(&dealt.hand13).unwrap_or_default();
    let initial_mpsz = hand.to_mpsz();
    let dora_ind = dealt.dora_indicator.kind;
    let ura_ind = dealt.uradora_indicator.kind;

    let mut visible_outside = [0u8; NUM_TILES];
    visible_outside[dora_ind as usize] += 1;
    let mut visible_akadora = dealt.dora_indicator.akadora_bit();
    let mut discarded_mask: u64 = 0;

    let mut shanten_by_turn = Vec::with_capacity(dealt.draws.len());
    let mut riichi = false;
    let mut is_double_riichi = false;
    let mut riichi_turn: Option<u8> = None;
    let mut tenpai_turn: Option<u8> = None;
    let mut win_turn: Option<u8> = None;
    let mut win_result: Option<ScoreResult> = None;
    let mut winning_tile: Option<u8> = None;
    let mut starting_shanten = shanten(&hand.counts);
    let mut kita_count = 0u8;
    let mut locked_ankans: Vec<u8> = Vec::new();
    let mut dora_inds: Vec<u8> = vec![dora_ind];
    let mut ura_inds: Vec<u8> = vec![ura_ind];
    let mut rinshan_idx = 0usize;
    let mut kan_idx = 0usize;
    let mut ippatsu_canceled = false;

    let max_turns = dealt.draws.len() as u8;
    // Fast pure solo Tsumo EV (no 1,000-pt Riichi stick deduction, matching gross HandRecord.score),
    // with crate-internal `com_solo_ankan` enabling Ankan whenever the active preset allows it.
    let ev_opts = EvOptions {
        evaluate_backtrack_at_root: false,
        allow_tegawari: false,
        max_ev_shanten: ev_shanten_threshold,
        max_cache_states: 80_000,
        com_solo_ankan: rules.ankan_enabled(),
        ..EvOptions::default()
    };

    for (idx, &draw) in dealt.draws.iter().enumerate() {
        let turn = (idx + 1) as u8;
        let mut active_draw = draw;
        let mut is_rinshan_draw = false;
        let _ = hand.add_tile(active_draw);
        let mut cur_sh = shanten_with_melds(&hand.counts, locked_ankans.len() as u8);

        if turn == 1 {
            starting_shanten = cur_sh;
        }

        // Loop on same turn while Kita or Ankan draws a Rinshan replacement tile
        let mut chosen_discard: Option<Tile> = None;
        loop {
            // 1. Handle 3P Kita extraction (unless already winning, final Haitei draw, or Kokushi mode)
            if rules.kita_enabled()
                && rules.mode != PracticeMode::Kokushi
                && turn < max_turns
                && cur_sh != -1
                && hand.counts[TILE_NORTH] > 0
                && rinshan_idx < dealt.rinshan_draws.len()
                && (!riichi || active_draw.kind == TILE_NORTH as u8)
            {
                let _ = hand.remove_tile(Tile::normal(TILE_NORTH as u8));
                visible_outside[TILE_NORTH] = visible_outside[TILE_NORTH].saturating_add(1).min(4);
                kita_count = kita_count.saturating_add(1);
                if riichi {
                    ippatsu_canceled = true;
                }
                active_draw = dealt.rinshan_draws[rinshan_idx];
                rinshan_idx += 1;
                is_rinshan_draw = true;
                let _ = hand.add_tile(active_draw);
                cur_sh = shanten_with_melds(&hand.counts, locked_ankans.len() as u8);
                continue;
            }

            // 2. Check Tsumo win
            if cur_sh == -1 {
                let (packed_ankans, ankan_cnt) = pack_ankans(&locked_ankans);
                let dora = count_dora_for_with_ankans(
                    &hand.counts,
                    &locked_ankans,
                    &dora_inds,
                    rules.sanma,
                    kita_count,
                );
                let uradora = if riichi && rules.uradora {
                    count_dora_for_with_ankans(
                        &hand.counts,
                        &locked_ankans,
                        &ura_inds,
                        rules.sanma,
                        kita_count,
                    )
                } else {
                    0
                };
                let is_ippatsu = riichi
                    && !ippatsu_canceled
                    && !is_rinshan_draw
                    && riichi_turn.is_some_and(|rt| turn == rt + 1);
                let ctx = WinContext {
                    win_tile: active_draw.kind,
                    is_tsumo: true,
                    is_riichi: riichi,
                    is_double_riichi,
                    is_ippatsu,
                    is_haitei: turn == max_turns && !is_rinshan_draw,
                    is_rinshan: is_rinshan_draw,
                    is_chankan: false,
                    is_tenhou: turn == 1
                        && rules.is_dealer()
                        && !is_rinshan_draw
                        && kita_count == 0
                        && locked_ankans.is_empty(),
                    is_chiihou: false,
                    dora,
                    akadora: hand.akadora_count(),
                    uradora,
                    kita_dora: kita_count,
                    ankans: packed_ankans,
                    ankan_count: ankan_cnt,
                };
                win_result = score_hand(&hand.counts, &ctx, rules);
                if win_result.is_some() {
                    win_turn = Some(turn);
                    winning_tile = Some(active_draw.kind);
                    if tenpai_turn.is_none() {
                        tenpai_turn = Some(turn);
                    }
                    shanten_by_turn.push(-1);
                }
                break;
            }

            // 3. Riichi Okuri-kan check (or auto-tsumogiri)
            if riichi {
                if rules.ankan_enabled()
                    && turn < max_turns
                    && kan_idx < dealt.kandora_indicators.len()
                    && rinshan_idx < dealt.rinshan_draws.len()
                    && hand.counts[active_draw.kind as usize] == 4
                {
                    let mut closed13 = hand;
                    let _ = closed13.remove_tile(active_draw);
                    let decision = evaluate_riichi_ankan_decision(
                        &closed13,
                        active_draw.kind,
                        active_draw.is_red,
                        &dora_inds,
                        &visible_outside,
                        visible_akadora,
                        discarded_mask,
                        turn,
                        kita_count,
                        &locked_ankans,
                        is_double_riichi,
                        rules,
                        &ev_opts,
                    );
                    if decision.can_ankan && decision.recommend_ankan {
                        let ak = active_draw.kind;
                        hand.counts[ak as usize] = 0;
                        locked_ankans.push(ak);
                        visible_outside[ak as usize] = 4;
                        let new_kandora = dealt.kandora_indicators[kan_idx];
                        let new_kanura = dealt.kan_uradora_indicators[kan_idx];
                        kan_idx += 1;
                        dora_inds.push(new_kandora.kind);
                        ura_inds.push(new_kanura.kind);
                        visible_outside[new_kandora.kind as usize] = visible_outside
                            [new_kandora.kind as usize]
                            .saturating_add(1)
                            .min(4);
                        visible_akadora |= new_kandora.akadora_bit();
                        ippatsu_canceled = true;
                        active_draw = dealt.rinshan_draws[rinshan_idx];
                        rinshan_idx += 1;
                        is_rinshan_draw = true;
                        let _ = hand.add_tile(active_draw);
                        cur_sh = shanten_with_melds(&hand.counts, locked_ankans.len() as u8);
                        continue;
                    }
                }
                chosen_discard = Some(active_draw);
                break;
            }

            // 4. Non-Riichi: evaluate discards + Ankan via EV solver
            let analysis = analyze_discards_full(
                &hand,
                &dora_inds,
                &visible_outside,
                visible_akadora,
                discarded_mask,
                turn,
                kita_count,
                &locked_ankans,
                rules,
                &ev_opts,
                None,
            );
            let Some(best_disc) = analysis.candidates.first() else {
                break;
            };
            if rules.ankan_enabled()
                && turn < max_turns
                && kan_idx < dealt.kandora_indicators.len()
                && rinshan_idx < dealt.rinshan_draws.len()
            {
                if let Some(best_kan) = analysis.ankan_candidates.first() {
                    let take_kan = if best_kan.ev_computed && best_disc.ev_computed {
                        best_kan.expected_score > best_disc.expected_score + 1e-4
                    } else {
                        best_kan.shanten < best_disc.shanten
                    };
                    if take_kan {
                        let ak = best_kan.tile.kind;
                        hand.counts[ak as usize] = 0;
                        locked_ankans.push(ak);
                        visible_outside[ak as usize] = 4;
                        let new_kandora = dealt.kandora_indicators[kan_idx];
                        let new_kanura = dealt.kan_uradora_indicators[kan_idx];
                        kan_idx += 1;
                        dora_inds.push(new_kandora.kind);
                        ura_inds.push(new_kanura.kind);
                        visible_outside[new_kandora.kind as usize] = visible_outside
                            [new_kandora.kind as usize]
                            .saturating_add(1)
                            .min(4);
                        visible_akadora |= new_kandora.akadora_bit();
                        active_draw = dealt.rinshan_draws[rinshan_idx];
                        rinshan_idx += 1;
                        is_rinshan_draw = true;
                        let _ = hand.add_tile(active_draw);
                        cur_sh = shanten_with_melds(&hand.counts, locked_ankans.len() as u8);
                        continue;
                    }
                }
            }
            chosen_discard = Some(best_disc.discard);
            break;
        }

        if win_result.is_some() {
            break;
        }
        let Some(discard) = chosen_discard else {
            break;
        };

        let _ = hand.remove_tile(discard);
        visible_outside[discard.kind as usize] += 1;
        visible_akadora |= discard.akadora_bit();
        discarded_mask |= 1u64 << discard.kind;

        let post_sh = shanten_with_melds(&hand.counts, locked_ankans.len() as u8);
        shanten_by_turn.push(post_sh);

        if post_sh == 0 {
            if tenpai_turn.is_none() {
                tenpai_turn = Some(turn);
            }
            if !riichi && turn < max_turns {
                riichi = true;
                riichi_turn = Some(turn);
                is_double_riichi =
                    rules.double_riichi && turn == 1 && kita_count == 0 && locked_ankans.is_empty();
            }
        }
    }

    let ending_shanten = *shanten_by_turn.last().unwrap_or(&starting_shanten);
    let won = win_result.is_some();
    let tenpai = won || ending_shanten == 0;

    let (score, han, fu, yaku, dora, akadora, uradora) = match win_result {
        Some(res) => (
            res.points,
            res.han,
            res.fu,
            res.yaku.into_iter().map(|e| e.yaku).collect(),
            res.dora,
            res.akadora,
            res.uradora,
        ),
        None => (0, 0, 0, Vec::new(), 0, 0, 0),
    };

    // Fold locked Ankan quads back into final_hand_counts so tile_win / tile_tenpai stats include them
    let mut final_counts = hand.counts;
    for &ak in &locked_ankans {
        if (ak as usize) < NUM_TILES {
            final_counts[ak as usize] = 4;
        }
    }

    HandRecord {
        id: hand_id,
        timestamp_ms: 0,
        profile_id: "com".to_string(),
        mode: rules.mode,
        sanma: rules.sanma,
        kita_count,
        ankan_count: locked_ankans.len() as u8,
        preset_name: format!("{:?}", rules.preset),
        starting_shanten,
        ending_shanten,
        shanten_by_turn,
        won,
        tenpai,
        riichi,
        riichi_turn,
        tenpai_turn,
        win_turn,
        score,
        han,
        fu,
        yaku,
        dora,
        akadora,
        uradora,
        final_hand_counts: final_counts,
        winning_tile,
        dora_indicator: dora_ind,
        total_ev_loss: 0.0,
        initial_mpsz,
    }
}

/// Runs a batch of COM simulations and returns both the per-hand records and aggregated 6-tab report.
pub fn run_batch_simulation(
    rules: &Rules,
    config: &SimulationConfig,
) -> (Vec<HandRecord>, DetailedAnalysisReport) {
    let mut records = Vec::with_capacity(config.num_hands);
    for i in 0..config.num_hands {
        let hand_seed = config
            .seed
            .wrapping_add((i as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));
        records.push(simulate_single_hand(
            rules,
            config.ev_shanten_threshold,
            hand_seed,
            (i + 1) as u64,
        ));
    }
    let report = compute_detailed_analysis(&records, &AnalysisFilter::default());
    (records, report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_deal_hand_all_4_modes() {
        for mode in [
            PracticeMode::Normal,
            PracticeMode::Chinitsu,
            PracticeMode::Honitsu,
            PracticeMode::Kokushi,
        ] {
            let mut rules = Rules::mahjong_soul();
            rules.mode = mode;
            let dealt = deal_hand(&rules, 12345);
            assert_eq!(dealt.hand13.len(), 13);
            assert_eq!(dealt.draws.len(), rules.effective_max_turns() as usize);
            for t in dealt
                .hand13
                .iter()
                .chain(dealt.draws.iter())
                .chain([&dealt.dora_indicator, &dealt.uradora_indicator])
            {
                assert!(mode.allows_kind(t.kind as usize));
            }
        }
    }

    #[test]
    fn test_batch_simulation_smoke_and_analytics() {
        let rules = Rules::mahjong_soul();
        let cfg = SimulationConfig {
            num_hands: 100,
            ev_shanten_threshold: 1,
            seed: 42,
        };
        let (records, report) = run_batch_simulation(&rules, &cfg);
        assert_eq!(records.len(), 100);
        assert_eq!(report.hands_played, 100);
        assert!(report.tenpai_rate > 0.4);
        assert!(report.expected_value > 500.0);
        assert_eq!(report.tile_stats.len(), NUM_TILES);
        assert_eq!(report.avg_shanten_by_turn.len(), 18);
    }

    #[test]
    fn test_sanma_deal_hand_and_simulation() {
        for mode in [
            PracticeMode::Normal,
            PracticeMode::Chinitsu,
            PracticeMode::Honitsu,
            PracticeMode::Kokushi,
        ] {
            let mut rules = Rules::mahjong_soul();
            rules.sanma = true;
            rules.sanma_kita = true;
            rules.mode = mode;
            let dealt = deal_hand(&rules, 98765);
            assert_eq!(dealt.hand13.len(), 13);
            assert_eq!(dealt.draws.len(), rules.effective_max_turns() as usize);
            let expected_kita = if rules.kita_enabled() { 4 } else { 0 };
            let expected_kan = if rules.ankan_enabled() {
                if mode == PracticeMode::Chinitsu {
                    1
                } else {
                    4
                }
            } else {
                0
            };
            assert_eq!(dealt.rinshan_draws.len(), expected_kita + expected_kan);
            assert_eq!(dealt.kandora_indicators.len(), expected_kan);
            assert_eq!(dealt.kan_uradora_indicators.len(), expected_kan);
            let mut tile_counts = [0u8; NUM_TILES];
            for t in dealt
                .hand13
                .iter()
                .chain(dealt.draws.iter())
                .chain(dealt.rinshan_draws.iter())
                .chain(dealt.kandora_indicators.iter())
                .chain(dealt.kan_uradora_indicators.iter())
                .chain([&dealt.dora_indicator, &dealt.uradora_indicator])
            {
                tile_counts[t.kind as usize] += 1;
                assert!(
                    tile_counts[t.kind as usize] <= 4,
                    "tile kind {} exceeded 4 copies",
                    t.kind
                );
                assert!(
                    rules.allows_kind(t.kind as usize),
                    "mode={:?} dealt disallowed tile kind {}",
                    mode,
                    t.kind
                );
                // 2m..8m (kinds 1..=7) must never appear in 3P
                assert!(
                    !(1..=7).contains(&(t.kind as usize)),
                    "3P dealt middle manzu kind {}",
                    t.kind
                );
                if t.is_red {
                    assert!(
                        t.kind as usize == TILE_5P || t.kind as usize == TILE_5S,
                        "3P dealt red five for kind {}",
                        t.kind
                    );
                }
            }
        }

        // Batch simulation in 3P tags records with sanma=true and extracts Kita
        let mut sanma_rules = Rules::mahjong_soul();
        sanma_rules.sanma = true;
        sanma_rules.sanma_kita = true;
        let cfg = SimulationConfig {
            num_hands: 60,
            ev_shanten_threshold: 1,
            seed: 777,
        };
        let (sanma_records, sanma_report) = run_batch_simulation(&sanma_rules, &cfg);
        assert_eq!(sanma_records.len(), 60);
        assert!(sanma_records.iter().all(|r| r.sanma));
        assert!(
            sanma_records.iter().any(|r| r.kita_count > 0),
            "expected COM AI to extract Kita in 3P batch"
        );
        assert!(sanma_report.tenpai_rate > 0.5);

        // AnalysisFilter.sanma cleanly partitions mixed 4P + 3P records
        let four_p_rules = Rules::mahjong_soul();
        let (mut mixed, _) = run_batch_simulation(
            &four_p_rules,
            &SimulationConfig {
                num_hands: 20,
                ev_shanten_threshold: 1,
                seed: 888,
            },
        );
        mixed.extend(sanma_records);

        let only_3p = compute_detailed_analysis(
            &mixed,
            &AnalysisFilter {
                sanma: Some(true),
                ..Default::default()
            },
        );
        let only_4p = compute_detailed_analysis(
            &mixed,
            &AnalysisFilter {
                sanma: Some(false),
                ..Default::default()
            },
        );
        assert_eq!(only_3p.hands_played, 60);
        assert_eq!(only_4p.hands_played, 20);
    }

    #[test]
    fn test_deal_continuation_wall_conserves_tile_counts_and_akadora() {
        let rules = Rules::mahjong_soul();
        // Place all 4 copies of 1m + red 5p + 2 regular 5p + 1 dora indicator (1s)
        let placed = vec![
            Tile::new(0, false),
            Tile::new(0, false),
            Tile::new(0, false),
            Tile::new(0, false),
            Tile::new(TILE_5P as u8, true),
            Tile::new(TILE_5P as u8, false),
            Tile::new(TILE_5P as u8, false),
            Tile::new(18, false),
        ];
        let wall = deal_continuation_wall(&rules, &placed, 18, 12345);
        assert_eq!(wall.draws.len(), 18);
        assert_eq!(wall.rinshan_draws.len(), 4);
        assert_eq!(wall.kandora_indicators.len(), 4);
        assert_eq!(wall.kan_uradora_indicators.len(), 4);

        // Combine placed + all dealt continuation tiles: never exceed 4 copies of any kind,
        // and red 5p must never appear twice.
        let mut counts = [0u8; NUM_TILES];
        let mut red_5p = 0u8;
        for t in placed
            .iter()
            .chain(wall.draws.iter())
            .chain(wall.rinshan_draws.iter())
            .chain(std::iter::once(&wall.uradora_indicator))
            .chain(wall.kandora_indicators.iter())
            .chain(wall.kan_uradora_indicators.iter())
        {
            counts[t.kind as usize] += 1;
            if t.kind as usize == TILE_5P && t.is_red {
                red_5p += 1;
            }
        }
        assert_eq!(counts[0], 4, "no extra 1m should be dealt");
        assert!(
            counts.iter().all(|&c| c <= 4),
            "tile pool exceeded 4 copies"
        );
        assert_eq!(red_5p, 1, "red 5p must be conserved without duplication");

        // 3P Sanma continuation wall must never deal 2m..8m or red 5m
        let mut sanma = Rules::mahjong_soul();
        sanma.sanma = true;
        sanma.sanma_kita = true;
        let wall_3p = deal_continuation_wall(&sanma, &[], 18, 999);
        for t in wall_3p
            .draws
            .iter()
            .chain(wall_3p.rinshan_draws.iter())
            .chain(std::iter::once(&wall_3p.uradora_indicator))
            .chain(wall_3p.kandora_indicators.iter())
            .chain(wall_3p.kan_uradora_indicators.iter())
        {
            assert!(
                sanma.allows_kind(t.kind as usize),
                "3P wall dealt disallowed kind {}",
                t.kind
            );
            assert!(
                !(t.kind as usize == TILE_5M && t.is_red),
                "3P wall dealt red 5m"
            );
        }
    }

    #[test]
    fn test_compute_detailed_analysis_supports_extended_turns_up_to_24() {
        let mut rec = simulate_single_hand(&Rules::mahjong_soul(), 1, 55, 1);
        rec.shanten_by_turn = (0..22).map(|i| if i < 10 { 2 } else { 0 }).collect();
        let report = compute_detailed_analysis(&[rec], &AnalysisFilter::default());
        assert_eq!(report.avg_shanten_by_turn.len(), 22);
        assert!((report.avg_shanten_by_turn[0] - 2.0).abs() < 1e-9);
        assert!((report.avg_shanten_by_turn[21] - 0.0).abs() < 1e-9);
    }

    #[test]
    fn test_com_solo_ankan_isolated_from_player_classic_solo() {
        // Hand with a natural closed quad (1111m 234p 567s 888p 9s):
        // Player Classic Solo (`com_solo_ankan: false`) must never evaluate Ankan,
        // whereas COM Solo (`com_solo_ankan: true`) evaluates Ankan cleanly without Realistic4p overhead.
        let rules = Rules::mahjong_soul();
        let hand = HandCounts::from_mpsz("1111m234888p5679s").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[0] = 0;
        vis[18] = 1; // 1s dora indicator

        let player_solo = analyze_discards_full(
            &hand,
            &[18],
            &vis,
            0,
            0,
            5,
            0,
            &[],
            &rules,
            &EvOptions::default(),
            None,
        );
        assert!(
            player_solo.ankan_candidates.is_empty(),
            "player Classic Solo must never emit Ankan candidates"
        );

        let com_opts = EvOptions {
            com_solo_ankan: true,
            ..EvOptions::default()
        };
        let com_solo =
            analyze_discards_full(&hand, &[18], &vis, 0, 0, 5, 0, &[], &rules, &com_opts, None);
        assert_eq!(
            com_solo.ankan_candidates.len(),
            1,
            "COM Solo with com_solo_ankan must evaluate the 1m quad"
        );
        assert!(
            com_solo.ankan_candidates[0].ev_computed
                && com_solo.ankan_candidates[0].expected_score > 0.0
        );
    }
}
