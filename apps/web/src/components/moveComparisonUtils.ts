/**
 * Pure data helpers for comparing a player's non-optimal move against the solver's optimal move
 * in `HandReviewView` (`MoveComparisonPopover`).
 *
 * Sign convention: all deltas are strictly `yours - optimal` (negative = your move was lower,
 * positive = your move was higher), so players can see tradeoffs at a glance (e.g., chasing
 * higher Avg Win at the cost of Win % and EV).
 */

import {
  tileKey,
  type AnkanAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type KitaAnalysis,
  type RiichiAnkanDecisionResult,
  type Tile,
  type TurnActionKind,
  type TurnLogEntry,
} from '../engine/types';
import type { EnrichedDiscardCandidate } from '../engine/riichiAnalysis';

const TILE_NORTH = 30;

export interface ExplainTarget {
  cacheKey: string;
  action: ExplainActionKind;
  tile: Tile;
  forceDama: boolean | null;
}

export interface MoveComparisonSide {
  action: TurnActionKind;
  tile: Tile;
  evComputed: boolean;
  ev: number;
  winProb: number | null;
  tenpaiProb: number | null;
  avgWin: number | null;
  ukeireCount: number | null;
  ukeireTiles: number[] | null;
  shantenAfter: number | null;
  isFuriten: boolean;
  explain: ExplainTarget | null;
}

export interface MoveComparisonDeltas {
  /** `yours.ev - optimal.ev` */
  evDiff: number | null;
  /** `yours.winProb - optimal.winProb` (0..1 scale) */
  winProbDiff: number | null;
  /** `yours.tenpaiProb - optimal.tenpaiProb` (0..1 scale) */
  tenpaiProbDiff: number | null;
  /** `yours.avgWin - optimal.avgWin` (points) */
  avgWinDiff: number | null;
  /** `yours.ukeireCount - optimal.ukeireCount` (tile count) */
  ukeireDiff: number | null;
  /** True when both sides are discards with different resulting shanten numbers. */
  shantenMismatch: boolean;
}

export interface ReviewMoveComparison {
  optimal: MoveComparisonSide;
  yours: MoveComparisonSide;
  deltas: MoveComparisonDeltas;
  /** True when at least one side can load a Yaku/Wait breakdown via `explainDiscardYaku`. */
  hasBreakdownCharts: boolean;
  /** True when both sides have discard ukeire tile lists to diff. */
  hasUkeireDiff: boolean;
}

export interface MergedYakuRow {
  yaku: string;
  optProb: number;
  yourProb: number;
}

export interface MergedWaitRow {
  key: string;
  waits: number[];
  optProb: number;
  yourProb: number;
  avgRemaining: number;
  optFuritenProb: number;
  yourFuritenProb: number;
}

export interface MergedWaitsComparison {
  rows: MergedWaitRow[];
  otherOpt: number;
  otherYours: number;
}

export type UkeireTileOwner = 'both' | 'optimal' | 'yours';

export interface UkeireDiffTile {
  kind: number;
  owner: UkeireTileOwner;
  remaining: number | undefined;
}

export interface UkeireDiffSummary {
  tiles: UkeireDiffTile[];
  sharedKinds: number;
  optimalOnlyKinds: number;
  yoursOnlyKinds: number;
  sharedCount: number;
  optimalOnlyCount: number;
  yoursOnlyCount: number;
  optimalTotal: number;
  yoursTotal: number;
}

export interface BuildReviewMoveComparisonInput {
  entry: TurnLogEntry;
  chosenIsOptimal: boolean;
  reviewExplainContextKey: string;
  bestAction: TurnActionKind;
  bestTile: Tile | null;
  bestIsKita: boolean;
  bestAnkan: AnkanAnalysis | null;
  bestCandidate: EnrichedDiscardCandidate | null;
  chosenAction: TurnActionKind;
  chosenCandidate: EnrichedDiscardCandidate | null;
  kitaCandidate: KitaAnalysis | null;
  ankanCandidates: AnkanAnalysis[];
  riichiAnkanDecision?: RiichiAnkanDecisionResult | null;
}

function buildDiscardSide(
  item: EnrichedDiscardCandidate,
  action: TurnActionKind,
  contextKey: string,
): MoveComparisonSide {
  const { cand, riichiDecision: rd } = item;
  const tile = cand.discard;
  const keyPrefix = `${contextKey}:discard:${tileKey(tile)}`;

  if (rd?.is_tenpai && (action === 'riichi' || action === 'dama')) {
    const isRiichi = action === 'riichi';
    return {
      action,
      tile,
      evComputed: true,
      ev: isRiichi ? rd.riichi_ev : rd.dama_ev,
      winProb: isRiichi ? rd.riichi_win_prob : rd.dama_win_prob,
      tenpaiProb: 1,
      avgWin: isRiichi ? rd.riichi_avg_win_score : rd.dama_avg_win_score,
      ukeireCount: cand.ukeire_count,
      ukeireTiles: cand.ukeire_tiles,
      shantenAfter: cand.shanten,
      isFuriten: Boolean(rd.is_furiten ?? cand.is_furiten),
      explain: {
        cacheKey: `${keyPrefix}:${isRiichi ? 'r' : 'd'}`,
        action: 'discard',
        tile,
        forceDama: !isRiichi,
      },
    };
  }

  const evComputed = Boolean(cand.ev_computed);
  const autoForceDama = rd ? !rd.recommend_riichi : null;
  const autoSuffix = rd ? (rd.recommend_riichi ? 'r' : 'd') : 'auto';

  return {
    action,
    tile,
    evComputed,
    ev: evComputed ? item.effectiveEv : 0,
    winProb: evComputed ? item.effectiveWinProb : null,
    tenpaiProb: evComputed ? cand.tenpai_prob : null,
    avgWin: evComputed ? item.effectiveAvgWinScore : null,
    ukeireCount: cand.ukeire_count,
    ukeireTiles: cand.ukeire_tiles,
    shantenAfter: cand.shanten,
    isFuriten: Boolean(cand.is_furiten),
    explain: evComputed
      ? {
          cacheKey: `${keyPrefix}:${autoSuffix}`,
          action: 'discard',
          tile,
          forceDama: autoForceDama,
        }
      : null,
  };
}

function buildKitaSide(kita: KitaAnalysis, contextKey: string): MoveComparisonSide {
  const tile: Tile = { kind: TILE_NORTH, is_red: false };
  return {
    action: 'kita',
    tile,
    evComputed: kita.ev_computed,
    ev: kita.expected_score,
    winProb: kita.ev_computed ? kita.win_prob : null,
    tenpaiProb: kita.ev_computed ? kita.tenpai_prob : null,
    avgWin: kita.ev_computed ? kita.avg_win_score : null,
    ukeireCount: null,
    ukeireTiles: null,
    shantenAfter: kita.shanten ?? null,
    isFuriten: false,
    explain: kita.ev_computed
      ? {
          cacheKey: `${contextKey}:kita:30`,
          action: 'kita',
          tile,
          forceDama: null,
        }
      : null,
  };
}

function buildAnkanSide(ankan: AnkanAnalysis, contextKey: string): MoveComparisonSide {
  return {
    action: 'ankan',
    tile: ankan.tile,
    evComputed: ankan.ev_computed,
    ev: ankan.expected_score,
    winProb: ankan.ev_computed ? ankan.win_prob : null,
    tenpaiProb: ankan.ev_computed ? ankan.tenpai_prob : null,
    avgWin: ankan.ev_computed ? ankan.avg_win_score : null,
    ukeireCount: null,
    ukeireTiles: null,
    shantenAfter: ankan.shanten,
    isFuriten: false,
    explain: ankan.ev_computed
      ? {
          cacheKey: `${contextKey}:ankan:${ankan.tile.kind}`,
          action: 'ankan',
          tile: ankan.tile,
          forceDama: null,
        }
      : null,
  };
}

function computeDeltas(
  optimal: MoveComparisonSide,
  yours: MoveComparisonSide,
): MoveComparisonDeltas {
  const evDiff = optimal.evComputed && yours.evComputed ? yours.ev - optimal.ev : null;
  const winProbDiff =
    optimal.winProb !== null && yours.winProb !== null ? yours.winProb - optimal.winProb : null;
  const tenpaiProbDiff =
    optimal.tenpaiProb !== null && yours.tenpaiProb !== null
      ? yours.tenpaiProb - optimal.tenpaiProb
      : null;
  const avgWinDiff =
    optimal.avgWin !== null && yours.avgWin !== null && optimal.avgWin > 0 && yours.avgWin > 0
      ? yours.avgWin - optimal.avgWin
      : null;
  const ukeireDiff =
    optimal.ukeireCount !== null && yours.ukeireCount !== null
      ? yours.ukeireCount - optimal.ukeireCount
      : null;
  const shantenMismatch =
    optimal.ukeireTiles !== null &&
    yours.ukeireTiles !== null &&
    optimal.shantenAfter !== null &&
    yours.shantenAfter !== null &&
    optimal.shantenAfter !== yours.shantenAfter;

  return {
    evDiff,
    winProbDiff,
    tenpaiProbDiff,
    avgWinDiff,
    ukeireDiff,
    shantenMismatch,
  };
}

/**
 * Builds the Optimal vs. Your Move comparison model for a non-optimal turn in `HandReviewView`.
 * Returns `null` when the move was optimal or live turn analysis has not finished yet.
 */
export function buildReviewMoveComparison(
  input: BuildReviewMoveComparisonInput,
): ReviewMoveComparison | null {
  const {
    entry,
    chosenIsOptimal,
    reviewExplainContextKey,
    bestAction,
    bestTile,
    bestIsKita,
    bestAnkan,
    bestCandidate,
    chosenAction,
    chosenCandidate,
    kitaCandidate,
    ankanCandidates,
    riichiAnkanDecision,
  } = input;

  if (chosenIsOptimal) return null;

  // Post-Riichi Ankan (Okuri-kan) vs. Tsumogiri comparison
  if (entry.was_riichi_locked && riichiAnkanDecision?.can_ankan) {
    const ankanSide: MoveComparisonSide = {
      action: 'ankan',
      tile: entry.drawn,
      evComputed: true,
      ev: riichiAnkanDecision.ankan_ev,
      winProb: riichiAnkanDecision.ankan_win_prob,
      tenpaiProb: 1,
      avgWin:
        riichiAnkanDecision.ankan_win_prob > 0
          ? riichiAnkanDecision.ankan_ev / riichiAnkanDecision.ankan_win_prob
          : null,
      ukeireCount: null,
      ukeireTiles: null,
      shantenAfter: 0,
      isFuriten: false,
      explain: null,
    };
    const tsumogiriSide: MoveComparisonSide = {
      action: 'discard',
      tile: entry.drawn,
      evComputed: true,
      ev: riichiAnkanDecision.tsumogiri_ev,
      winProb: riichiAnkanDecision.tsumogiri_win_prob,
      tenpaiProb: 1,
      avgWin:
        riichiAnkanDecision.tsumogiri_win_prob > 0
          ? riichiAnkanDecision.tsumogiri_ev / riichiAnkanDecision.tsumogiri_win_prob
          : null,
      ukeireCount: null,
      ukeireTiles: null,
      shantenAfter: 0,
      isFuriten: false,
      explain: null,
    };
    const optimal = riichiAnkanDecision.recommend_ankan ? ankanSide : tsumogiriSide;
    const yours = entry.called_ankan ? ankanSide : tsumogiriSide;
    return {
      optimal,
      yours,
      deltas: computeDeltas(optimal, yours),
      hasBreakdownCharts: false,
      hasUkeireDiff: false,
    };
  }

  let optimal: MoveComparisonSide | null = null;
  if (bestIsKita && kitaCandidate) {
    optimal = buildKitaSide(kitaCandidate, reviewExplainContextKey);
  } else if (bestAnkan) {
    optimal = buildAnkanSide(bestAnkan, reviewExplainContextKey);
  } else if (bestCandidate) {
    optimal = buildDiscardSide(bestCandidate, bestAction, reviewExplainContextKey);
  }

  let yours: MoveComparisonSide | null = null;
  if (entry.called_kita && kitaCandidate) {
    yours = buildKitaSide(kitaCandidate, reviewExplainContextKey);
  } else if (entry.called_ankan) {
    const chosenAnkan = ankanCandidates.find((a) => a.tile.kind === entry.chosen_discard.kind);
    if (chosenAnkan) {
      yours = buildAnkanSide(chosenAnkan, reviewExplainContextKey);
    }
  } else if (chosenCandidate) {
    yours = buildDiscardSide(chosenCandidate, chosenAction, reviewExplainContextKey);
    // If the player's discard backed up shanten past the EV search cap (`ev_computed === false`)
    // while the optimal move did compute EV, mirror HandReviewView's 0-EV blunder valuation.
    if (
      !chosenCandidate.cand.ev_computed &&
      optimal?.evComputed &&
      optimal.shantenAfter !== null &&
      chosenCandidate.cand.shanten > optimal.shantenAfter
    ) {
      yours = {
        ...yours,
        evComputed: true,
        ev: 0,
        winProb: 0,
        tenpaiProb: 0,
        avgWin: 0,
      };
    }
  }

  if (!optimal || !yours || !bestTile) return null;
  if (!optimal.evComputed && !yours.evComputed) return null;

  const hasBreakdownCharts = Boolean(optimal.explain || yours.explain);
  const hasUkeireDiff = Boolean(
    optimal.ukeireTiles !== null &&
    yours.ukeireTiles !== null &&
    (optimal.ukeireTiles.length > 0 || yours.ukeireTiles.length > 0),
  );

  return {
    optimal,
    yours,
    deltas: computeDeltas(optimal, yours),
    hasBreakdownCharts,
    hasUkeireDiff,
  };
}

/**
 * Merges yaku probabilities from Optimal and Your Move breakdowns for stacked dual-bar charts.
 */
export function mergeYakuComparison(
  optimalData: DiscardYakuBreakdown | null,
  yoursData: DiscardYakuBreakdown | null,
  limit = 10,
): MergedYakuRow[] {
  const map = new Map<string, MergedYakuRow>();
  for (const item of optimalData?.yaku ?? []) {
    map.set(item.yaku, { yaku: item.yaku, optProb: item.prob, yourProb: 0 });
  }
  for (const item of yoursData?.yaku ?? []) {
    const existing = map.get(item.yaku);
    if (existing) {
      existing.yourProb = item.prob;
    } else {
      map.set(item.yaku, { yaku: item.yaku, optProb: 0, yourProb: item.prob });
    }
  }
  return [...map.values()]
    .sort((a, b) => {
      const maxDiff = Math.max(b.optProb, b.yourProb) - Math.max(a.optProb, a.yourProb);
      if (Math.abs(maxDiff) > 1e-9) return maxDiff;
      const spreadDiff = Math.abs(b.yourProb - b.optProb) - Math.abs(a.yourProb - a.optProb);
      if (Math.abs(spreadDiff) > 1e-9) return spreadDiff;
      return a.yaku.localeCompare(b.yaku);
    })
    .slice(0, limit);
}

/**
 * Merges tenpai wait shape probabilities from Optimal and Your Move breakdowns for dual-bar charts.
 */
export function mergeWaitsComparison(
  optimalData: DiscardYakuBreakdown | null,
  yoursData: DiscardYakuBreakdown | null,
  limit = 8,
): MergedWaitsComparison {
  const map = new Map<string, MergedWaitRow>();
  for (const item of optimalData?.waits ?? []) {
    const key = item.waits.join('-');
    map.set(key, {
      key,
      waits: item.waits,
      optProb: item.prob,
      yourProb: 0,
      avgRemaining: item.avg_remaining,
      optFuritenProb: item.furiten_prob,
      yourFuritenProb: 0,
    });
  }
  for (const item of yoursData?.waits ?? []) {
    const key = item.waits.join('-');
    const existing = map.get(key);
    if (existing) {
      existing.yourProb = item.prob;
      existing.yourFuritenProb = item.furiten_prob;
      if (item.prob > existing.optProb) {
        existing.avgRemaining = item.avg_remaining;
      }
    } else {
      map.set(key, {
        key,
        waits: item.waits,
        optProb: 0,
        yourProb: item.prob,
        avgRemaining: item.avg_remaining,
        optFuritenProb: 0,
        yourFuritenProb: item.furiten_prob,
      });
    }
  }

  const rows = [...map.values()]
    .sort((a, b) => {
      const maxDiff = Math.max(b.optProb, b.yourProb) - Math.max(a.optProb, a.yourProb);
      if (Math.abs(maxDiff) > 1e-9) return maxDiff;
      const spreadDiff = Math.abs(b.yourProb - b.optProb) - Math.abs(a.yourProb - a.optProb);
      if (Math.abs(spreadDiff) > 1e-9) return spreadDiff;
      return a.key.localeCompare(b.key);
    })
    .slice(0, limit);

  const coveredOpt = rows.reduce((sum, w) => sum + w.optProb, 0);
  const coveredYours = rows.reduce((sum, w) => sum + w.yourProb, 0);
  const hasOptWaits = (optimalData?.waits.length ?? 0) > 0;
  const hasYourWaits = (yoursData?.waits.length ?? 0) > 0;

  return {
    rows,
    otherOpt: hasOptWaits ? Math.max(0, 1 - coveredOpt) : 0,
    otherYours: hasYourWaits ? Math.max(0, 1 - coveredYours) : 0,
  };
}

/**
 * Computes the union of Optimal and Your Move ukeire tiles, sorted by tile kind,
 * tagging each tile as `'optimal'` (blue border), `'yours'` (red border), or `'both'` (shared).
 */
export function mergeUkeireDiff(
  optimalTiles: number[],
  yoursTiles: number[],
  remainingByKind?: number[],
): UkeireDiffSummary {
  const optSet = new Set(optimalTiles);
  const yourSet = new Set(yoursTiles);
  const allKinds = [...new Set([...optSet, ...yourSet])].sort((a, b) => a - b);

  let sharedKinds = 0;
  let optimalOnlyKinds = 0;
  let yoursOnlyKinds = 0;
  let sharedCount = 0;
  let optimalOnlyCount = 0;
  let yoursOnlyCount = 0;

  const tiles: UkeireDiffTile[] = allKinds.map((kind) => {
    const inOpt = optSet.has(kind);
    const inYours = yourSet.has(kind);
    const owner: UkeireTileOwner = inOpt && inYours ? 'both' : inOpt ? 'optimal' : 'yours';
    const remaining = remainingByKind ? remainingByKind[kind] : undefined;
    const countVal = remaining ?? 0;

    if (owner === 'both') {
      sharedKinds += 1;
      sharedCount += countVal;
    } else if (owner === 'optimal') {
      optimalOnlyKinds += 1;
      optimalOnlyCount += countVal;
    } else {
      yoursOnlyKinds += 1;
      yoursOnlyCount += countVal;
    }

    return { kind, owner, remaining };
  });

  return {
    tiles,
    sharedKinds,
    optimalOnlyKinds,
    yoursOnlyKinds,
    sharedCount,
    optimalOnlyCount,
    yoursOnlyCount,
    optimalTotal: sharedCount + optimalOnlyCount,
    yoursTotal: sharedCount + yoursOnlyCount,
  };
}

/** Formats a signed integer point delta (`+420`, `-180`, `±0`). */
export function formatSignedPts(diff: number): string {
  const rounded = Math.round(diff);
  if (rounded === 0) return '±0';
  return rounded > 0 ? `+${rounded.toLocaleString()}` : `-${Math.abs(rounded).toLocaleString()}`;
}

/** Formats a signed percentage-point delta from a 0..1 probability difference (`+1.4%`, `-2.4%`, `±0.0%`). */
export function formatSignedPct(probDiff: number): string {
  const pct = probDiff * 100;
  const rounded = Math.round(pct * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '±0.0%';
  return rounded > 0 ? `+${rounded.toFixed(1)}%` : `-${Math.abs(rounded).toFixed(1)}%`;
}

/** Formats a signed integer ukeire tile count delta (`+4`, `-3`, `±0`). */
export function formatSignedCount(diff: number): string {
  const rounded = Math.round(diff);
  if (rounded === 0) return '±0';
  return rounded > 0 ? `+${rounded}` : `-${Math.abs(rounded)}`;
}
