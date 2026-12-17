//! WebAssembly (`wasm-bindgen`) entry points for Futari's pure-Rust `mahjong-core` engine.
//!
//! All JS-facing functions validate untrusted inputs at the boundary:
//! - Clamping `rules.max_turns` (`1..=24`), cache caps (`<= 1_000_000`), simulation batch sizes,
//!   and finite EV calibration multipliers.
//! - Verifying `dora_indicators` (`<= 5`, `0..33`), `ankans` (`<= 4`, unique, `0..33`),
//!   disjointness between closed `hand` tiles and locked `ankans`, and that `ankan_akadora` bits
//!   correspond only to locked 5-tile Ankans (`5m`/`5p`/`5s`).

use mahjong_core::{
    analyze_discards_full, compute_detailed_analysis, count_dora_for_with_ankans,
    deal_continuation_wall, deal_hand, estimate_yaku_odds, evaluate_riichi_ankan_decision,
    evaluate_riichi_decision_full, explain_discard_yaku_with_pure_dama,
    find_isolated_non_dora_honor_for, init_tables, is_valid_riichi_ankan, pack_ankans,
    parse_mpsz_tiles, parse_scenario_text, run_batch_simulation, score_hand, shanten_with_melds,
    simulate_single_hand, ukeire_from_hand_with_melds, AnalysisFilter, EvOptions,
    ExplainActionKind, HandCounts, HandRecord, Rules, SimulationConfig, Tile, WinContext,
    YakuOddsRequest, AKA_MAN, AKA_PIN, AKA_SOU, DEFAULT_FURITEN_K, DEFAULT_REALISTIC_IPPATSU_KEEP,
    DEFAULT_REALISTIC_K_DAMA, DEFAULT_REALISTIC_K_RIICHI, NUM_TILES,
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
