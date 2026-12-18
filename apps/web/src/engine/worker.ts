/**
 * Comlink Web Worker entrypoint wrapping the compiled Rust `mahjong-wasm` module.
 * Instantiated by `adapter.ts` across three isolated worker lanes (interactive, heavy, analysis).
 */

import * as Comlink from 'comlink';
import initWasm, {
  advance_4p_match_round_js,
  analyze_discards_js,
  apply_4p_turn_action_js,
  branch_log_snapshot_js,
  build_custom_table_round_js,
  check_riichi_ankan_js,
  compute_detailed_analysis_js,
  compute_shanten_js,
  compute_ukeire_js,
  deal_continuation_wall_js,
  deal_hand_js,
  estimate_yaku_odds_js,
  evaluate_riichi_ankan_js,
  evaluate_riichi_js,
  explain_4p_coach_yaku_js,
  explain_discard_yaku_js,
  find_isolated_honor_js,
  format_mpsz_js,
  get_4p_coach_analysis_js,
  init_engine,
  parse_game_log_js,
  parse_mpsz_js,
  parse_scenario_js,
  replay_kyoku_snapshots_js,
  resolve_4p_calls_js,
  rollout_log_branch_js,
  score_hand_js,
  simulate_4p_chunk_js,
  simulate_chunk_js,
  simulate_preceding_rounds_js,
  start_4p_match_js,
  step_4p_bot_js,
} from '../wasm/mahjong_wasm.js';
import type {
  AnalysisFilter,
  BotKind,
  BranchRolloutReport,
  CallAction4p,
  Coach4pAnalysis,
  CustomScenario,
  CustomTableSpec4p,
  DealtHand,
  DetailedAnalysisReport,
  DiscardYakuBreakdown,
  EvOptions,
  ExplainActionKind,
  HandAnalysisResult,
  HandRecord,
  Match4pStepOutput,
  MatchLength,
  MatchStartConfig4p,
  MatchState4p,
  ParsedGameLog,
  ParsedKyoku,
  RiichiAnkanDecisionResult,
  RiichiDecisionResult,
  RoundState4p,
  Rules,
  ScoreResult,
  Sim4pReport,
  SimulatedTableSituation,
  Tile,
  TurnAction4p,
  TurnSnapshot,
  Wind,
  YakuOddsResult,
} from './types';

let initPromise: Promise<void> | null = null;

async function ensureReady(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await initWasm();
      init_engine();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

const workerApi = {
  async init(): Promise<void> {
    await ensureReady();
  },

  async dealHand(rules: Rules, seed: number): Promise<DealtHand> {
    await ensureReady();
    return deal_hand_js(rules, seed) as DealtHand;
  },

  async dealContinuationWall(params: {
    rules: Rules;
    placed_tiles: Tile[];
    future_count: number;
    seed: number;
  }): Promise<{
    draws: Tile[];
    rinshan_draws: Tile[];
    uradora_indicator: Tile;
    kandora_indicators: Tile[];
    kan_uradora_indicators: Tile[];
    seed: number;
  }> {
    await ensureReady();
    return deal_continuation_wall_js(params) as {
      draws: Tile[];
      rinshan_draws: Tile[];
      uradora_indicator: Tile;
      kandora_indicators: Tile[];
      kan_uradora_indicators: Tile[];
      seed: number;
    };
  },

  async computeShanten(tiles: Tile[], lockedMelds = 0): Promise<number> {
    await ensureReady();
    return compute_shanten_js(tiles, lockedMelds);
  },

  async computeUkeire(
    tiles: Tile[],
    visibleOutside: number[],
    lockedMelds = 0,
  ): Promise<{
    shanten: number;
    tiles: { kind: number; remaining: number }[];
    total_count: number;
  }> {
    await ensureReady();
    return compute_ukeire_js(tiles, visibleOutside, lockedMelds) as {
      shanten: number;
      tiles: { kind: number; remaining: number }[];
      total_count: number;
    };
  },

  async analyzeDiscards(params: {
    hand14: Tile[];
    dora_indicators: number[];
    visible_outside: number[];
    visible_akadora: number;
    discarded_kinds?: number[];
    turn: number;
    kita_dora?: number;
    ankans?: number[];
    ankan_akadora?: number;
    rules: Rules;
    options: EvOptions;
  }): Promise<HandAnalysisResult> {
    await ensureReady();
    return analyze_discards_js(params) as HandAnalysisResult;
  },

  async evaluateRiichi(params: {
    hand13: Tile[];
    dora_indicators: number[];
    visible_outside: number[];
    visible_akadora: number;
    discarded_kinds?: number[];
    turn: number;
    kita_dora?: number;
    ankans?: number[];
    ankan_akadora?: number;
    rules: Rules;
    options?: EvOptions;
  }): Promise<RiichiDecisionResult> {
    await ensureReady();
    return evaluate_riichi_js(params) as RiichiDecisionResult;
  },

  async checkRiichiAnkan(hand13: Tile[], ankans: number[], drawnKind: number): Promise<boolean> {
    await ensureReady();
    return Boolean(check_riichi_ankan_js(hand13, ankans, drawnKind));
  },

  async evaluateRiichiAnkan(params: {
    hand13: Tile[];
    drawn_tile: Tile;
    dora_indicators: number[];
    visible_outside: number[];
    visible_akadora: number;
    discarded_kinds?: number[];
    turn: number;
    kita_dora?: number;
    ankans?: number[];
    ankan_akadora?: number;
    is_double_riichi?: boolean;
    rules: Rules;
    options?: EvOptions;
  }): Promise<RiichiAnkanDecisionResult> {
    await ensureReady();
    return evaluate_riichi_ankan_js(params) as RiichiAnkanDecisionResult;
  },

  async scoreHand(params: {
    hand14: Tile[];
    win_tile: number;
    dora_indicators: number[];
    uradora_indicators: number[];
    is_riichi: boolean;
    is_double_riichi: boolean;
    is_ippatsu: boolean;
    is_haitei: boolean;
    is_rinshan?: boolean;
    is_tenhou: boolean;
    is_tsumo?: boolean;
    kita_dora?: number;
    ankans?: number[];
    ankan_akadora?: number;
    rules: Rules;
  }): Promise<ScoreResult | null> {
    await ensureReady();
    const res = score_hand_js(params);
    return (res ?? null) as ScoreResult | null;
  },

  async findIsolatedHonor(
    hand14: Tile[],
    doraIndicators: number[],
    sanma = false,
    kitaEnabled = false,
  ): Promise<Tile | null> {
    await ensureReady();
    const res = find_isolated_honor_js(hand14, doraIndicators, sanma, kitaEnabled);
    return (res ?? null) as Tile | null;
  },

  async parseMpsz(input: string): Promise<Tile[]> {
    await ensureReady();
    return parse_mpsz_js(input) as Tile[];
  },

  async formatMpsz(tiles: Tile[]): Promise<string> {
    await ensureReady();
    return format_mpsz_js(tiles);
  },

  async parseScenario(text: string): Promise<CustomScenario> {
    await ensureReady();
    return parse_scenario_js(text) as CustomScenario;
  },

  async simulateChunk(
    rules: Rules,
    evShantenThreshold: number,
    startIndex: number,
    count: number,
    baseSeed: number,
  ): Promise<HandRecord[]> {
    await ensureReady();
    return simulate_chunk_js(
      rules,
      evShantenThreshold,
      startIndex,
      count,
      baseSeed,
    ) as HandRecord[];
  },

  async computeDetailedAnalysis(
    records: HandRecord[],
    filter: AnalysisFilter,
  ): Promise<DetailedAnalysisReport> {
    await ensureReady();
    return compute_detailed_analysis_js(records, filter) as DetailedAnalysisReport;
  },

  async estimateYakuOdds(params: {
    hand14: Tile[];
    target_yaku: string[];
    dora_indicators: number[];
    visible_outside: number[];
    visible_akadora: number;
    discarded_kinds?: number[];
    turn: number;
    kita_dora?: number;
    rules: Rules;
    options?: EvOptions;
    simulations?: number;
    strict_target_only?: boolean;
    seed?: number;
  }): Promise<YakuOddsResult> {
    await ensureReady();
    return estimate_yaku_odds_js(params) as YakuOddsResult;
  },

  async explainDiscardYaku(params: {
    hand14: Tile[];
    action: ExplainActionKind;
    tile: Tile;
    dora_indicators: number[];
    visible_outside: number[];
    visible_akadora: number;
    discarded_kinds?: number[];
    turn: number;
    kita_dora?: number;
    ankans?: number[];
    ankan_akadora?: number;
    force_dama?: boolean | null;
    pure_dama?: boolean;
    rules: Rules;
    options: EvOptions;
  }): Promise<DiscardYakuBreakdown> {
    await ensureReady();
    return explain_discard_yaku_js(params) as DiscardYakuBreakdown;
  },

  async start4pMatch(params: {
    length: MatchLength;
    rules: Rules;
    seed: number;
    human_seat?: number;
    start_config?: MatchStartConfig4p;
  }): Promise<Match4pStepOutput> {
    await ensureReady();
    return start_4p_match_js(params) as Match4pStepOutput;
  },

  async simulatePrecedingRounds(params: {
    round_wind: Wind;
    kyoku: number;
    rules: Rules;
    seed: number;
  }): Promise<SimulatedTableSituation> {
    await ensureReady();
    return simulate_preceding_rounds_js(params) as SimulatedTableSituation;
  },

  async buildCustomTableRound(params: {
    spec: CustomTableSpec4p;
    seed: number;
  }): Promise<RoundState4p> {
    await ensureReady();
    return build_custom_table_round_js(params) as RoundState4p;
  },

  async apply4pTurnAction(params: {
    match_state: MatchState4p;
    seat: number;
    action: TurnAction4p;
    human_seat?: number;
  }): Promise<Match4pStepOutput> {
    await ensureReady();
    return apply_4p_turn_action_js(params) as Match4pStepOutput;
  },

  async resolve4pCalls(params: {
    match_state: MatchState4p;
    human_seat: number;
    human_action: CallAction4p;
    bot_kind: BotKind;
  }): Promise<Match4pStepOutput> {
    await ensureReady();
    return resolve_4p_calls_js(params) as Match4pStepOutput;
  },

  async step4pBot(params: {
    match_state: MatchState4p;
    human_seat: number;
    bot_kind: BotKind;
  }): Promise<Match4pStepOutput> {
    await ensureReady();
    return step_4p_bot_js(params) as Match4pStepOutput;
  },

  async advance4pMatchRound(params: { match_state: MatchState4p; human_seat?: number }): Promise<{
    continued: boolean;
    match_state: MatchState4p;
    legal_turn_actions: TurnAction4p[];
    legal_call_actions: CallAction4p[];
  }> {
    await ensureReady();
    return advance_4p_match_round_js(params) as {
      continued: boolean;
      match_state: MatchState4p;
      legal_turn_actions: TurnAction4p[];
      legal_call_actions: CallAction4p[];
    };
  },

  async get4pCoachAnalysis(params: {
    round: RoundState4p;
    seat: number;
    options?: EvOptions;
    max_cache_states?: number;
  }): Promise<Coach4pAnalysis> {
    await ensureReady();
    return get_4p_coach_analysis_js(params) as Coach4pAnalysis;
  },

  async explain4pCoachYaku(params: {
    round: RoundState4p;
    seat: number;
    action: ExplainActionKind;
    tile: Tile;
    force_dama?: boolean | null;
    pure_dama?: boolean;
    options?: EvOptions;
    max_cache_states?: number;
  }): Promise<DiscardYakuBreakdown> {
    await ensureReady();
    return explain_4p_coach_yaku_js(params) as DiscardYakuBreakdown;
  },

  async simulate4pChunk(params: {
    rules: Rules;
    mode: 'rounds' | 'east_only' | 'hanchan';
    count: number;
    bot_kind: BotKind;
    base_seed: number;
    record_samples?: number;
  }): Promise<{ report: Sim4pReport; sample_kyokus: ParsedKyoku[] }> {
    await ensureReady();
    return simulate_4p_chunk_js(params) as { report: Sim4pReport; sample_kyokus: ParsedKyoku[] };
  },

  async parseGameLog(rawText: string): Promise<ParsedGameLog> {
    await ensureReady();
    return parse_game_log_js(rawText) as ParsedGameLog;
  },

  async replayKyokuSnapshots(kyoku: ParsedKyoku, rules: Rules): Promise<TurnSnapshot[]> {
    await ensureReady();
    return replay_kyoku_snapshots_js(kyoku, rules) as TurnSnapshot[];
  },

  async branchLogSnapshot(params: {
    snapshot: TurnSnapshot;
    override_turn?: TurnAction4p | null;
    override_call?: [number, CallAction4p] | null;
    reshuffle_unseen?: boolean;
    seed: number;
  }): Promise<RoundState4p> {
    await ensureReady();
    return branch_log_snapshot_js(params) as RoundState4p;
  },

  async rolloutLogBranch(params: {
    snapshot: TurnSnapshot;
    actor: number;
    override_turn?: TurnAction4p | null;
    override_call?: [number, CallAction4p] | null;
    num_trials: number;
    reshuffle_unseen?: boolean;
    bot_kind: BotKind;
    base_seed: number;
  }): Promise<BranchRolloutReport> {
    await ensureReady();
    return rollout_log_branch_js(params) as BranchRolloutReport;
  },
};

export type FutariWorkerApi = typeof workerApi;

Comlink.expose(workerApi);
