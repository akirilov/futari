pub mod ev;
pub mod rules;
pub mod scoring;
pub mod shanten;
pub mod sim;
pub mod tile;
pub mod yaku_odds;

pub use ev::{
    analyze_discards, analyze_discards_full, analyze_discards_with_kita, effective_cutoff_hazard,
    effective_realistic_k_riichi, evaluate_riichi_ankan_decision, evaluate_riichi_decision,
    evaluate_riichi_decision_full, evaluate_riichi_decision_with_kita, explain_discard_yaku,
    explain_discard_yaku_with_pure_dama,
    furiten_penalty_ratio, houou_opponent_cutoff_hazard, houou_sanma_opponent_cutoff_hazard,
    is_tenpai_furiten, is_tenpai_furiten_with_melds, wait_ron_weight, AnkanAnalysis, AssistGrade,
    DiscardAnalysis, DiscardYakuBreakdown, EvModel, EvOptions, ExplainActionKind, FuritenMode,
    HandAnalysisResult, KitaAnalysis, RiichiAnkanDecisionResult, RiichiDecisionResult,
    WaitBreakdownItem, YakuBreakdownItem, DEFAULT_FURITEN_K, DEFAULT_REALISTIC_IPPATSU_KEEP,
    DEFAULT_REALISTIC_K_DAMA, DEFAULT_REALISTIC_K_RIICHI, KO_CUTOFF_SCALE, KO_K_RIICHI_OPP_SCALE,
    OYA_CUTOFF_SCALE, OYA_K_RIICHI_OPP_SCALE, RIICHI_STICK_COST,
};
pub use rules::{PracticeMode, RulePreset, Rules, Wind};
pub use scoring::{
    count_dora, count_dora_for, count_dora_for_with_ankans, expected_score_with_unknown_indicators,
    expected_score_with_uradora, is_valid_riichi_ankan, pack_ankans, points_from_han_fu,
    score_hand, score_hand_counts, tsumo_total_from_base_for, LimitTier, ScoreResult, WinContext,
    Yaku, YakuEntry,
};
pub use shanten::{
    chiitoitsu_shanten, init_tables, kokushi_shanten, shanten, shanten_with_melds,
    standard_shanten, standard_shanten_with_melds, ukeire, ukeire_from_hand,
    ukeire_from_hand_with_melds, ukeire_with_melds, UkeireResult, UkeireTile,
};
pub use sim::{
    compute_detailed_analysis, deal_hand, find_isolated_non_dora_honor,
    find_isolated_non_dora_honor_for, run_batch_simulation, simulate_single_hand, AnalysisFilter,
    DealtHand, DetailedAnalysisReport, HandRecord, ScoreBucket, SimulationConfig, TileStatRow,
    YakuFilterLogic, YakuStatRow,
};
pub use tile::{
    dora_to_indicator, dora_to_indicator_for, indicator_to_dora, indicator_to_dora_for,
    kind_to_mpsz, parse_mpsz_tiles, parse_scenario_text, parse_single_tile, CustomScenario,
    HandCounts, Tile, AKA_MAN, AKA_PIN, AKA_SOU, NUM_TILES, TIE_BREAK_ORDER,
};
pub use yaku_odds::{
    check_yaku_compatibility, estimate_yaku_odds, YakuDiscardCandidate, YakuOddsRequest,
    YakuOddsResult,
};
