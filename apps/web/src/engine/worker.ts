/**
 * Comlink Web Worker entrypoint wrapping the compiled Rust `mahjong-wasm` module.
 * Instantiated by `adapter.ts` across three isolated worker lanes (interactive, heavy, analysis).
 */

import * as Comlink from 'comlink';
import initWasm, {
  analyze_discards_js,
  check_riichi_ankan_js,
  compute_detailed_analysis_js,
  compute_shanten_js,
  compute_ukeire_js,
  deal_continuation_wall_js,
  deal_hand_js,
  estimate_yaku_odds_js,
  evaluate_riichi_ankan_js,
  evaluate_riichi_js,
  explain_discard_yaku_js,
  find_isolated_honor_js,
  format_mpsz_js,
  init_engine,
  parse_mpsz_js,
  parse_scenario_js,
  score_hand_js,
  simulate_chunk_js,
} from '../wasm/mahjong_wasm.js';
import type {
  AnalysisFilter,
  CustomScenario,
  DealtHand,
  DetailedAnalysisReport,
  DiscardYakuBreakdown,
  EvOptions,
  ExplainActionKind,
  HandAnalysisResult,
  HandRecord,
  RiichiAnkanDecisionResult,
  RiichiDecisionResult,
  Rules,
  ScoreResult,
  Tile,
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
};

export type FutariWorkerApi = typeof workerApi;

Comlink.expose(workerApi);
