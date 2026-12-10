use mahjong_core::{
    analyze_discards, compute_detailed_analysis, count_dora, deal_hand, evaluate_riichi_decision,
    find_isolated_non_dora_honor, init_tables, parse_mpsz_tiles, parse_scenario_text,
    run_batch_simulation, score_hand, shanten, simulate_single_hand, ukeire_from_hand,
    AnalysisFilter, EvOptions, HandCounts, HandRecord, Rules, SimulationConfig, Tile, WinContext,
    NUM_TILES,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn from_js<T: for<'de> Deserialize<'de>>(value: JsValue) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Initializes the 405,350-entry shanten MPHF lookup table in memory (~30-50ms).
#[wasm_bindgen]
pub fn init_engine() {
    init_tables();
}

#[wasm_bindgen]
pub fn deal_hand_js(rules_js: JsValue, seed: f64) -> Result<JsValue, JsValue> {
    let rules: Rules = from_js(rules_js)?;
    let dealt = deal_hand(&rules, seed as u64);
    to_js(&dealt)
}

#[wasm_bindgen]
pub fn compute_shanten_js(tiles_js: JsValue) -> Result<i8, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    Ok(shanten(&hand.counts))
}

#[wasm_bindgen]
pub fn compute_ukeire_js(tiles_js: JsValue, visible_js: JsValue) -> Result<JsValue, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    let visible: Vec<u8> = from_js(visible_js)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    let mut vis_arr = [0u8; NUM_TILES];
    for (i, &v) in visible.iter().take(NUM_TILES).enumerate() {
        vis_arr[i] = v;
    }
    let res = ukeire_from_hand(&hand, &vis_arr);
    to_js(&res)
}

#[derive(Deserialize)]
pub struct AnalyzeRequest {
    pub hand14: Vec<Tile>,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    pub turn: u8,
    pub rules: Rules,
    pub options: EvOptions,
}

#[wasm_bindgen]
pub fn analyze_discards_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: AnalyzeRequest = from_js(req_js)?;
    let hand = HandCounts::from_tiles(&req.hand14).map_err(|e| JsValue::from_str(&e))?;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v;
    }
    let res = analyze_discards(
        &hand,
        &req.dora_indicators,
        &vis,
        req.visible_akadora,
        req.turn,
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
    pub turn: u8,
    pub rules: Rules,
}

#[wasm_bindgen]
pub fn evaluate_riichi_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: RiichiDecisionRequest = from_js(req_js)?;
    let hand = HandCounts::from_tiles(&req.hand13).map_err(|e| JsValue::from_str(&e))?;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v;
    }
    let res = evaluate_riichi_decision(
        &hand,
        &req.dora_indicators,
        &vis,
        req.visible_akadora,
        req.turn,
        &req.rules,
    );
    to_js(&res)
}

#[derive(Deserialize)]
pub struct ScoreRequest {
    pub hand14: Vec<Tile>,
    pub win_tile: u8,
    pub dora_indicators: Vec<u8>,
    pub uradora_indicators: Vec<u8>,
    pub is_riichi: bool,
    pub is_double_riichi: bool,
    pub is_ippatsu: bool,
    pub is_haitei: bool,
    pub is_tenhou: bool,
    pub rules: Rules,
}

#[wasm_bindgen]
pub fn score_hand_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: ScoreRequest = from_js(req_js)?;
    let hand = HandCounts::from_tiles(&req.hand14).map_err(|e| JsValue::from_str(&e))?;
    let dora = count_dora(&hand.counts, &req.dora_indicators);
    let uradora = if req.is_riichi && req.rules.uradora {
        count_dora(&hand.counts, &req.uradora_indicators)
    } else {
        0
    };
    let ctx = WinContext {
        win_tile: req.win_tile,
        is_riichi: req.is_riichi,
        is_double_riichi: req.is_double_riichi,
        is_ippatsu: req.is_ippatsu,
        is_haitei: req.is_haitei,
        is_tenhou: req.is_tenhou,
        dora,
        akadora: hand.akadora_count(),
        uradora,
    };
    let res = score_hand(&hand.counts, &ctx, &req.rules);
    to_js(&res)
}

#[wasm_bindgen]
pub fn find_isolated_honor_js(hand14_js: JsValue, dora_indicators_js: JsValue) -> Result<JsValue, JsValue> {
    let tiles: Vec<Tile> = from_js(hand14_js)?;
    let dora_inds: Vec<u8> = from_js(dora_indicators_js)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    let res = find_isolated_non_dora_honor(&hand, &dora_inds);
    to_js(&res)
}

#[wasm_bindgen]
pub fn parse_mpsz_js(input: &str) -> Result<JsValue, JsValue> {
    let tiles = parse_mpsz_tiles(input).map_err(|e| JsValue::from_str(&e))?;
    to_js(&tiles)
}

#[wasm_bindgen]
pub fn format_mpsz_js(tiles_js: JsValue) -> Result<String, JsValue> {
    let tiles: Vec<Tile> = from_js(tiles_js)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    Ok(hand.to_mpsz())
}

#[wasm_bindgen]
pub fn parse_scenario_js(text: &str) -> Result<JsValue, JsValue> {
    let sc = parse_scenario_text(text).map_err(|e| JsValue::from_str(&e))?;
    to_js(&sc)
}

#[wasm_bindgen]
pub fn simulate_chunk_js(
    rules_js: JsValue,
    ev_shanten_threshold: i8,
    start_index: u32,
    count: u32,
    base_seed: f64,
) -> Result<JsValue, JsValue> {
    let rules: Rules = from_js(rules_js)?;
    let mut records = Vec::with_capacity(count as usize);
    let seed0 = base_seed as u64;
    for i in 0..count {
        let idx = (start_index + i) as u64;
        let hand_seed = seed0.wrapping_add(idx.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        records.push(simulate_single_hand(&rules, ev_shanten_threshold, hand_seed, idx + 1));
    }
    to_js(&records)
}

#[wasm_bindgen]
pub fn run_batch_simulation_js(rules_js: JsValue, config_js: JsValue) -> Result<JsValue, JsValue> {
    let rules: Rules = from_js(rules_js)?;
    let config: SimulationConfig = from_js(config_js)?;
    let (records, report) = run_batch_simulation(&rules, &config);
    #[derive(Serialize)]
    struct BatchOut {
        records: Vec<HandRecord>,
        report: mahjong_core::DetailedAnalysisReport,
    }
    to_js(&BatchOut { records, report })
}

#[wasm_bindgen]
pub fn compute_detailed_analysis_js(records_js: JsValue, filter_js: JsValue) -> Result<JsValue, JsValue> {
    let records: Vec<HandRecord> = from_js(records_js)?;
    let filter: AnalysisFilter = from_js(filter_js)?;
    let report = compute_detailed_analysis(&records, &filter);
    to_js(&report)
}
