use mahjong_core::{
    analyze_discards_full, compute_detailed_analysis, count_dora_for_with_ankans, deal_hand,
    estimate_yaku_odds, evaluate_riichi_ankan_decision, evaluate_riichi_decision_full,
    explain_discard_yaku_with_pure_dama, find_isolated_non_dora_honor_for, init_tables, is_valid_riichi_ankan,
    pack_ankans, parse_mpsz_tiles, parse_scenario_text, run_batch_simulation, score_hand,
    shanten_with_melds, simulate_single_hand, ukeire_from_hand_with_melds, AnalysisFilter,
    EvOptions, ExplainActionKind, HandCounts, HandRecord, Rules, SimulationConfig, Tile,
    WinContext, YakuOddsRequest, DEFAULT_FURITEN_K, DEFAULT_REALISTIC_IPPATSU_KEEP,
    DEFAULT_REALISTIC_K_DAMA, DEFAULT_REALISTIC_K_RIICHI, NUM_TILES,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const MAX_CACHE_STATES_CAP: usize = 1_000_000;
const MAX_SIM_CHUNK_COUNT: u32 = 1_000;
const MAX_BATCH_SIM_HANDS: usize = 50_000;

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn from_js<T: for<'de> Deserialize<'de>>(value: JsValue) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

fn validate_indicators(inds: &[u8]) -> Result<(), JsValue> {
    if inds.len() > 5 {
        return Err(JsValue::from_str("Too many dora indicators (max 5)"));
    }
    for &ind in inds {
        if (ind as usize) >= NUM_TILES {
            return Err(JsValue::from_str(
                "Dora indicator tile kind out of range 0..33",
            ));
        }
    }
    Ok(())
}

fn validate_ankans(ankans: &[u8]) -> Result<(), JsValue> {
    if ankans.len() > 4 {
        return Err(JsValue::from_str("Too many ankans (max 4)"));
    }
    for (i, &ak) in ankans.iter().enumerate() {
        if (ak as usize) >= NUM_TILES {
            return Err(JsValue::from_str("Ankan tile kind out of range 0..33"));
        }
        if ankans[..i].contains(&ak) {
            return Err(JsValue::from_str("Duplicate ankan tile kind"));
        }
    }
    Ok(())
}

/// Initializes the 405,350-entry shanten MPHF lookup table in memory (~30-50ms).
#[wasm_bindgen]
pub fn init_engine() {
    init_tables();
}

#[wasm_bindgen]
pub fn deal_hand_js(rules_js: JsValue, seed: f64) -> Result<JsValue, JsValue> {
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let dealt = deal_hand(&rules, seed as u64);
    to_js(&dealt)
}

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

#[wasm_bindgen]
pub fn analyze_discards_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: AnalyzeRequest = from_js(req_js)?;
    validate_ankans(&req.ankans)?;
    let expected_len = 14usize.saturating_sub(3 * req.ankans.len());
    if req.hand14.len() != expected_len {
        return Err(JsValue::from_str(
            "analyze_discards tile count does not match locked ankans",
        ));
    }
    validate_indicators(&req.dora_indicators)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let mut hand = HandCounts::from_tiles(&req.hand14).map_err(|e| JsValue::from_str(&e))?;
    hand.akadora |= req.ankan_akadora & 0x07;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let discarded_mask = kinds_to_discarded_mask(&req.discarded_kinds);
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

#[wasm_bindgen]
pub fn evaluate_riichi_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: RiichiDecisionRequest = from_js(req_js)?;
    validate_ankans(&req.ankans)?;
    let expected_len = 13usize.saturating_sub(3 * req.ankans.len());
    if req.hand13.len() != expected_len {
        return Err(JsValue::from_str(
            "evaluate_riichi tile count does not match locked ankans",
        ));
    }
    validate_indicators(&req.dora_indicators)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let mut hand = HandCounts::from_tiles(&req.hand13).map_err(|e| JsValue::from_str(&e))?;
    hand.akadora |= req.ankan_akadora & 0x07;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let discarded_mask = kinds_to_discarded_mask(&req.discarded_kinds);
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
    pub rules: Rules,
    #[serde(default)]
    pub options: EvOptions,
}

#[wasm_bindgen]
pub fn check_riichi_ankan_js(
    hand13_js: JsValue,
    ankans_js: JsValue,
    drawn_kind: u8,
) -> Result<bool, JsValue> {
    let tiles: Vec<Tile> = from_js(hand13_js)?;
    let ankans: Vec<u8> = from_js(ankans_js)?;
    validate_ankans(&ankans)?;
    let expected_len = 13usize.saturating_sub(3 * ankans.len());
    if tiles.len() != expected_len {
        return Ok(false);
    }
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    Ok(is_valid_riichi_ankan(&hand.counts, &ankans, drawn_kind))
}

#[wasm_bindgen]
pub fn evaluate_riichi_ankan_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: RiichiAnkanRequest = from_js(req_js)?;
    validate_ankans(&req.ankans)?;
    let expected_len = 13usize.saturating_sub(3 * req.ankans.len());
    if req.hand13.len() != expected_len {
        return Err(JsValue::from_str(
            "evaluate_riichi_ankan tile count does not match locked ankans",
        ));
    }
    validate_indicators(&req.dora_indicators)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let mut hand = HandCounts::from_tiles(&req.hand13).map_err(|e| JsValue::from_str(&e))?;
    hand.akadora |= req.ankan_akadora & 0x07;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let discarded_mask = kinds_to_discarded_mask(&req.discarded_kinds);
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

#[wasm_bindgen]
pub fn score_hand_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let req: ScoreRequest = from_js(req_js)?;
    validate_ankans(&req.ankans)?;
    let expected_len = 14usize.saturating_sub(3 * req.ankans.len());
    if req.hand14.len() != expected_len {
        return Err(JsValue::from_str(
            "score_hand tile count does not match locked ankans",
        ));
    }
    if (req.win_tile as usize) >= NUM_TILES {
        return Err(JsValue::from_str("win_tile out of range 0..33"));
    }
    validate_indicators(&req.dora_indicators)?;
    validate_indicators(&req.uradora_indicators)?;

    let mut hand = HandCounts::from_tiles(&req.hand14).map_err(|e| JsValue::from_str(&e))?;
    hand.akadora |= req.ankan_akadora & 0x07;
    let kita = if req.rules.kita_enabled() {
        req.kita_dora.min(4)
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
    let ctx = WinContext {
        win_tile: req.win_tile,
        is_tsumo: true,
        is_riichi: req.is_riichi,
        is_double_riichi: req.is_double_riichi,
        is_ippatsu: req.is_ippatsu,
        is_haitei: req.is_haitei,
        is_rinshan: req.is_rinshan,
        is_tenhou: req.is_tenhou,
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
    validate_indicators(&dora_inds)?;
    let hand = HandCounts::from_tiles(&tiles).map_err(|e| JsValue::from_str(&e))?;
    let res = find_isolated_non_dora_honor_for(
        &hand,
        &dora_inds,
        sanma.unwrap_or(false),
        kita_enabled.unwrap_or(false),
    );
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
    if tiles.len() > 34 {
        return Err(JsValue::from_str("Too many tiles to format"));
    }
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
    let mut rules: Rules = from_js(rules_js)?;
    rules.max_turns = rules.max_turns.clamp(1, 24);
    let safe_count = count.min(MAX_SIM_CHUNK_COUNT);
    let safe_thresh = ev_shanten_threshold.clamp(0, 3);

    let mut records = Vec::with_capacity(safe_count as usize);
    let seed0 = base_seed as u64;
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

#[wasm_bindgen]
pub fn estimate_yaku_odds_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: YakuOddsRequest = from_js(req_js)?;
    validate_indicators(&req.dora_indicators)?;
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

#[wasm_bindgen]
pub fn explain_discard_yaku_js(req_js: JsValue) -> Result<JsValue, JsValue> {
    let mut req: ExplainDiscardYakuRequest = from_js(req_js)?;
    validate_ankans(&req.ankans)?;
    let expected_len = 14usize.saturating_sub(3 * req.ankans.len());
    if req.hand14.len() != expected_len {
        return Err(JsValue::from_str(
            "explain_discard_yaku tile count does not match locked ankans",
        ));
    }
    validate_indicators(&req.dora_indicators)?;
    req.rules.max_turns = req.rules.max_turns.clamp(1, 24);
    sanitize_ev_options(&mut req.options);

    let mut hand = HandCounts::from_tiles(&req.hand14).map_err(|e| JsValue::from_str(&e))?;
    hand.akadora |= req.ankan_akadora & 0x07;
    let mut vis = [0u8; NUM_TILES];
    for (i, &v) in req.visible_outside.iter().take(NUM_TILES).enumerate() {
        vis[i] = v.min(4);
    }
    let discarded_mask = kinds_to_discarded_mask(&req.discarded_kinds);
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
