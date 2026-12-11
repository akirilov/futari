pub mod ev;
pub mod rules;
pub mod scoring;
pub mod shanten;
pub mod sim;
pub mod tile;
pub mod yaku_odds;

pub use ev::{
    analyze_discards, analyze_discards_with_kita, effective_cutoff_hazard,
    effective_realistic_k_riichi, evaluate_riichi_decision, evaluate_riichi_decision_with_kita,
    furiten_penalty_ratio, houou_opponent_cutoff_hazard, houou_sanma_opponent_cutoff_hazard,
    is_tenpai_furiten, wait_ron_weight, AssistGrade, DiscardAnalysis, EvModel, EvOptions,
    FuritenMode, HandAnalysisResult, KitaAnalysis, RiichiDecisionResult, DEFAULT_FURITEN_K,
    DEFAULT_REALISTIC_IPPATSU_KEEP, DEFAULT_REALISTIC_K_DAMA, DEFAULT_REALISTIC_K_RIICHI,
    KO_CUTOFF_SCALE, KO_K_RIICHI_OPP_SCALE, OYA_CUTOFF_SCALE, OYA_K_RIICHI_OPP_SCALE,
    RIICHI_STICK_COST,
};
pub use rules::{PracticeMode, RulePreset, Rules, Wind};
pub use scoring::{
    count_dora, count_dora_for, expected_score_with_uradora, points_from_han_fu, score_hand,
    score_hand_counts, tsumo_total_from_base_for, LimitTier, ScoreResult, WinContext, Yaku,
    YakuEntry,
};
pub use shanten::{
    chiitoitsu_shanten, init_tables, kokushi_shanten, shanten, standard_shanten, ukeire,
    ukeire_from_hand, UkeireResult, UkeireTile,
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
