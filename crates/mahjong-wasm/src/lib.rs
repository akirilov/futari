//! WebAssembly (`wasm-bindgen`) entry points for Futari's pure-Rust `mahjong-core` engine.
//!
//! All JS-facing functions validate untrusted inputs at the boundary:
//! - Clamping `rules.max_turns` (`1..=24`), cache caps (`<= 1_000_000`), simulation batch sizes,
//!   and finite EV calibration multipliers.
//! - Verifying `dora_indicators` (`<= 5`, `0..33`), `ankans` (`<= 4`, unique, `0..33`),
//!   disjointness between closed `hand` tiles and locked `ankans`, and that `ankan_akadora` bits
//!   correspond only to locked 5-tile Ankans (`5m`/`5p`/`5s`).

use mahjong_core::{
    analyze_discards_full, branch_from_snapshot, build_safety_context, compute_detailed_analysis,
    count_dora_for_with_ankans, count_dora_for_with_melds, deal_continuation_wall, deal_hand,
    estimate_yaku_odds, evaluate_call_decision, evaluate_open_hand, evaluate_push_fold,
    evaluate_riichi_ankan_decision, evaluate_riichi_decision_full,
    explain_discard_yaku_with_pure_dama, find_isolated_non_dora_honor_for, init_tables,
    is_tenpai_furiten_with_melds, is_valid_riichi_ankan, make_bot, pack_ankans, parse_game_log,
    parse_mpsz_tiles, parse_scenario_text, play_round_recording_mjai, replay_kyoku_snapshots,
    rollout_log_branch, run_batch_simulation, score_hand, score_hand_counts_with_melds,
    shanten_with_melds, simulate_4p_matches, simulate_4p_rounds, simulate_preceding_rounds,
    simulate_single_hand, ukeire_from_hand_with_melds, ukeire_with_melds, wait_ron_weight,
    AnalysisFilter, AssistGrade, BotConfig, BotKind, BotPolicy, CallAction, CallDecisionResult,
    CallEvalOptions, CallFrom, CustomTableSpec, DiscardYakuBreakdown, EvModel, EvOptions,
    ExplainActionKind, HandAnalysisResult, HandCounts, HandRecord, HououBayesianSafetyModel,
    MatchLength, MatchStartConfig, MatchState, OpponentThreat, ParsedKyoku, PushCandidateInput,
    PushFoldResult, RiichiDecisionResult, RoundPhase, RoundState, Rules, SafetyModel, Sim4pReport,
    SimulationConfig, Tile, TileSafety, TurnAction, TurnSnapshot, UkeireTile, WaitBreakdownItem,
    Wall136, WinContext, Wind, Yaku, YakuBreakdownItem, YakuOddsRequest, AKA_MAN, AKA_PIN, AKA_SOU,
    DEFAULT_FURITEN_K, DEFAULT_REALISTIC_IPPATSU_KEEP, DEFAULT_REALISTIC_K_DAMA,
    DEFAULT_REALISTIC_K_RIICHI, NUM_TILES,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const MAX_CACHE_STATES_CAP: usize = 1_000_000;
const MAX_SIM_CHUNK_COUNT: u32 = 1_000;
const MAX_BATCH_SIM_HANDS: usize = 50_000;

const fn default_true() -> bool {
    true
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn from_js<T: for<'de> Deserialize<'de>>(value: JsValue) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn validate_indicators_inner(inds: &[u8]) -> Result<(), String> {
    if inds.len() > 5 {
        return Err("Too many dora indicators (max 5)".to_string());
    }
    for &ind in inds {
        if (ind as usize) >= NUM_TILES {
            return Err("Dora indicator tile kind out of range 0..33".to_string());
        }
    }
    Ok(())
}

fn validate_ankans_inner(ankans: &[u8]) -> Result<(), String> {
    if ankans.len() > 4 {
        return Err("Too many ankans (max 4)".to_string());
    }
    for (i, &ak) in ankans.iter().enumerate() {
        if (ak as usize) >= NUM_TILES {
            return Err("Ankan tile kind out of range 0..33".to_string());
        }
        if ankans[..i].contains(&ak) {
            return Err("Duplicate ankan tile kind".to_string());
        }
    }
    Ok(())
}

/// Validates and assembles a `HandCounts` + `visible_outside` array + `discarded_mask`
/// for any endpoint accepting closed hand tiles alongside optional locked Ankans.
///
/// Enforces:
/// - `hand` tile count matches `expected_full_len - 3 * ankans.len()`.
/// - No tile kind locked in `ankans` also appears in `hand` (prevents `>= 5` copies).
/// - `ankan_akadora` bits are masked strictly to 5-tile kinds actually present in `ankans`
///   and not already marked red in `hand` (prevents phantom red fives).
fn prepare_hand_context(
    tiles: &[Tile],
    expected_full_len: usize,
    ankans: &[u8],
    ankan_akadora: u8,
    dora_indicators: &[u8],
    visible_outside: &[u8],
    discarded_kinds: &[u8],
) -> Result<(HandCounts, [u8; NUM_TILES], u64), String> {
    validate_ankans_inner(ankans)?;
    let expected_len = expected_full_len.saturating_sub(3 * ankans.len());
    if tiles.len() != expected_len {
        return Err("Hand tile count does not match locked ankans".to_string());
    }
    validate_indicators_inner(dora_indicators)?;

    let mut hand = HandCounts::from_tiles(tiles)?;
    let mut allowed_ankan_aka = 0u8;
    for &ak in ankans {
        let k = ak as usize;
        if hand.counts[k] > 0 {
            return Err("Closed hand overlaps with locked ankan tile kind".to_string());
        }
        match k {
            4 => allowed_ankan_aka |= AKA_MAN,
            13 => allowed_ankan_aka |= AKA_PIN,
            22 => allowed_ankan_aka |= AKA_SOU,
            _ => {}
        }
    }
    let validated_ankan_aka = ankan_akadora & allowed_ankan_aka;
    if (hand.akadora & validated_ankan_aka) != 0 {
        return Err("Duplicate red five between closed hand and locked ankan".to_string());
    }
    hand.akadora |= validated_ankan_aka;

    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let discarded_mask = kinds_to_discarded_mask(discarded_kinds);
    Ok((hand, vis, discarded_mask))
}

fn sanitize_seed(seed: f64) -> u64 {
    if seed.is_finite() && seed >= 0.0 {
        seed as u64
    } else {
        0
    }
}

fn sanitize_ev_options(opts: &mut EvOptions) {
    opts.max_ev_shanten = opts.max_ev_shanten.clamp(-1, 4);
    opts.max_cache_states = opts.max_cache_states.min(MAX_CACHE_STATES_CAP);
    opts.furiten_k = if opts.furiten_k.is_finite() {
        opts.furiten_k.clamp(1.5, 4.0)
    } else {
        DEFAULT_FURITEN_K
    };
    opts.realistic_k_riichi = if opts.realistic_k_riichi.is_finite() {
        opts.realistic_k_riichi.clamp(1.0, 4.0)
    } else {
        DEFAULT_REALISTIC_K_RIICHI
    };
    opts.realistic_k_dama = if opts.realistic_k_dama.is_finite() {
        opts.realistic_k_dama.clamp(1.0, 4.0)
    } else {
        DEFAULT_REALISTIC_K_DAMA
    };
    opts.realistic_ippatsu_keep = if opts.realistic_ippatsu_keep.is_finite() {
        opts.realistic_ippatsu_keep.clamp(0.0, 1.0)
    } else {
        DEFAULT_REALISTIC_IPPATSU_KEEP
    };
    opts.table_renchan_bonus = if opts.table_renchan_bonus.is_finite() {
        opts.table_renchan_bonus.clamp(0.0, 3_000.0)
    } else {
        0.0
    };
}

fn kinds_to_discarded_mask(kinds: &[u8]) -> u64 {
    let mut mask = 0u64;
    for &k in kinds {
        if (k as usize) < NUM_TILES {
            mask |= 1u64 << k;
        }
    }
    mask
}

/// Initializes the 405,350-entry shanten MPHF lookup table in memory (~30-50ms).
#[wasm_bindgen]
pub fn init_engine() {
    init_tables();
}

/// Deals a deterministic shuffled solo hand (`DealtHand`) for `rules` and `seed`.
/// Clamps `rules.max_turns` to `1..=24`.
#[wasm_bindgen]
pub fn deal_hand_js(rules_js: JsValue, seed: f64) -> Result<JsValue, JsValue> {
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let dealt = deal_hand(&rules, sanitize_seed(seed));
    to_js(&dealt)
}

#[derive(Deserialize)]
pub struct ContinuationWallRequest {
    pub rules: Rules,
    pub placed_tiles: Vec<Tile>,
    pub future_count: u8,
    pub seed: f64,
}

/// Deals a collision-free remaining wall (`ContinuationWall`) for a custom scenario after
/// subtracting all `placed_tiles` (hand, dora indicators, discards, kita, and locked ankans).
#[wasm_bindgen]
pub fn deal_continuation_wall_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: ContinuationWallRequest = from_js(req_js)?;
    if req.placed_tiles.len() > 136 {
        return Err(JsValue::from_str("placed_tiles exceeds 136 tiles"));
    }
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    let count = req.future_count.min(26) as usize;
    let wall = deal_continuation_wall(
        &req.rules,
        &req.placed_tiles,
        count,
        sanitize_seed(req.seed),
    );
    to_js(&wall)
}

/// Computes exact shanten (`-1` = Agari, `0` = Tenpai, `1..=8`) for a closed hand with optional `locked_melds`.
#[wasm_bindgen]
pub fn compute_shanten_js(tiles_js: JsValue, locked_melds: Option<u8>) -> Result<i8, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    let melds = locked_melds.unwrap_or(0).min(4);
    let max_tiles = 14usize.saturating_sub(3 * (melds as usize));
    if tiles.is_empty() || tiles.len() > max_tiles {
        return Err(JsValue::from_str("Invalid tile count for shanten"));
    }
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    Ok(shanten_with_melds(&hand.counts, melds))
}

/// Computes exact ukeire (shanten-improving tile kinds and unseen counts) for a closed hand.
#[wasm_bindgen]
pub fn compute_ukeire_js(
    tiles_js: JsValue,
    visible_js: JsValue,
    locked_melds: Option<u8>,
) -> Result<JsValue, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    let melds = locked_melds.unwrap_or(0).min(4);
    let max_tiles = 13usize.saturating_sub(3 * (melds as usize));
    if tiles.is_empty() || tiles.len() > max_tiles {
        return Err(JsValue::from_str("Invalid tile count for ukeire"));
    }
    let visible: Vec<u8> = from_js(visible_js)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    let mut vis_arr = [0u8; NUM_TILES];
    for (i, &v) in visible.iter().take(NUM_TILES).enumerate() {
        vis_arr[i] = v.min(4);
    }
    let res = ukeire_from_hand_with_melds(&hand, &vis_arr, melds);
    to_js(&res)
}

#[derive(Deserialize)]
pub struct AnalyzeRequest {
    pub hand14: Vec<Tile>,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    #[serde(default)]
    pub ankans: Vec<u8>,
    #[serde(default)]
    pub ankan_akadora: u8,
    pub rules: Rules,
    pub options: EvOptions,
}

/// Evaluates all legal discards, Kita extractions, and Ankan declarations for a 14-tile (or
/// `14 - 3*ankans`) hand and returns a ranked `HandAnalysisResult`.
#[wasm_bindgen]
pub fn analyze_discards_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: AnalyzeRequest = from_js(req_js)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let (hand, vis, discarded_mask) = prepare_hand_context(
        &req.hand14,
        14,
        &req.ankans,
        req.ankan_akadora,
        &req.dora_indicators,
        &req.visible_outside,
        &req.discarded_kinds,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    let res = analyze_discards_full(
        &hand,
        &req.dora_indicators,
        &vis,
        req.visible_akadora & 0x07,
        discarded_mask,
        req.turn.clamp(1, 24),
        req.kita_dora.min(4),
        &req.ankans,
        &req.rules,
        &req.options,
        None,
    );
    to_js(&res)
}

#[derive(Deserialize)]
pub struct RiichiDecisionRequest {
    pub hand13: Vec<Tile>,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    #[serde(default)]
    pub ankans: Vec<u8>,
    #[serde(default)]
    pub ankan_akadora: u8,
    pub rules: Rules,
    #[serde(default)]
    pub options: EvOptions,
}

/// Compares immediate Riichi, optimal Dama (allowing future Riichi after tegawari), and Pure Dama
/// (never Riichi) for a tenpai `hand13` (`13 - 3*ankans` tiles).
#[wasm_bindgen]
pub fn evaluate_riichi_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: RiichiDecisionRequest = from_js(req_js)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let (hand, vis, discarded_mask) = prepare_hand_context(
        &req.hand13,
        13,
        &req.ankans,
        req.ankan_akadora,
        &req.dora_indicators,
        &req.visible_outside,
        &req.discarded_kinds,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    let res = evaluate_riichi_decision_full(
        &hand,
        &req.dora_indicators,
        &vis,
        req.visible_akadora & 0x07,
        discarded_mask,
        req.turn.clamp(1, 24),
        req.kita_dora.min(4),
        &req.ankans,
        &req.rules,
        &req.options,
    );
    to_js(&res)
}

#[derive(Deserialize)]
pub struct RiichiAnkanRequest {
    pub hand13: Vec<Tile>,
    pub drawn_tile: Tile,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    #[serde(default)]
    pub ankans: Vec<u8>,
    #[serde(default)]
    pub ankan_akadora: u8,
    #[serde(default)]
    pub is_double_riichi: bool,
    pub rules: Rules,
    #[serde(default)]
    pub options: EvOptions,
}

/// Checks strict Tenhou / Mahjong Soul Riichi Okuri-kan legality (wait and decomposition invariance).
#[wasm_bindgen]
pub fn check_riichi_ankan_js(
    hand13_js: JsValue,
    ankans_js: JsValue,
    drawn_kind: u8,
) -> Result<bool, JsValue> {
    let tiles: Vec<Tile> = from_js(hand13_js)?;
    let ankans: Vec<u8> = from_js(ankans_js)?;
    validate_ankans_inner(&ankans).map_err(|e| JsValue::from_str(&e))?;
    let expected_len = 13usize.saturating_sub(3 * ankans.len());
    if tiles.len() != expected_len {
        return Ok(false);
    }
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    if ankans.iter().any(|&ak| hand.counts[ak as usize] > 0) {
        return Ok(false);
    }
    Ok(is_valid_riichi_ankan(&hand.counts, &ankans, drawn_kind))
}

/// Evaluates whether to declare Riichi Okuri-kan vs. tsumogiri when drawing the 4th tile while Riichi-locked.
#[wasm_bindgen]
pub fn evaluate_riichi_ankan_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: RiichiAnkanRequest = from_js(req_js)?;
    if (req.drawn_tile.kind as usize) >= NUM_TILES {
        return Err(JsValue::from_str("drawn_tile kind out of range 0..33"));
    }
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let (hand, vis, discarded_mask) = prepare_hand_context(
        &req.hand13,
        13,
        &req.ankans,
        req.ankan_akadora,
        &req.dora_indicators,
        &req.visible_outside,
        &req.discarded_kinds,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    let res = evaluate_riichi_ankan_decision(
        &hand,
        req.drawn_tile.kind,
        req.drawn_tile.is_red,
        &req.dora_indicators,
        &vis,
        req.visible_akadora & 0x07,
        discarded_mask,
        req.turn.clamp(1, 24),
        req.kita_dora.min(4),
        &req.ankans,
        req.is_double_riichi,
        &req.rules,
        &req.options,
    );
    to_js(&res)
}

#[derive(Deserialize)]
pub struct ScoreRequest {
    pub hand14: Vec<Tile>,
    pub win_tile: u8,
    pub dora_indicators: Vec<u8>,
    pub uradora_indicators: Vec<u8>,
    #[serde(default = "default_true")]
    pub is_tsumo: bool,
    pub is_riichi: bool,
    pub is_double_riichi: bool,
    pub is_ippatsu: bool,
    pub is_haitei: bool,
    #[serde(default)]
    pub is_rinshan: bool,
    pub is_tenhou: bool,
    #[serde(default)]
    pub kita_dora: u8,
    #[serde(default)]
    pub ankans: Vec<u8>,
    #[serde(default)]
    pub ankan_akadora: u8,
    pub rules: Rules,
}

/// Scores a complete winning hand (`14 - 3*ankans` closed tiles + `ankans`), returning `ScoreResult` or `null`.
/// Rejects invalid `win_tile` membership, overlapping hand/ankan kinds, or impossible flag combinations.
#[wasm_bindgen]
pub fn score_hand_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: ScoreRequest = from_js(req_js)?;
    if (req.win_tile as usize) >= NUM_TILES {
        return Err(JsValue::from_str("win_tile out of range 0..33"));
    }
    validate_indicators_inner(&req.uradora_indicators).map_err(|e| JsValue::from_str(&e))?;

    let (hand, _, _) = prepare_hand_context(
        &req.hand14,
        14,
        &req.ankans,
        req.ankan_akadora,
        &req.dora_indicators,
        &[],
        &[],
    )
    .map_err(|e| JsValue::from_str(&e))?;

    if hand.counts[req.win_tile as usize] == 0 {
        return Err(JsValue::from_str("win_tile is not present in hand14"));
    }

    let kita = if req.rules.kita_enabled() {
        let max_kita = if req.ankans.contains(&30) {
            0
        } else {
            4u8.saturating_sub(hand.counts[30])
        };
        req.kita_dora.min(max_kita)
    } else {
        0
    };
    let (packed_ankans, ankan_cnt) = pack_ankans(&req.ankans);
    let dora = count_dora_for_with_ankans(
        &hand.counts,
        &req.ankans,
        &req.dora_indicators,
        req.rules.sanma,
        kita,
    );
    let uradora = if req.is_riichi && req.rules.uradora {
        count_dora_for_with_ankans(
            &hand.counts,
            &req.ankans,
            &req.uradora_indicators,
            req.rules.sanma,
            kita,
        )
    } else {
        0
    };
    let is_rinshan = req.is_rinshan && req.is_tsumo;
    let is_tenhou = req.is_tenhou
        && req.is_tsumo
        && !req.is_riichi
        && !is_rinshan
        && req.ankans.is_empty()
        && kita == 0;
    let ctx = WinContext {
        win_tile: req.win_tile,
        is_tsumo: req.is_tsumo,
        is_riichi: req.is_riichi,
        is_double_riichi: req.is_double_riichi,
        is_ippatsu: req.is_ippatsu && !is_rinshan,
        is_haitei: req.is_haitei && !is_rinshan,
        is_rinshan,
        is_chankan: false,
        is_tenhou,
        is_chiihou: false,
        dora,
        akadora: hand.akadora_count(),
        uradora,
        kita_dora: kita,
        ankans: packed_ankans,
        ankan_count: ankan_cnt,
    };
    let res = score_hand(&hand.counts, &ctx, &req.rules);
    to_js(&res)
}

/// Finds the first isolated non-dora honor tile for the `Z` auto-discard shortcut.
#[wasm_bindgen]
pub fn find_isolated_honor_js(
    hand14_js: JsValue,
    dora_indicators_js: JsValue,
    sanma: Option<bool>,
    kita_enabled: Option<bool>,
) -> Result<JsValue, JsValue> {
    let tiles: Vec<Tile> = from_js(hand14_js)?;
    if tiles.is_empty() || tiles.len() > 14 {
        return Err(JsValue::from_str("Hand must contain 1..=14 tiles"));
    }
    let dora_inds: Vec<u8> = from_js(dora_indicators_js)?;
    validate_indicators_inner(&dora_inds).map_err(|e| JsValue::from_str(&e))?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    let res = find_isolated_non_dora_honor_for(
        &hand,
        &dora_inds,
        sanma.unwrap_or(false),
        kita_enabled.unwrap_or(false),
    );
    to_js(&res)
}

/// Parses an MPSZ string (e.g., `"123m05p789s11z"`) into an array of `Tile` objects.
#[wasm_bindgen]
pub fn parse_mpsz_js(input: &str) -> Result<JsValue, JsValue> {
    let tiles = parse_mpsz_tiles(input).map_err(|e| JsValue::from_str(&e))?;
    to_js(&tiles)
}

/// Formats a tile list (up to 136 tiles) into canonical sorted MPSZ notation.
#[wasm_bindgen]
pub fn format_mpsz_js(tiles_js: JsValue) -> Result<String, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    if tiles.len() > 136 {
        return Err(JsValue::from_str("Too many tiles to format"));
    }
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    Ok(hand.to_mpsz())
}

/// Parses a `.hmr` key=value, MPSZ, or integer-ID scenario text into `CustomScenario`.
#[wasm_bindgen]
pub fn parse_scenario_js(text: &str) -> Result<JsValue, JsValue> {
    let sc = parse_scenario_text(text).map_err(|e| JsValue::from_str(&e))?;
    to_js(&sc)
}

/// Runs a deterministic chunk (capped at `MAX_SIM_CHUNK_COUNT = 1_000`) of COM solo simulations.
#[wasm_bindgen]
pub fn simulate_chunk_js(
    rules_js: JsValue,
    ev_shanten_threshold: i8,
    start_index: u32,
    count: u32,
    base_seed: f64,
) -> Result<JsValue, JsValue> {
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let safe_count = count.min(MAX_SIM_CHUNK_COUNT);
    let safe_thresh = ev_shanten_threshold.clamp(0, 3);

    let mut records = Vec::with_capacity(safe_count as usize);
    let seed0 = sanitize_seed(base_seed);
    for i in 0..safe_count {
        let idx = (start_index as u64) + (i as u64);
        let hand_seed = seed0.wrapping_add(idx.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        records.push(simulate_single_hand(
            &rules,
            safe_thresh,
            hand_seed,
            idx + 1,
        ));
    }
    to_js(&records)
}

/// Runs a full COM batch simulation (capped at `MAX_BATCH_SIM_HANDS = 50_000`) and aggregates analytics.
#[wasm_bindgen]
pub fn run_batch_simulation_js(rules_js: JsValue, config_js: JsValue) -> Result<JsValue, JsValue> {
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let mut config: SimulationConfig = from_js(config_js)?;
    config.num_hands = config.num_hands.min(MAX_BATCH_SIM_HANDS);
    config.ev_shanten_threshold = config.ev_shanten_threshold.clamp(0, 3);

    let (records, report) = run_batch_simulation(&rules, &config);
    #[derive(Serialize)]
    struct BatchOut {
        records: Vec<HandRecord>,
        report: mahjong_core::DetailedAnalysisReport,
    }
    to_js(&BatchOut { records, report })
}

/// Aggregates filtered `HandRecord` slices into the 7-tab `DetailedAnalysisReport`.
#[wasm_bindgen]
pub fn compute_detailed_analysis_js(
    records_js: JsValue,
    filter_js: JsValue,
) -> Result<JsValue, JsValue> {
    let records: Vec<HandRecord> = from_js(records_js)?;
    let filter: AnalysisFilter = from_js(filter_js)?;
    let report = compute_detailed_analysis(&records, &filter);
    to_js(&report)
}

/// Estimates target-yaku completion probabilities via CRN Monte Carlo rollouts (`YakuOddsResult`).
#[wasm_bindgen]
pub fn estimate_yaku_odds_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: YakuOddsRequest = from_js(req_js)?;
    validate_indicators_inner(&req.dora_indicators).map_err(|e| JsValue::from_str(&e))?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);
    let res = estimate_yaku_odds(&req).map_err(|e| JsValue::from_str(&e))?;
    to_js(&res)
}

#[derive(Deserialize)]
pub struct ExplainDiscardYakuRequest {
    pub hand14: Vec<Tile>,
    pub action: ExplainActionKind,
    pub tile: Tile,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    #[serde(default)]
    pub ankans: Vec<u8>,
    #[serde(default)]
    pub ankan_akadora: u8,
    #[serde(default)]
    pub force_dama: Option<bool>,
    #[serde(default)]
    pub pure_dama: bool,
    pub rules: Rules,
    pub options: EvOptions,
}

/// Computes the exact DP-propagated yaku and tenpai-wait breakdown for a candidate discard, Kita,
/// or Ankan action (supporting forced Riichi, optimal Dama, and Pure Dama breakdowns).
#[wasm_bindgen]
pub fn explain_discard_yaku_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: ExplainDiscardYakuRequest = from_js(req_js)?;
    if (req.tile.kind as usize) >= NUM_TILES {
        return Err(JsValue::from_str("action tile kind out of range 0..33"));
    }
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let (hand, vis, discarded_mask) = prepare_hand_context(
        &req.hand14,
        14,
        &req.ankans,
        req.ankan_akadora,
        &req.dora_indicators,
        &req.visible_outside,
        &req.discarded_kinds,
    )
    .map_err(|e| JsValue::from_str(&e))?;

    let res = explain_discard_yaku_with_pure_dama(
        &hand,
        req.action,
        req.tile,
        &req.dora_indicators,
        &vis,
        req.visible_akadora & 0x07,
        discarded_mask,
        req.turn.clamp(1, 24),
        req.kita_dora.min(4),
        &req.ankans,
        req.force_dama,
        req.pure_dama,
        &req.rules,
        &req.options,
    );
    to_js(&res)
}

// ============================================================================
// Phase 5: 4-Player Table, Bots, Coach, Self-Play, and Log Review / Branching
// ============================================================================

#[derive(Deserialize)]
pub struct Start4pMatchRequest {
    pub length: MatchLength,
    pub rules: Rules,
    pub seed: f64,
    #[serde(default)]
    pub human_seat: u8,
    #[serde(default)]
    pub start_config: Option<MatchStartConfig>,
}

#[derive(Deserialize)]
pub struct SimulatePrecedingRoundsRequest {
    pub round_wind: Wind,
    pub kyoku: u8,
    pub rules: Rules,
    pub seed: f64,
}

#[derive(Deserialize)]
pub struct BuildCustomTableRequest {
    pub spec: CustomTableSpec,
    pub seed: f64,
}

#[derive(Serialize)]
struct Match4pStepOutput {
    match_state: MatchState,
    legal_turn_actions: Vec<TurnAction>,
    legal_call_actions: Vec<CallAction>,
    acted_seat: Option<u8>,
    acted_summary: Option<String>,
}

fn build_match_step_output(
    match_state: MatchState,
    human_seat: u8,
    acted_seat: Option<u8>,
    acted_summary: Option<String>,
) -> Match4pStepOutput {
    let n = match_state.round.player_count();
    let hs = human_seat % n;
    let legal_turn_actions = match_state.round.legal_turn_actions(hs);
    let legal_call_actions = match_state.round.legal_call_actions(hs);
    Match4pStepOutput {
        match_state,
        legal_turn_actions,
        legal_call_actions,
        acted_seat,
        acted_summary,
    }
}

/// Starts a new deterministic 4-player or 3-player (Sanma) match (`EastOnly` or `Hanchan`),
/// optionally starting at a custom wind/kyoku with manual or fast Houou-simulated scores,
/// and returns the initial `MatchState` plus legal actions for `human_seat`.
#[wasm_bindgen]
pub fn start_4p_match_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Start4pMatchRequest = from_js(req_js)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    let seed = sanitize_seed(req.seed);
    let ms = if let Some(cfg) = req.start_config {
        MatchState::new_with_config(req.length, req.rules, seed, cfg)
    } else {
        MatchState::new(req.length, req.rules, seed)
    };
    to_js(&build_match_step_output(ms, req.human_seat, None, None))
}

/// Rapidly generates plausible preceding-round scores, honba, and riichi sticks from East 1
/// up to `(round_wind, kyoku)` using published Houou outcome & Oya payout distributions.
#[wasm_bindgen]
pub fn simulate_preceding_rounds_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: SimulatePrecedingRoundsRequest = from_js(req_js)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    let out = simulate_preceding_rounds(
        req.round_wind,
        req.kyoku,
        req.rules,
        sanitize_seed(req.seed),
    );
    to_js(&out)
}

/// Validates and constructs a strictly tile-conserving 4P/3P `RoundState` from a user-edited or
/// URL-shared `CustomTableSpec`, filling unspecified opponent hands & wall from unseen tiles.
#[wasm_bindgen]
pub fn build_custom_table_round_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: BuildCustomTableRequest = from_js(req_js)?;
    req.spec.rules.max_turns = req.spec.rules.max_turns.clamp(1, 24);
    let round = RoundState::from_custom_table(req.spec, sanitize_seed(req.seed))
        .map_err(|e| JsValue::from_str(&e))?;
    to_js(&round)
}

#[derive(Deserialize)]
pub struct Apply4pTurnActionRequest {
    pub match_state: MatchState,
    pub seat: u8,
    pub action: TurnAction,
    #[serde(default)]
    pub human_seat: u8,
}

/// Applies `action` for `seat` on `match_state.round` (validated against exact 4P/3P legality).
#[wasm_bindgen]
pub fn apply_4p_turn_action_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Apply4pTurnActionRequest = from_js(req_js)?;
    let n = req.match_state.round.player_count();
    let seat = req.seat % n;
    req.match_state
        .round
        .apply_turn_action(seat, req.action)
        .map_err(|e| JsValue::from_str(&e))?;
    to_js(&build_match_step_output(
        req.match_state,
        req.human_seat,
        Some(seat),
        None,
    ))
}

#[derive(Deserialize)]
pub struct Resolve4pCallsRequest {
    pub match_state: MatchState,
    pub human_seat: u8,
    pub human_action: CallAction,
    pub bot_kind: BotKind,
}

/// Resolves an `AwaitingCalls` window using `human_action` for `human_seat` and `bot_kind` for
/// the active opponent seats (enforcing exact `Ron > Pon/Daiminkan > Chi > Next Draw` priority).
#[wasm_bindgen]
pub fn resolve_4p_calls_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Resolve4pCallsRequest = from_js(req_js)?;
    let n = req.match_state.round.player_count();
    let hs = req.human_seat % n;
    let discarder = match req.match_state.round.phase {
        RoundPhase::AwaitingCalls { discarder, .. } => discarder,
        _ => return Err(JsValue::from_str("Round is not awaiting calls")),
    };
    let mut actions = [CallAction::Pass; 4];
    let mut bot = make_bot(req.bot_kind, BotConfig::default());
    for s in 0..n {
        if s == discarder {
            continue;
        }
        if s == hs {
            actions[s as usize] = req.human_action;
        } else if req.match_state.round.legal_call_actions(s).len() > 1 {
            actions[s as usize] = bot.choose_call_action(&req.match_state.round, s);
        }
    }
    req.match_state
        .round
        .resolve_calls(actions)
        .map_err(|e| JsValue::from_str(&e))?;
    to_js(&build_match_step_output(req.match_state, hs, None, None))
}

#[derive(Deserialize)]
pub struct Step4pBotRequest {
    pub match_state: MatchState,
    pub human_seat: u8,
    pub bot_kind: BotKind,
}

/// Advances a single bot turn or bot-only call window (returns immediately without acting if it is
/// `human_seat`'s turn or `human_seat` has a non-`Pass` call decision).
#[wasm_bindgen]
pub fn step_4p_bot_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Step4pBotRequest = from_js(req_js)?;
    let n = req.match_state.round.player_count();
    let hs = req.human_seat % n;
    let mut bot = make_bot(req.bot_kind, BotConfig::default());

    match req.match_state.round.phase {
        RoundPhase::RoundOver { .. } => {
            to_js(&build_match_step_output(req.match_state, hs, None, None))
        }
        RoundPhase::AwaitingTurnAction { seat, .. } => {
            if seat == hs {
                return to_js(&build_match_step_output(req.match_state, hs, None, None));
            }
            let act = bot.choose_turn_action(&req.match_state.round, seat);
            let summary = format!("{act:?}");
            req.match_state
                .round
                .apply_turn_action(seat, act)
                .map_err(|e| JsValue::from_str(&e))?;
            to_js(&build_match_step_output(
                req.match_state,
                hs,
                Some(seat),
                Some(summary),
            ))
        }
        RoundPhase::AwaitingCalls { discarder, .. } => {
            if hs != discarder && req.match_state.round.legal_call_actions(hs).len() > 1 {
                return to_js(&build_match_step_output(req.match_state, hs, None, None));
            }
            let mut actions = [CallAction::Pass; 4];
            for s in 0..n {
                if s != discarder && req.match_state.round.legal_call_actions(s).len() > 1 {
                    actions[s as usize] = bot.choose_call_action(&req.match_state.round, s);
                }
            }
            req.match_state
                .round
                .resolve_calls(actions)
                .map_err(|e| JsValue::from_str(&e))?;
            to_js(&build_match_step_output(req.match_state, hs, None, None))
        }
    }
}

#[derive(Deserialize)]
pub struct Advance4pMatchRequest {
    pub match_state: MatchState,
    #[serde(default)]
    pub human_seat: u8,
}

/// Advances `match_state` to the next round (handling `renchan`, `honba`, `tobi`, `Shaa-nyuu`,
/// and All-Last `agari-yame`), returning `{ continued, match_state, legal_turn_actions, legal_call_actions }`.
#[wasm_bindgen]
pub fn advance_4p_match_round_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Advance4pMatchRequest = from_js(req_js)?;
    let continued = req
        .match_state
        .advance_after_round()
        .map_err(|e| JsValue::from_str(&e))?;
    let n = req.match_state.round.player_count();
    let hs = req.human_seat % n;
    #[derive(Serialize)]
    struct AdvanceOut {
        continued: bool,
        match_state: MatchState,
        legal_turn_actions: Vec<TurnAction>,
        legal_call_actions: Vec<CallAction>,
    }
    let legal_turn_actions = req.match_state.round.legal_turn_actions(hs);
    let legal_call_actions = req.match_state.round.legal_call_actions(hs);
    to_js(&AdvanceOut {
        continued,
        match_state: req.match_state,
        legal_turn_actions,
        legal_call_actions,
    })
}

#[derive(Deserialize)]
pub struct Coach4pRequest {
    pub round: RoundState,
    pub seat: u8,
    #[serde(default)]
    pub options: Option<EvOptions>,
    #[serde(default)]
    pub max_cache_states: Option<usize>,
}

/// Builds sanitized, table-aware `EvOptions` for `get_4p_coach_analysis_js` and
/// `explain_4p_coach_yaku_js` so live tables and Log Review honor Solo-parity solver settings
/// (`max_ev_shanten`, `allow_tegawari`, `max_cache_states`, `realistic_*`, `compute_open_ev`)
/// while always staying in `EvModel::Realistic4p` (preserving `EvModel::Solo` isolation).
fn build_coach_ev_options(
    round: &RoundState,
    seat: u8,
    is_open: bool,
    options: Option<EvOptions>,
    fallback_cache_states: Option<usize>,
) -> EvOptions {
    let fallback_cap = fallback_cache_states
        .unwrap_or(200_000)
        .clamp(1, MAX_CACHE_STATES_CAP);
    let mut base = options.unwrap_or_else(|| {
        let mut d = EvOptions::default();
        d.max_ev_shanten = 2;
        d.max_cache_states = fallback_cap;
        d.compute_open_ev = true;
        d
    });
    base.ev_model = EvModel::Realistic4p;
    if base.max_cache_states == 0 {
        base.max_cache_states = fallback_cap;
    }
    sanitize_ev_options(&mut base);
    base.compute_open_ev = base.compute_open_ev && !is_open;
    round.build_table_ev_options(seat, base)
}

#[derive(Serialize)]
struct OpenDiscardCoachRow {
    discard: Tile,
    shanten: i8,
    ukeire_count: u8,
    ukeire_tiles: Vec<UkeireTile>,
    is_furiten: bool,
    ev_computed: bool,
    expected_score: f64,
    ev_loss: f64,
    win_prob: f64,
    tenpai_prob: f64,
    avg_win_score: f64,
    grade: AssistGrade,
}

#[derive(Serialize)]
struct RiichiDecisionEntry {
    tile: Tile,
    decision: RiichiDecisionResult,
}

#[derive(Serialize)]
struct Coach4pAnalysis {
    seat: u8,
    shanten: i8,
    is_open: bool,
    turn: u8,
    kita_dora: u8,
    is_double_riichi_eligible: bool,
    seat_wind: Wind,
    round_wind: Wind,
    dora_indicators: Vec<u8>,
    remaining_by_kind: Vec<u8>,
    table_ron_weights: Option<Vec<f64>>,
    table_cutoff_bonus: f64,
    table_renchan_bonus: f64,
    threats: Vec<OpponentThreat>,
    tile_safeties: Vec<TileSafety>,
    push_fold: Option<PushFoldResult>,
    discard_analysis: Option<HandAnalysisResult>,
    open_discards: Vec<OpenDiscardCoachRow>,
    call_decision: Option<CallDecisionResult>,
    riichi_decision: Option<RiichiDecisionResult>,
    riichi_decisions: Vec<RiichiDecisionEntry>,
}

/// Runs the combined 4P/3P Coach (table-aware offensive EV + Open EV + full Solo-parity Grades,
/// Ukeire, Furiten, Riichi vs. Dama / Pure Dama decisions + Bayesian discard safety + Push/Fold +
/// Call Judgment) for `seat` at the exact `round` state.
#[wasm_bindgen]
pub fn get_4p_coach_analysis_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: Coach4pRequest = from_js(req_js)?;
    let round = &req.round;
    let n = round.player_count();
    let seat = req.seat % n;
    let st = &round.seats[seat as usize];
    let locked = st.melds.len() as u8;
    let shanten = shanten_with_melds(&st.hand.counts, locked);
    let rules = round.rules_for_seat(seat);
    let kita_dora = if rules.kita_enabled() {
        st.kita_dora()
    } else {
        0
    };
    let dora_inds = round.wall.dora_indicators();
    let opps = round.opponent_public_states(seat);
    let safety_model = HououBayesianSafetyModel;
    let safety_ctx = build_safety_context(round, seat, &opps, &dora_inds, &rules);

    let threats: Vec<OpponentThreat> = opps
        .iter()
        .map(|o| safety_model.assess_opponent_threat(o, &safety_ctx))
        .collect();

    let mut tile_safeties = Vec::new();
    for (k, &cnt) in st.hand.counts.iter().enumerate() {
        if cnt > 0 {
            tile_safeties.push(safety_model.evaluate_tile_safety(k as u8, &safety_ctx));
        }
    }

    let (vis_with_hand, _, _) = round.visibility_for_seat(seat);
    let mut rem_wall = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if rules.sanma && (1..=7).contains(&k) {
            rem_wall[k] = 0;
        } else {
            rem_wall[k] = 4u8.saturating_sub(vis_with_hand[k]);
        }
    }

    let ev_opts =
        build_coach_ev_options(round, seat, st.is_open(), req.options, req.max_cache_states);
    let table_ron_weights = ev_opts.table_ron_weights.map(|w| w.to_vec());
    let table_cutoff_bonus = ev_opts.table_cutoff_bonus;
    let table_renchan_bonus = ev_opts.table_renchan_bonus;

    let call_opts = CallEvalOptions {
        max_open_shanten: ev_opts.max_ev_shanten.clamp(-1, 3),
        max_open_states: ev_opts.max_cache_states.min(40_000),
        defense_penalty_override: None,
    };
    let (vis_outside, vis_aka) = round.visible_outside_own_hand_and_melds(seat);
    let discarded_mask = st.discarded_mask();
    let turn = round.current_turn();
    let is_double_riichi_eligible = !round.any_call_made
        && st.river.is_empty()
        && st.melds.is_empty()
        && st.kita_tiles.is_empty()
        && rules.double_riichi;

    let mut discard_analysis: Option<HandAnalysisResult> = None;
    let mut open_discards: Vec<OpenDiscardCoachRow> = Vec::new();
    let mut push_fold: Option<PushFoldResult> = None;
    let mut call_decision: Option<CallDecisionResult> = None;
    let mut riichi_decision: Option<RiichiDecisionResult> = None;
    let mut riichi_decisions: Vec<RiichiDecisionEntry> = Vec::new();

    match round.phase {
        RoundPhase::AwaitingTurnAction {
            seat: active_seat, ..
        } if active_seat == seat => {
            if !st.is_open() {
                let ankans: Vec<u8> = st
                    .melds
                    .iter()
                    .filter_map(|m| match *m {
                        mahjong_core::CalledMeld::Ankan { tile, .. } => Some(tile),
                        _ => None,
                    })
                    .collect();
                let res = analyze_discards_full(
                    &st.hand,
                    &dora_inds,
                    &vis_outside,
                    vis_aka,
                    discarded_mask,
                    turn,
                    kita_dora,
                    &ankans,
                    &rules,
                    &ev_opts,
                    None,
                );
                let push_inputs: Vec<PushCandidateInput> = res
                    .candidates
                    .iter()
                    .map(|c| PushCandidateInput {
                        discard_kind: c.discard.kind,
                        shanten_after: c.shanten,
                        offense_ev: if c.ev_computed { c.expected_score } else { 0.0 },
                        win_prob: if c.ev_computed { c.win_prob } else { 0.0 },
                    })
                    .collect();
                if !push_inputs.is_empty() {
                    push_fold = Some(evaluate_push_fold(&safety_model, &push_inputs, &safety_ctx));
                }
                // Evaluate Riichi vs. Dama / Pure Dama for ALL closed tenpai discard candidates
                if !st.is_riichi() && ev_opts.max_ev_shanten >= 0 {
                    for cand in &res.candidates {
                        if cand.shanten != 0 {
                            continue;
                        }
                        let mut h13 = st.hand;
                        if h13.remove_tile(cand.discard).is_ok() {
                            let dec = evaluate_riichi_decision_full(
                                &h13,
                                &dora_inds,
                                &vis_outside,
                                vis_aka,
                                discarded_mask | (1u64 << cand.discard.kind),
                                turn,
                                kita_dora,
                                &ankans,
                                &rules,
                                &ev_opts,
                            );
                            if riichi_decision.is_none() {
                                riichi_decision = Some(dec.clone());
                            }
                            riichi_decisions.push(RiichiDecisionEntry {
                                tile: cand.discard,
                                decision: dec,
                            });
                        }
                    }
                }
                discard_analysis = Some(res);
            } else {
                let legal = round.legal_turn_actions(seat);
                let mut push_inputs: Vec<PushCandidateInput> = Vec::new();
                for act in legal {
                    let TurnAction::Discard {
                        tile,
                        declare_riichi: false,
                    } = act
                    else {
                        continue;
                    };
                    let mut h_after = st.hand;
                    let _ = h_after.remove_tile(tile);
                    let next_mask = discarded_mask | (1u64 << tile.kind);
                    let mut vis_after = vis_outside;
                    vis_after[tile.kind as usize] =
                        vis_after[tile.kind as usize].saturating_add(1).min(4);
                    let vis_aka_after = vis_aka | tile.akadora_bit();
                    let sum = evaluate_open_hand(
                        &h_after,
                        &st.melds,
                        &dora_inds,
                        &vis_after,
                        vis_aka_after,
                        next_mask,
                        turn,
                        kita_dora,
                        &rules,
                        &ev_opts,
                        &call_opts,
                        None,
                    );
                    let uk = ukeire_with_melds(&h_after.counts, &rem_wall, locked);
                    let is_furiten = sum.shanten == 0
                        && (st.temporary_furiten
                            || st.riichi_furiten
                            || is_tenpai_furiten_with_melds(&h_after.counts, next_mask, locked));
                    push_inputs.push(PushCandidateInput {
                        discard_kind: tile.kind,
                        shanten_after: sum.shanten,
                        offense_ev: if sum.ev_computed {
                            sum.expected_score
                        } else {
                            0.0
                        },
                        win_prob: if sum.ev_computed { sum.win_prob } else { 0.0 },
                    });
                    open_discards.push(OpenDiscardCoachRow {
                        discard: tile,
                        shanten: sum.shanten,
                        ukeire_count: uk.total_count,
                        ukeire_tiles: uk.tiles,
                        is_furiten,
                        ev_computed: sum.ev_computed,
                        expected_score: sum.expected_score,
                        ev_loss: 0.0,
                        win_prob: sum.win_prob,
                        tenpai_prob: sum.tenpai_prob,
                        avg_win_score: sum.avg_win_score,
                        grade: AssistGrade::Fair,
                    });
                }
                open_discards.sort_by(|a, b| {
                    b.ev_computed
                        .cmp(&a.ev_computed)
                        .then_with(|| {
                            b.expected_score
                                .partial_cmp(&a.expected_score)
                                .unwrap_or(std::cmp::Ordering::Equal)
                        })
                        .then_with(|| a.shanten.cmp(&b.shanten))
                        .then_with(|| b.ukeire_count.cmp(&a.ukeire_count))
                });
                let best_open_ev = open_discards
                    .iter()
                    .filter(|r| r.ev_computed)
                    .map(|r| r.expected_score)
                    .fold(0.0f64, f64::max);
                for row in &mut open_discards {
                    if row.ev_computed {
                        row.ev_loss = (best_open_ev - row.expected_score).max(0.0);
                        row.grade =
                            AssistGrade::from_ratio(row.expected_score.max(0.0), best_open_ev);
                    }
                }
                if !push_inputs.is_empty() {
                    push_fold = Some(evaluate_push_fold(&safety_model, &push_inputs, &safety_ctx));
                }
            }
        }
        RoundPhase::AwaitingCalls {
            discarder,
            tile,
            is_chankan: false,
            ..
        } if discarder != seat && round.legal_call_actions(seat).len() > 1 => {
            let mut vo = vis_outside;
            let mut va = vis_aka;
            if (tile.kind as usize) < NUM_TILES {
                vo[tile.kind as usize] = vo[tile.kind as usize].saturating_sub(1);
            }
            if tile.is_red {
                va &= !tile.akadora_bit();
            }
            let delta = (discarder + n - seat) % n;
            let from_seat = if n == 3 {
                if delta == 1 {
                    CallFrom::Shimocha
                } else {
                    CallFrom::Kamicha
                }
            } else {
                CallFrom::from_relative_4p(delta)
            };
            if ev_opts.max_ev_shanten >= 0 {
                call_decision = Some(evaluate_call_decision(
                    &st.hand,
                    &st.melds,
                    tile,
                    from_seat,
                    &dora_inds,
                    &vo,
                    va,
                    discarded_mask,
                    turn,
                    kita_dora,
                    &rules,
                    &ev_opts,
                    &call_opts,
                    None,
                ));
            }
        }
        _ => {}
    }

    to_js(&Coach4pAnalysis {
        seat,
        shanten,
        is_open: st.is_open(),
        turn,
        kita_dora,
        is_double_riichi_eligible,
        seat_wind: rules.seat_wind,
        round_wind: rules.round_wind,
        dora_indicators: dora_inds,
        remaining_by_kind: rem_wall.to_vec(),
        table_ron_weights,
        table_cutoff_bonus,
        table_renchan_bonus,
        threats,
        tile_safeties,
        push_fold,
        discard_analysis,
        open_discards,
        call_decision,
        riichi_decision,
        riichi_decisions,
    })
}

#[derive(Deserialize)]
pub struct Explain4pCoachYakuRequest {
    pub round: RoundState,
    pub seat: u8,
    pub action: ExplainActionKind,
    pub tile: Tile,
    #[serde(default)]
    pub force_dama: Option<bool>,
    #[serde(default)]
    pub pure_dama: bool,
    #[serde(default)]
    pub options: Option<EvOptions>,
    #[serde(default)]
    pub max_cache_states: Option<usize>,
}

/// Computes exact yaku & wait breakdown (`DiscardYakuBreakdown`) for a candidate discard/Kita/Ankan
/// inside a live 4P/3P table or Log Review snapshot, using the same table-aware `EvOptions` as
/// `get_4p_coach_analysis_js` (enables interactive `AvgWinPopover`, `TenpaiWaitPopover`, and
/// `MoveComparisonPopover` inside `vs. COM` and `Log Review`).
#[wasm_bindgen]
pub fn explain_4p_coach_yaku_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: Explain4pCoachYakuRequest = from_js(req_js)?;
    if (req.tile.kind as usize) >= NUM_TILES {
        return Err(JsValue::from_str("action tile kind out of range 0..33"));
    }
    let round = &req.round;
    let n = round.player_count();
    let seat = req.seat % n;
    let st = &round.seats[seat as usize];
    let rules = round.rules_for_seat(seat);
    let kita_dora = if rules.kita_enabled() {
        st.kita_dora()
    } else {
        0
    };
    let dora_inds = round.wall.dora_indicators();
    let (vis_outside, vis_aka) = round.visible_outside_own_hand_and_melds(seat);
    let discarded_mask = st.discarded_mask();
    let turn = round.current_turn();

    let ev_opts =
        build_coach_ev_options(round, seat, st.is_open(), req.options, req.max_cache_states);

    if !st.is_open() {
        let ankans: Vec<u8> = st
            .melds
            .iter()
            .filter_map(|m| match *m {
                mahjong_core::CalledMeld::Ankan { tile, .. } => Some(tile),
                _ => None,
            })
            .collect();
        let breakdown = explain_discard_yaku_with_pure_dama(
            &st.hand,
            req.action,
            req.tile,
            &dora_inds,
            &vis_outside,
            vis_aka,
            discarded_mask,
            turn,
            kita_dora,
            &ankans,
            req.force_dama,
            req.pure_dama,
            &rules,
            &ev_opts,
        );
        return to_js(&breakdown);
    }

    // Open-hand explanation: exact wait & yaku breakdown for open tenpai discards
    let mut h_after = st.hand;
    let _ = h_after.remove_tile(req.tile);
    let locked = st.melds.len() as u8;
    let (vis_with_hand, _, _) = round.visibility_for_seat(seat);
    let mut rem_wall = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        rem_wall[k] = if rules.sanma && (1..=7).contains(&k) {
            0
        } else {
            4u8.saturating_sub(vis_with_hand[k])
        };
    }

    let sh = shanten_with_melds(&h_after.counts, locked);
    let uk = ukeire_with_melds(&h_after.counts, &rem_wall, locked);
    let mut waits_vec: Vec<u8> = uk.tiles.iter().map(|u| u.kind).collect();
    waits_vec.sort_unstable();
    let next_mask = discarded_mask | (1u64 << req.tile.kind);
    let is_furiten = sh == 0
        && (st.temporary_furiten
            || st.riichi_furiten
            || is_tenpai_furiten_with_melds(&h_after.counts, next_mask, locked));

    let mut total_w = 0.0f64;
    let mut score_sum = 0.0f64;
    let mut han_sum = 0.0f64;
    let mut dora_sum = 0.0f64;
    let mut aka_sum = 0.0f64;
    let mut kita_sum = 0.0f64;
    let mut yaku_weights: Vec<(Yaku, f64)> = Vec::new();

    if sh == 0 {
        for ut in &uk.tiles {
            let k = ut.kind as usize;
            let rem = ut.remaining as f64;
            if rem <= 0.0 {
                continue;
            }
            let mut h14 = h_after;
            if h14.add_tile(Tile::normal(ut.kind)).is_err() {
                continue;
            }
            let dora = count_dora_for_with_melds(
                &h14.counts,
                &st.melds,
                &dora_inds,
                rules.sanma,
                kita_dora,
            );
            let table_mult = ev_opts
                .table_ron_weights
                .and_then(|w| w.get(k).copied())
                .unwrap_or(1.0);
            let ron_w = if is_furiten {
                0.0
            } else {
                wait_ron_weight(k, &rules) * table_mult * 1.6
            };

            for (is_tsumo, weight) in [(true, rem), (false, rem * ron_w)] {
                if weight <= 0.0 {
                    continue;
                }
                let ctx = WinContext {
                    win_tile: ut.kind,
                    is_tsumo,
                    is_riichi: false,
                    is_double_riichi: false,
                    is_ippatsu: false,
                    is_haitei: false,
                    is_rinshan: false,
                    is_chankan: false,
                    is_tenhou: false,
                    is_chiihou: false,
                    dora,
                    akadora: 0,
                    uradora: 0,
                    kita_dora,
                    ankans: [0; 4],
                    ankan_count: 0,
                };
                if let Some(sc) = score_hand_counts_with_melds(&h14, &st.melds, &ctx, &rules) {
                    total_w += weight;
                    score_sum += weight * (sc.points as f64);
                    han_sum += weight * (sc.han as f64);
                    dora_sum += weight * (sc.dora as f64);
                    aka_sum += weight * (sc.akadora as f64);
                    kita_sum += weight * (sc.kita_dora as f64);
                    for y in &sc.yaku {
                        if let Some(entry) = yaku_weights.iter_mut().find(|(yk, _)| *yk == y.yaku) {
                            entry.1 += weight;
                        } else {
                            yaku_weights.push((y.yaku, weight));
                        }
                    }
                }
            }
        }
    }

    let mut yaku: Vec<YakuBreakdownItem> = if total_w > 0.0 {
        yaku_weights
            .into_iter()
            .map(|(yaku, w)| YakuBreakdownItem {
                yaku,
                prob: (w / total_w).clamp(0.0, 1.0),
            })
            .collect()
    } else {
        Vec::new()
    };
    yaku.sort_by(|a, b| {
        b.prob
            .partial_cmp(&a.prob)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let waits = if sh == 0 && !waits_vec.is_empty() {
        vec![WaitBreakdownItem {
            waits: waits_vec,
            prob: 1.0,
            avg_remaining: uk.total_count as f64,
            furiten_prob: if is_furiten { 1.0 } else { 0.0 },
        }]
    } else {
        Vec::new()
    };

    let breakdown = DiscardYakuBreakdown {
        win_prob: if total_w > 0.0 { 1.0 } else { 0.0 },
        avg_win_score: if total_w > 0.0 {
            score_sum / total_w
        } else {
            0.0
        },
        avg_han: if total_w > 0.0 {
            han_sum / total_w
        } else {
            0.0
        },
        avg_dora: if total_w > 0.0 {
            dora_sum / total_w
        } else {
            0.0
        },
        avg_akadora: if total_w > 0.0 {
            aka_sum / total_w
        } else {
            0.0
        },
        avg_uradora: 0.0,
        avg_kita_dora: if total_w > 0.0 {
            kita_sum / total_w
        } else {
            0.0
        },
        yaku,
        tenpai_prob: if sh == 0 { 1.0 } else { 0.0 },
        avg_wait_outs: uk.total_count as f64,
        waits,
    };
    to_js(&breakdown)
}

#[derive(Deserialize)]
pub struct Simulate4pChunkRequest {
    pub rules: Rules,
    pub mode: String, // "rounds" | "east_only" | "hanchan"
    pub count: u32,
    pub bot_kind: BotKind,
    pub base_seed: f64,
    #[serde(default)]
    pub record_samples: u32,
}

/// Runs a deterministic chunk of 4-player or 3-player (Sanma) self-play rounds or full matches,
/// returning aggregate metrics (`Sim4pReport`) plus optional recorded `ParsedKyoku` sample logs.
#[wasm_bindgen]
pub fn simulate_4p_chunk_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: Simulate4pChunkRequest = from_js(req_js)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    let seed = sanitize_seed(req.base_seed);
    let cfg = BotConfig::default();

    let report: Sim4pReport = match req.mode.as_str() {
        "east_only" => simulate_4p_matches(
            req.count.clamp(1, 20),
            MatchLength::EastOnly,
            req.rules,
            seed,
            req.bot_kind,
            cfg,
        ),
        "hanchan" => simulate_4p_matches(
            req.count.clamp(1, 10),
            MatchLength::Hanchan,
            req.rules,
            seed,
            req.bot_kind,
            cfg,
        ),
        _ => simulate_4p_rounds(req.count.clamp(1, 100), req.rules, seed, req.bot_kind, cfg),
    }
    .map_err(|e| JsValue::from_str(&e))?;

    let sample_n = req.record_samples.min(6);
    let mut sample_kyokus: Vec<ParsedKyoku> = Vec::with_capacity(sample_n as usize);
    if sample_n > 0 {
        let mut b0 = make_bot(req.bot_kind, cfg);
        let mut b1 = make_bot(req.bot_kind, cfg);
        let mut b2 = make_bot(req.bot_kind, cfg);
        let mut b3 = make_bot(req.bot_kind, cfg);
        let n = req.rules.player_count();
        let start_pts = req.rules.starting_score();
        for i in 0..sample_n {
            let s = seed.wrapping_add((i as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));
            let wall = Wall136::from_seed_for(s, &req.rules);
            let dealer = (i % (n as u32)) as u8;
            let mut round = RoundState::new(
                Wind::East,
                dealer,
                dealer,
                0,
                0,
                [start_pts; 4],
                req.rules,
                wall,
            );
            let mut refs: [&mut dyn BotPolicy; 4] =
                [b0.as_mut(), b1.as_mut(), b2.as_mut(), b3.as_mut()];
            if let Ok((_, kyoku)) = play_round_recording_mjai(&mut round, &mut refs, i as usize) {
                sample_kyokus.push(kyoku);
            }
        }
    }

    #[derive(Serialize)]
    struct Sim4pOut {
        report: Sim4pReport,
        sample_kyokus: Vec<ParsedKyoku>,
    }
    to_js(&Sim4pOut {
        report,
        sample_kyokus,
    })
}

/// Auto-detects and parses MJAI JSONL, Tenhou JSON (`tenhou.net/6`), or Tenhou `.mjlog` XML
/// into a canonical [`ParsedGameLog`].
#[wasm_bindgen]
pub fn parse_game_log_js(raw_text: String) -> Result<JsValue, JsValue> {
    let parsed = parse_game_log(&raw_text).map_err(|e| JsValue::from_str(&e))?;
    to_js(&parsed)
}

/// Deterministically replays a [`ParsedKyoku`] into turn-by-turn [`TurnSnapshot`]s (supports 4P and 3P).
#[wasm_bindgen]
pub fn replay_kyoku_snapshots_js(kyoku_js: JsValue, rules_js: JsValue) -> Result<JsValue, JsValue> {
    let kyoku: ParsedKyoku = from_js(kyoku_js)?;
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let snaps = replay_kyoku_snapshots(&kyoku, rules).map_err(|e| JsValue::from_str(&e))?;
    to_js(&snaps)
}

#[derive(Deserialize)]
pub struct BranchLogRequest {
    pub snapshot: TurnSnapshot,
    #[serde(default)]
    pub override_turn: Option<TurnAction>,
    #[serde(default)]
    pub override_call: Option<(u8, CallAction)>,
    #[serde(default = "default_true")]
    pub reshuffle_unseen: bool,
    pub seed: f64,
}

/// Branches a [`TurnSnapshot`] into a playable [`RoundState`] (optionally reshuffling unseen
/// tiles and applying an alternative turn or call action).
#[wasm_bindgen]
pub fn branch_log_snapshot_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: BranchLogRequest = from_js(req_js)?;
    let round = branch_from_snapshot(
        &req.snapshot,
        req.override_turn,
        req.override_call,
        req.reshuffle_unseen,
        sanitize_seed(req.seed),
    )
    .map_err(|e| JsValue::from_str(&e))?;
    to_js(&round)
}

#[derive(Deserialize)]
pub struct RolloutLogBranchRequest {
    pub snapshot: TurnSnapshot,
    pub actor: u8,
    #[serde(default)]
    pub override_turn: Option<TurnAction>,
    #[serde(default)]
    pub override_call: Option<(u8, CallAction)>,
    pub num_trials: u32,
    #[serde(default = "default_true")]
    pub reshuffle_unseen: bool,
    pub bot_kind: BotKind,
    pub base_seed: f64,
}

/// Runs `num_trials` (clamped `<= 200`) Monte Carlo bot rollouts from a [`TurnSnapshot`] to
/// compare alternative discards or calls empirically.
#[wasm_bindgen]
pub fn rollout_log_branch_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: RolloutLogBranchRequest = from_js(req_js)?;
    let report = rollout_log_branch(
        &req.snapshot,
        req.actor % 4,
        req.override_turn,
        req.override_call,
        req.num_trials.clamp(1, 200),
        req.reshuffle_unseen,
        req.bot_kind,
        BotConfig::default(),
        sanitize_seed(req.base_seed),
    )
    .map_err(|e| JsValue::from_str(&e))?;
    to_js(&report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mahjong_core::parse_mpsz_tiles;

    #[test]
    fn test_prepare_hand_context_rejects_phantom_ankan_akadora_and_overlap() {
        let h14 = parse_mpsz_tiles("123m456p789s11223z").unwrap();
        // No locked ankans -> ankan_akadora bits must be masked out (no phantom red fives!)
        let (hand, _, _) = prepare_hand_context(&h14, 14, &[], 0x07, &[0], &[], &[]).unwrap();
        assert_eq!(hand.akadora, 0);

        // Locked 5p Ankan with AKA_PIN is accepted
        let h11 = parse_mpsz_tiles("123m789s11223z").unwrap();
        let (hand_ok, _, _) =
            prepare_hand_context(&h11, 14, &[13], AKA_PIN, &[0, 1], &[], &[]).unwrap();
        assert_eq!(hand_ok.akadora, AKA_PIN);

        // Closed hand containing a tile of the locked Ankan kind must error
        let h_overlap = parse_mpsz_tiles("123m5p789s1122z").unwrap();
        assert!(prepare_hand_context(&h_overlap, 14, &[13], 0, &[0, 1], &[], &[]).is_err());

        // Validate Ankan and indicator bounds/uniqueness
        assert!(validate_ankans_inner(&[0, 0]).is_err());
        assert!(validate_ankans_inner(&[0, 1, 2, 3, 4]).is_err());
        assert!(validate_indicators_inner(&[0, 1, 2, 3, 4, 5]).is_err());
        assert!(validate_indicators_inner(&[34]).is_err());
    }

    #[test]
    fn test_sanitize_ev_options_clamps_nan_and_bounds() {
        let mut opts = EvOptions::default();
        opts.max_ev_shanten = 99;
        opts.max_cache_states = 99_999_999;
        opts.furiten_k = f64::NAN;
        opts.realistic_k_riichi = f64::INFINITY;
        opts.realistic_k_dama = -5.0;
        opts.realistic_ippatsu_keep = 5.0;
        sanitize_ev_options(&mut opts);
        assert_eq!(opts.max_ev_shanten, 4);
        assert_eq!(opts.max_cache_states, MAX_CACHE_STATES_CAP);
        assert_eq!(opts.furiten_k, DEFAULT_FURITEN_K);
        assert_eq!(opts.realistic_k_riichi, DEFAULT_REALISTIC_K_RIICHI);
        assert_eq!(opts.realistic_k_dama, 1.0);
        assert_eq!(opts.realistic_ippatsu_keep, 1.0);
        assert_eq!(sanitize_seed(-1.0), 0);
        assert_eq!(sanitize_seed(f64::NAN), 0);
        assert_eq!(sanitize_seed(12345.0), 12345);
    }
}
