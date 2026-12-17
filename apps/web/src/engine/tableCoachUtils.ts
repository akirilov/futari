/**
 * Shared 4P / 3P Table Coach ranking, safety-adjusted Net EV, and hand-tile rating helpers.
 *
 * Keeps `Table4pView` (floating hand-tile badges), `LogReviewView` (active-actor hand badges),
 * and `TableCoachPanel` (side-panel discard tables & move comparison) 100% synchronized on a
 * single source of truth for safety-adjusted EV, grades (`☆/◎/○/△/×/－`), furiten markers,
 * and concise safety strategy tags (`Genbutsu`, `Suji`, `Sotogawa`, `Kabe`, etc.).
 */

import {
  classifyFuritenRisk,
  gradeFromEvRatio,
  tileKey,
  type AnkanAnalysis,
  type AssistGrade,
  type Coach4pAnalysis,
  type FuritenRisk,
  type KitaAnalysis,
  type OpenDiscardCoachRow,
  type RiichiDecisionResult,
  type TileSafety,
} from './types';
import type { EnrichedDiscardCandidate, EnrichedHandAnalysis } from './riichiAnalysis';

/** Floating badge metadata rendered directly onto a hand `TileView` (matching `PlayView`). */
export interface HandTileAssistInfo {
  grade: AssistGrade;
  evLoss: number;
  furitenRisk?: FuritenRisk;
  furitenProb?: number;
}

/** Returns true when at least one opponent poses an active threat warranting safety-adjusted EV. */
export function hasActiveTableThreat(coach: Coach4pAnalysis): boolean {
  return coach.threats.some(
    (th) => th.is_riichi || th.open_melds_count > 0 || th.tenpai_prob >= 0.2,
  );
}

/** Maps Rust `TileSafety.reasons` strings into a concise localized strategy badge key. */
export function shortSafetyTagKey(safety: TileSafety): string | null {
  const joined = safety.reasons.join(' | ');
  if (joined.includes('Genbutsu')) return 'mahjong:safety_tag_genbutsu';
  if (joined.includes('Dead honor')) return 'mahjong:safety_tag_dead_honor';
  if (joined.includes('Double Suji')) return 'mahjong:safety_tag_double_suji';
  if (joined.includes('4th-tile Kabe')) return 'mahjong:safety_tag_kabe';
  const hasSuji = joined.includes('Suji tile') || joined.includes('Suji terminal');
  const hasSotogawa = joined.includes('Early Sotogawa');
  if (hasSuji && hasSotogawa) return 'mahjong:safety_tag_suji_sotogawa';
  if (hasSuji) return 'mahjong:safety_tag_suji';
  if (hasSotogawa) return 'mahjong:safety_tag_sotogawa';
  if (joined.includes('Half-Suji')) return 'mahjong:safety_tag_half_suji';
  if (joined.includes('One-Chance')) return 'mahjong:safety_tag_one_chance';
  if (joined.includes('2-visible honor')) return 'mahjong:safety_tag_2vis';
  if (joined.includes('1-visible honor')) return 'mahjong:safety_tag_1vis';
  if (joined.includes('Live honor')) return 'mahjong:safety_tag_live_honor';
  if (joined.includes('Non-Suji')) return 'mahjong:safety_tag_musuji';
  return null;
}

/**
 * Grades a safety-adjusted Net EV relative to `bestEv`, supporting both positive offensive hands
 * (identical to Solo Trainer's `gradeFromEvRatio`) and all-negative defensive hands (loss-based).
 */
export function gradeFromNetEv(ev: number, bestEv: number): AssistGrade {
  if (bestEv > 0) {
    return gradeFromEvRatio(Math.max(0, ev), bestEv);
  }
  const loss = Math.max(0, bestEv - ev);
  if (loss < 25) return 'optimal';
  if (loss < 150) return 'excellent';
  if (loss < 350) return 'good';
  if (loss < 700) return 'fair';
  if (loss < 1200) return 'poor';
  return 'blunder';
}

/**
 * Synchronously converts a closed-hand `Coach4pAnalysis` (carrying `discard_analysis`,
 * `tile_safeties`, and per-tenpai-candidate `riichi_decisions` computed in Rust with live table
 * weights) into an `EnrichedHandAnalysis` matching Solo Trainer's `DiscardTablePanel`.
 *
 * When any active table threat is present (`Riichi`, open melds, or `tenpai_prob >= 0.20`),
 * deducts each tile's immediate Houou Bayesian deal-in cost (`expected_loss`, incorporating
 * Genbutsu, Suji, Sotogawa, Kabe, and One-Chance) so EV rankings and grades reflect true
 * risk-adjusted table value.
 */
export function buildEnrichedFromCoach(coach: Coach4pAnalysis): EnrichedHandAnalysis | null {
  const analysis = coach.discard_analysis;
  if (!analysis) return null;

  const applySafety = hasActiveTableThreat(coach);
  const safetyLossByKind = new Map<number, number>();
  if (applySafety) {
    for (const ts of coach.tile_safeties) {
      safetyLossByKind.set(ts.tile_kind, ts.expected_loss);
    }
  }

  const riichiMap = new Map<string, RiichiDecisionResult>();
  for (const entry of coach.riichi_decisions ?? []) {
    riichiMap.set(tileKey(entry.tile), entry.decision);
  }
  const canRiichi = (coach.riichi_decisions?.length ?? 0) > 0;

  const candidates: EnrichedDiscardCandidate[] = analysis.candidates.map((cand) => {
    const rd = riichiMap.get(tileKey(cand.discard)) ?? null;
    const safetyLoss = applySafety ? (safetyLossByKind.get(cand.discard.kind) ?? 0) : 0;
    if (rd && cand.ev_computed && cand.shanten === 0) {
      const recommendRiichi = rd.recommend_riichi;
      const effectiveEv = (recommendRiichi ? rd.riichi_ev : rd.dama_ev) - safetyLoss;
      const effectiveWinProb = recommendRiichi ? rd.riichi_win_prob : rd.dama_win_prob;
      const effectiveAvgWinScore = recommendRiichi
        ? rd.riichi_avg_win_score
        : rd.dama_avg_win_score;
      return {
        cand,
        riichiDecision: rd,
        recommendedAction: recommendRiichi ? 'riichi' : 'dama',
        effectiveEv,
        effectiveWinProb,
        effectiveAvgWinScore,
        effectiveEvLoss: 0,
        effectiveGrade: cand.grade,
      };
    }
    return {
      cand,
      riichiDecision: null,
      recommendedAction: 'discard',
      effectiveEv: cand.ev_computed ? cand.expected_score - safetyLoss : cand.expected_score,
      effectiveWinProb: cand.win_prob,
      effectiveAvgWinScore: cand.avg_win_score,
      effectiveEvLoss: cand.ev_loss,
      effectiveGrade: cand.grade,
    };
  });

  candidates.sort((a, b) => {
    if (a.cand.ev_computed !== b.cand.ev_computed) return a.cand.ev_computed ? -1 : 1;
    if (a.cand.ev_computed && Math.abs(b.effectiveEv - a.effectiveEv) > 1e-4) {
      return b.effectiveEv - a.effectiveEv;
    }
    if (a.cand.shanten !== b.cand.shanten) return a.cand.shanten - b.cand.shanten;
    return b.cand.ukeire_count - a.cand.ukeire_count;
  });

  const kitaCandidate: KitaAnalysis | null = analysis.kita_candidate ?? null;
  const ankanCandidates: AnkanAnalysis[] = analysis.ankan_candidates ?? [];

  let bestEv = -Infinity;
  for (const c of candidates) {
    if (c.cand.ev_computed && c.effectiveEv > bestEv) bestEv = c.effectiveEv;
  }
  if (kitaCandidate?.ev_computed && kitaCandidate.expected_score > bestEv) {
    bestEv = kitaCandidate.expected_score;
  }
  for (const ak of ankanCandidates) {
    if (ak.ev_computed && ak.expected_score > bestEv) bestEv = ak.expected_score;
  }
  if (!Number.isFinite(bestEv)) bestEv = 0;

  for (const c of candidates) {
    if (c.cand.ev_computed) {
      c.effectiveEvLoss = Math.max(0, bestEv - c.effectiveEv);
      c.effectiveGrade = gradeFromNetEv(c.effectiveEv, bestEv);
    }
  }

  const bestDiscard = candidates[0] ?? null;
  const bestKitaEv = kitaCandidate?.ev_computed ? kitaCandidate.expected_score : -Infinity;
  const bestAnkan =
    ankanCandidates.reduce<AnkanAnalysis | null>(
      (acc, ak) => (ak.ev_computed && (!acc || ak.expected_score > acc.expected_score) ? ak : acc),
      null,
    ) ?? null;
  const bestAnkanEv = bestAnkan?.ev_computed ? bestAnkan.expected_score : -Infinity;
  const bestDiscEv = bestDiscard?.cand.ev_computed ? bestDiscard.effectiveEv : -Infinity;
  const bestIsKita = bestKitaEv > bestDiscEv + 1e-4 && bestKitaEv >= bestAnkanEv - 1e-4;
  const bestAnkanWins = bestAnkanEv > bestDiscEv + 1e-4 && bestAnkanEv > bestKitaEv + 1e-4;

  return {
    analysis,
    canRiichi,
    candidates,
    kitaCandidate,
    ankanCandidates,
    bestEv,
    bestCandidate: bestDiscard,
    bestIsKita,
    bestAnkan: bestAnkanWins ? bestAnkan : null,
  };
}

/**
 * Returns safety-adjusted, sorted, and re-graded `OpenDiscardCoachRow[]` for open hands.
 */
export function buildAdjustedOpenDiscards(coach: Coach4pAnalysis): OpenDiscardCoachRow[] {
  if (!coach.is_open || coach.open_discards.length === 0) return [];
  const applySafety = hasActiveTableThreat(coach);
  const safetyLossByKind = new Map<number, number>();
  if (applySafety) {
    for (const ts of coach.tile_safeties) {
      safetyLossByKind.set(ts.tile_kind, ts.expected_loss);
    }
  }
  const rows = coach.open_discards.map((r) => {
    const loss = applySafety ? (safetyLossByKind.get(r.discard.kind) ?? 0) : 0;
    return {
      ...r,
      expected_score: r.ev_computed ? r.expected_score - loss : r.expected_score,
    };
  });
  rows.sort((a, b) => {
    if (a.ev_computed !== b.ev_computed) return a.ev_computed ? -1 : 1;
    if (a.ev_computed && Math.abs(b.expected_score - a.expected_score) > 1e-4) {
      return b.expected_score - a.expected_score;
    }
    if (a.shanten !== b.shanten) return a.shanten - b.shanten;
    return b.ukeire_count - a.ukeire_count;
  });
  const bestEv = rows.find((r) => r.ev_computed)?.expected_score ?? 0;
  return rows.map((r) => ({
    ...r,
    ev_loss: r.ev_computed ? Math.max(0, bestEv - r.expected_score) : r.ev_loss,
    grade: r.ev_computed ? gradeFromNetEv(r.expected_score, bestEv) : r.grade,
  }));
}

/**
 * Builds a `tileKey -> HandTileAssistInfo` lookup map for floating `TileView` ratings on the
 * player's closed hand rack (supporting both closed and open hands, and honoring `shantenThreshold`).
 */
export function buildHandTileAssistMap(
  coach: Coach4pAnalysis | null,
  shantenThreshold?: number,
): Map<string, HandTileAssistInfo> {
  const map = new Map<string, HandTileAssistInfo>();
  if (!coach) return map;
  if (shantenThreshold !== undefined && coach.shanten > shantenThreshold) {
    return map;
  }

  if (!coach.is_open) {
    const enriched = buildEnrichedFromCoach(coach);
    if (!enriched) return map;
    for (const item of enriched.candidates) {
      if (!item.cand.ev_computed) continue;
      map.set(tileKey(item.cand.discard), {
        grade: item.effectiveGrade,
        evLoss: item.effectiveEvLoss,
        furitenRisk: classifyFuritenRisk(item.cand),
        furitenProb: item.cand.furiten_prob,
      });
    }
    return map;
  }

  const openRows = buildAdjustedOpenDiscards(coach);
  for (const row of openRows) {
    if (!row.ev_computed) continue;
    map.set(tileKey(row.discard), {
      grade: row.grade,
      evLoss: row.ev_loss,
      furitenRisk: row.is_furiten ? 'guaranteed' : undefined,
      furitenProb: row.is_furiten ? 1 : undefined,
    });
  }
  return map;
}
