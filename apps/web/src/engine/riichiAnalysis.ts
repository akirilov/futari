/**
 * Post-processes raw WASM `HandAnalysisResult` output by evaluating Riichi vs. Dama / Pure Dama
 * on top tenpai discards, ranking Kita and Ankan alongside discards, and computing unified
 * effective EV loss & Assist grades.
 */

import type { EngineAdapter } from './adapter';
import {
  gradeFromEvRatio,
  sortTiles,
  tileAkadoraBit,
  tileKey,
  type AnkanAnalysis,
  type AssistGrade,
  type DiscardAnalysis,
  type EvOptions,
  type HandAnalysisResult,
  type KitaAnalysis,
  type RiichiDecisionResult,
  type Rules,
  type Tile,
  type TurnActionKind,
} from './types';

const MAX_RIICHI_EVAL_CANDIDATES = 6;

export interface EnrichedDiscardCandidate {
  cand: DiscardAnalysis;
  riichiDecision: RiichiDecisionResult | null;
  recommendedAction: TurnActionKind;
  effectiveEv: number;
  effectiveWinProb: number;
  effectiveAvgWinScore: number;
  effectiveEvLoss: number;
  effectiveGrade: AssistGrade;
}

export interface EnrichedHandAnalysis {
  analysis: HandAnalysisResult;
  canRiichi: boolean;
  candidates: EnrichedDiscardCandidate[];
  kitaCandidate: KitaAnalysis | null;
  ankanCandidates: AnkanAnalysis[];
  bestEv: number;
  bestCandidate: EnrichedDiscardCandidate | null;
  bestIsKita: boolean;
  bestAnkan: AnkanAnalysis | null;
}

export function hasPureDamaDivergence(rd: RiichiDecisionResult | null | undefined): boolean {
  if (!rd || typeof rd.pure_dama_ev !== 'number') return false;
  const stickCost = rd.dama_stick_cost ?? 0;
  return stickCost >= 10 || Math.abs(rd.dama_ev - rd.pure_dama_ev) >= 30;
}

export function removeOneTile(hand14: Tile[], target: Tile): Tile[] {
  let removed = false;
  const remaining: Tile[] = [];
  for (const tile of hand14) {
    if (!removed && tile.kind === target.kind && tile.is_red === target.is_red) {
      removed = true;
      continue;
    }
    remaining.push(tile);
  }
  return sortTiles(remaining);
}

/**
 * Computes remaining unseen count (0..4) for each of the 34 tile kinds given the current
 * 14-tile hand and `visibleOutside` (dora indicators + previous discards).
 */
export function computeRemainingCounts(
  hand14: readonly Tile[],
  visibleOutside: readonly number[],
): number[] {
  const seen = new Array<number>(34).fill(0);
  for (let k = 0; k < 34; k++) {
    seen[k] = visibleOutside[k] ?? 0;
  }
  for (const t of hand14) {
    seen[t.kind] += 1;
  }
  return seen.map((c) => Math.max(0, 4 - c));
}

export async function enrichAnalysisWithRiichi(params: {
  engine: EngineAdapter;
  analysis: HandAnalysisResult;
  hand14: Tile[];
  doraIndicators: number[];
  visibleOutside: number[];
  visibleAkadora: number;
  discardsBeforeKinds: number[];
  turn: number;
  kitaDora?: number;
  ankans?: number[];
  ankanAkadora?: number;
  canRiichi: boolean;
  rules: Rules;
  options: EvOptions;
  extraTileToEval?: Tile | null;
}): Promise<EnrichedHandAnalysis> {
  const {
    engine,
    analysis,
    hand14,
    doraIndicators,
    visibleOutside,
    visibleAkadora,
    discardsBeforeKinds,
    turn,
    kitaDora = 0,
    ankans = [],
    ankanAkadora = 0,
    canRiichi,
    rules,
    options,
    extraTileToEval,
  } = params;

  const riichiMap = new Map<string, RiichiDecisionResult>();

  // In Classic Solo mode (strict HMR parity), Tenpai assumes auto-Riichi with a single EV per
  // discard; users can still invoke the manual "Riichi?" modal if they want a Dama check.
  if (canRiichi && options.ev_model !== 'solo' && turn < analysis.max_turns) {
    const toEval: DiscardAnalysis[] = [];
    const seen = new Set<string>();
    for (const c of analysis.candidates) {
      if (c.shanten === 0 && c.ev_computed && toEval.length < MAX_RIICHI_EVAL_CANDIDATES) {
        const key = tileKey(c.discard);
        if (!seen.has(key)) {
          seen.add(key);
          toEval.push(c);
        }
      }
    }
    if (extraTileToEval) {
      const extraCand = analysis.candidates.find(
        (c) =>
          c.discard.kind === extraTileToEval.kind && c.discard.is_red === extraTileToEval.is_red,
      );
      if (extraCand && extraCand.shanten === 0 && extraCand.ev_computed) {
        const key = tileKey(extraCand.discard);
        if (!seen.has(key)) {
          seen.add(key);
          toEval.push(extraCand);
        }
      }
    }

    if (toEval.length > 0) {
      const evalResults = await Promise.all(
        toEval.map(async (c) => {
          const hand13After = removeOneTile(hand14, c.discard);
          const rd = await engine.evaluateRiichi({
            hand13: hand13After,
            dora_indicators: doraIndicators,
            visible_outside: visibleOutside,
            visible_akadora: visibleAkadora | tileAkadoraBit(c.discard),
            discarded_kinds: [...discardsBeforeKinds, c.discard.kind],
            turn,
            kita_dora: kitaDora,
            ankans,
            ankan_akadora: ankanAkadora,
            rules,
            options,
          });
          return [tileKey(c.discard), rd] as const;
        }),
      );
      for (const [k, rd] of evalResults) {
        if (rd.is_tenpai) {
          riichiMap.set(k, rd);
        }
      }
    }
  }

  const rawCandidates = analysis.candidates.map((cand, originalIdx) => {
    const rd = riichiMap.get(tileKey(cand.discard)) ?? null;
    if (cand.ev_computed && rd && rd.is_tenpai) {
      const recommendedAction: TurnActionKind = rd.recommend_riichi ? 'riichi' : 'dama';
      const effectiveEv = rd.recommend_riichi ? rd.riichi_ev : rd.dama_ev;
      const effectiveWinProb = rd.recommend_riichi ? rd.riichi_win_prob : rd.dama_win_prob;
      const effectiveAvgWinScore = rd.recommend_riichi
        ? rd.riichi_avg_win_score
        : rd.dama_avg_win_score;
      return {
        originalIdx,
        cand,
        riichiDecision: rd,
        recommendedAction,
        effectiveEv,
        effectiveWinProb,
        effectiveAvgWinScore,
      };
    }
    return {
      originalIdx,
      cand,
      riichiDecision: null,
      recommendedAction: 'discard' as TurnActionKind,
      effectiveEv: cand.expected_score,
      effectiveWinProb: cand.win_prob,
      effectiveAvgWinScore: cand.avg_win_score,
    };
  });

  let bestEv = Number.NEGATIVE_INFINITY;
  for (const item of rawCandidates) {
    if (item.cand.ev_computed && item.effectiveEv > bestEv) {
      bestEv = item.effectiveEv;
    }
  }
  const rawKita = analysis.kita_candidate ?? null;
  if (rawKita && rawKita.ev_computed && rawKita.expected_score > bestEv) {
    bestEv = rawKita.expected_score;
  }
  const rawAnkans = analysis.ankan_candidates ?? [];
  for (const ak of rawAnkans) {
    if (ak.ev_computed && ak.expected_score > bestEv) {
      bestEv = ak.expected_score;
    }
  }
  if (!Number.isFinite(bestEv)) {
    bestEv = 0;
  }

  rawCandidates.sort((a, b) => {
    if (a.cand.ev_computed !== b.cand.ev_computed) {
      return a.cand.ev_computed ? -1 : 1;
    }
    if (a.cand.ev_computed && Math.abs(b.effectiveEv - a.effectiveEv) > 1e-4) {
      return b.effectiveEv - a.effectiveEv;
    }
    return a.originalIdx - b.originalIdx;
  });

  const candidates: EnrichedDiscardCandidate[] = rawCandidates.map((item) => ({
    cand: item.cand,
    riichiDecision: item.riichiDecision,
    recommendedAction: item.recommendedAction,
    effectiveEv: item.effectiveEv,
    effectiveWinProb: item.effectiveWinProb,
    effectiveAvgWinScore: item.effectiveAvgWinScore,
    effectiveEvLoss: item.cand.ev_computed ? Math.max(0, bestEv - item.effectiveEv) : 0,
    effectiveGrade: item.cand.ev_computed
      ? gradeFromEvRatio(item.effectiveEv, bestEv)
      : item.cand.grade,
  }));

  const kitaCandidate: KitaAnalysis | null = rawKita
    ? {
        ...rawKita,
        ev_loss: rawKita.ev_computed ? Math.max(0, bestEv - rawKita.expected_score) : 0,
        grade: rawKita.ev_computed
          ? gradeFromEvRatio(rawKita.expected_score, bestEv)
          : rawKita.grade,
      }
    : null;

  const ankanCandidates: AnkanAnalysis[] = rawAnkans
    .map((ak) => ({
      ...ak,
      ev_loss: ak.ev_computed ? Math.max(0, bestEv - ak.expected_score) : 0,
      grade: ak.ev_computed ? gradeFromEvRatio(ak.expected_score, bestEv) : ak.grade,
    }))
    .sort((a, b) => {
      if (a.ev_computed !== b.ev_computed) return a.ev_computed ? -1 : 1;
      if (a.ev_computed && Math.abs(b.expected_score - a.expected_score) > 1e-4) {
        return b.expected_score - a.expected_score;
      }
      return a.shanten - b.shanten;
    });

  const topAnkan = ankanCandidates[0] ?? null;
  const bestDiscardEv = candidates[0]?.cand.ev_computed ? candidates[0].effectiveEv : -Infinity;
  const kitaEv = kitaCandidate?.ev_computed ? kitaCandidate.expected_score : -Infinity;
  const topAnkanEv = topAnkan?.ev_computed ? topAnkan.expected_score : -Infinity;

  const bestIsKita = Boolean(
    kitaCandidate &&
    kitaCandidate.ev_computed &&
    kitaEv >= bestDiscardEv - 1e-4 &&
    kitaEv >= topAnkanEv - 1e-4,
  );
  const bestAnkan =
    !bestIsKita && topAnkan && topAnkan.ev_computed && topAnkanEv >= bestDiscardEv - 1e-4
      ? topAnkan
      : null;

  return {
    analysis,
    canRiichi: canRiichi && turn < analysis.max_turns,
    candidates,
    kitaCandidate,
    ankanCandidates,
    bestEv,
    bestCandidate: candidates[0] ?? null,
    bestIsKita,
    bestAnkan,
  };
}
