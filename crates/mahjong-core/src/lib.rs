//! Core pure-Rust Riichi Mahjong engine for Futari.
//!
//! Workspace safety invariants:
//! - `unsafe_code = "forbid"` across the entire crate.
//! - Deterministic PRNG (`SmallRng` seeded explicitly) and no fallible `.unwrap()`/`.expect()`
//!   calls in production paths.
//!
//! Module layout:
//! - `tile`: 34-kind tile coordinates, MPSZ notation, bit-packed hand keys, scenario parser.
//! - `meld`: Canonical open/closed meld structures (`CallFrom`, `CalledMeld`), fu/dora/kuikae helpers.
//! - `rules`: 4P/3P rule presets (`MahjongSoul`, `Tenhou`, `ClassicHmr`), deck modes, winds.
//! - `shanten`: MPHF exact shanten & ukeire lookup tables (standard, Chiitoitsu, Kokushi).
//! - `scoring`: Exact Han/Fu/Yaku/Yakuman scoring and unknown-indicator (uradora/kandora) EV.
//! - `ev`: Analytical DP EV solver, Riichi vs. Dama / Pure Dama DP, Kita/Ankan, open-call EV, and yaku/wait explanations.
//! - `safety`: Deterministic + Tenhou Houou-calibrated Bayesian discard safety & push/fold evaluator.
//! - `game4p`: Deterministic 4-player game & match state machine (136-tile & zero-sum conservation).
//! - `bot`: Pluggable 4-player bots (`FastBot`, `HououAnalyticalBot`) and 4P self-play simulator.
//! - `log`: Canonical MJAI log model, Tenhou JSON / `.mjlog` XML importers, replay & branching.
//! - `yaku_odds`: CRN Monte Carlo target-yaku probability estimator.
//! - `sim`: Wall dealing, continuation walls, COM batch simulation, and detailed analytics.

pub mod bot;
pub mod ev;
pub mod game4p;
pub mod log;
pub mod meld;
pub mod rules;
pub mod safety;
pub mod scoring;
pub mod shanten;
pub mod sim;
pub mod tile;
pub mod yaku_odds;

pub use bot::{
    make_bot, play_round_to_completion, simulate_4p_matches, simulate_4p_rounds,
    step_round_with_bots, BotConfig, BotKind, BotPolicy, FastBot, HououAnalyticalBot, Sim4pReport,
};
pub use ev::{
    analyze_discards, analyze_discards_full, analyze_discards_with_kita, effective_cutoff_hazard,
    effective_k_open, effective_realistic_k_riichi, enumerate_legal_calls, evaluate_call_decision,
    evaluate_open_hand, evaluate_riichi_ankan_decision, evaluate_riichi_decision,
    evaluate_riichi_decision_full, evaluate_riichi_decision_with_kita, explain_discard_yaku,
    explain_discard_yaku_with_pure_dama, furiten_penalty_ratio, houou_opponent_cutoff_hazard,
    houou_sanma_opponent_cutoff_hazard, is_tenpai_furiten, is_tenpai_furiten_with_melds,
    marginal_call_defense_penalty, wait_ron_weight, AnkanAnalysis, AssistGrade, CallDecisionResult,
    CallEvalOptions, CallOptionAnalysis, DiscardAnalysis, DiscardYakuBreakdown, EvModel, EvOptions,
    ExplainActionKind, FuritenMode, HandAnalysisResult, KitaAnalysis, OpenEvalSummary,
    RiichiAnkanDecisionResult, RiichiDecisionResult, WaitBreakdownItem, YakuBreakdownItem,
    DEFAULT_FURITEN_K, DEFAULT_MAX_OPEN_SHANTEN, DEFAULT_MAX_OPEN_STATES,
    DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY, DEFAULT_REALISTIC_IPPATSU_KEEP, DEFAULT_REALISTIC_K_DAMA,
    DEFAULT_REALISTIC_K_RIICHI, HOUOU_OPEN_TENPAI_PROB_T8, HOUOU_OPEN_TO_RIICHI_VALUE_RATIO,
    KO_CUTOFF_SCALE, KO_K_RIICHI_OPP_SCALE, OYA_CUTOFF_SCALE, OYA_K_RIICHI_OPP_SCALE,
    RIICHI_STICK_COST,
};
pub use game4p::{
    build_safety_context, simulate_preceding_rounds, AbortiveDrawKind, CallAction, CustomSeatSpec,
    CustomTableSpec, MatchLength, MatchStartConfig, MatchState, RiverTile, RonWinner, RoundOutcome,
    RoundPhase, RoundState, SeatState, SimulatedTableSituation, TurnAction, Wall136,
    DEAD_WALL_SIZE, STARTING_SCORE_3P, STARTING_SCORE_4P, TARGET_RETURN_SCORE_3P,
    TARGET_RETURN_SCORE_4P, WALL_SIZE_3P, WALL_SIZE_4P,
};
pub use log::{
    branch_from_snapshot, mjai_to_tile, parse_game_log, parse_mjai_jsonl, parse_tenhou_json,
    parse_tenhou_mjlog_xml, play_round_recording_mjai, replay_kyoku_snapshots, rollout_log_branch,
    serialize_mjai_jsonl, tenhou_136_to_tile, tenhou_json_code_to_tile, tile_to_mjai,
    BranchRolloutReport, LogFormat, MjaiEvent, ParsedGameLog, ParsedKyoku, SnapshotKind,
    TurnSnapshot, MAX_LOG_INPUT_BYTES,
};
pub use meld::{pack_melds_dp_key, CallFrom, CalledMeld};
pub use rules::{PracticeMode, RulePreset, Rules, Wind};
pub use safety::{
    evaluate_push_fold, opponent_genbutsu_mask, FlushBias, HououBayesianSafetyModel,
    OpponentPublicState, OpponentThreat, PushCandidateInput, PushDiscardEval, PushFoldResult,
    PushFoldVerdict, RiverDiscard, SafetyCategory, SafetyModel, TableSafetyContext, TileSafety,
    HOUOU_BASELINE_LIVE_SUJI_4P, HOUOU_HONOR_DEAL_IN_BY_VISIBLE, HOUOU_KO_OPEN_AVG_COST,
    HOUOU_KO_RIICHI_AVG_COST, HOUOU_NON_RYANMEN_BASE_BY_RANK, HOUOU_OYA_OPEN_AVG_COST,
    HOUOU_OYA_RIICHI_AVG_COST, HOUOU_RIICHI_RYANMEN_SHARE,
};
pub use scoring::{
    count_dora, count_dora_for, count_dora_for_with_ankans, count_dora_for_with_melds,
    expected_score_with_unknown_indicators, expected_score_with_unknown_indicators_and_melds,
    expected_score_with_uradora, is_valid_riichi_ankan, pack_ankans, points_from_han_fu,
    score_hand, score_hand_counts, score_hand_counts_with_melds, score_hand_with_melds,
    tsumo_total_from_base_for, LimitTier, ScoreResult, WinContext, Yaku, YakuEntry,
};
pub use shanten::{
    chiitoitsu_shanten, init_tables, kokushi_shanten, shanten, shanten_with_melds,
    standard_shanten, standard_shanten_with_melds, ukeire, ukeire_from_hand,
    ukeire_from_hand_with_melds, ukeire_with_melds, UkeireResult, UkeireTile,
};
pub use sim::{
    compute_detailed_analysis, deal_continuation_wall, deal_hand, find_isolated_non_dora_honor,
    find_isolated_non_dora_honor_for, run_batch_simulation, simulate_single_hand, AnalysisFilter,
    ContinuationWall, DealtHand, DetailedAnalysisReport, HandRecord, ScoreBucket, SimulationConfig,
    TileStatRow, YakuFilterLogic, YakuStatRow,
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
