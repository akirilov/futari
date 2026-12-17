/**
 * Shared 4P / 3P Table Coach panel rendered inside both `Table4pView` (`vs. COM`) and
 * `LogReviewView` (`Log Review`).
 *
 * Delivers 100% Solo EV Trainer analytical parity (Grades `☆/◎/○/△/×/－`, EV loss, Furiten
 * badges, Riichi vs. Dama / Pure Dama split metrics, Kita & Ankan candidates, Open EV
 * parentheticals, and interactive `AvgWinPopover`, `TenpaiWaitPopover`, `UkeirePopover`, and
 * `MoveComparisonPopover`) alongside live 4P/3P table intelligence (opponent threats, Bayesian
 * Deal-In % + safety reasons, Push/Fold verdict, Call vs. Pass EV, and table-aware Ron/cutoff
 * weighting).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Flame, Loader2, Shield, Sparkles } from 'lucide-react';
import {
  calledMeldToTiles,
  classifyFuritenRisk,
  gradeFromEvRatio,
  GRADE_SYMBOLS,
  kindToMpsz,
  tileKey,
  type AnkanAnalysis,
  type AssistGrade,
  type CallOptionAnalysis,
  type Coach4pAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type KitaAnalysis,
  type OpenDiscardCoachRow,
  type RiichiDecisionResult,
  type SafetyCategory,
  type Tile,
  type TileSafety,
  type TurnActionKind,
} from '../engine/types';
import {
  hasPureDamaDivergence,
  type EnrichedDiscardCandidate,
  type EnrichedHandAnalysis,
} from '../engine/riichiAnalysis';
import type { AppSettings } from '../storage/db';
import { TileView } from './TileView';
import { AvgWinPopover } from './AvgWinPopover';
import { TenpaiWaitPopover } from './TenpaiWaitPopover';
import { UkeirePopover } from './UkeirePopover';
import { MoveComparisonPopover } from './MoveComparisonPopover';
import type { MoveComparisonSide, ReviewMoveComparison } from './moveComparisonUtils';
import type { StanceComparisonConfig } from './useFloatingPopover';

export interface TableCoachPanelProps {
  settings: AppSettings;
  coach: Coach4pAnalysis | null;
  loading: boolean;
  /** Unique cache key prefix for the current round/turn state (invalidates popover caches on step). */
  contextKey: string;
  /** Async yaku/wait breakdown loader wired to `engine.explain4pCoachYaku`. */
  onExplainYaku?: (
    action: ExplainActionKind,
    tile: Tile,
    forceDama?: boolean | null,
    pureDama?: boolean,
  ) => Promise<DiscardYakuBreakdown>;
  /** Optional interactive discard handler (live `vs. COM` play). */
  onSelectDiscard?: (tile: Tile, declareRiichi?: boolean) => void;
  /** Optional interactive Kita handler (live `vs. COM` 3P play). */
  onSelectKita?: () => void;
  /** Optional interactive Ankan handler (live `vs. COM` play). */
  onSelectAnkan?: (kind: number) => void;
  /** Optional interactive Call handler (live `vs. COM` call window). */
  onSelectCall?: (opt: CallOptionAnalysis) => void;
  /** Optional Pass handler during a call window. */
  onSelectPass?: () => void;
  /** Toggle Open EV parentheticals on closed hands. */
  onToggleOpenEvStats?: () => void;
  /** In `LogReviewView`: the actual tile discarded/played at this snapshot (highlights row + shows divergence pill). */
  actualPlayedTile?: Tile | null;
  /** In `LogReviewView`: the actual action label (e.g. `"Discard 5p"`, `"Riichi 9m"`, `"Kita N"`). */
  actualActionLabel?: string | null;
  /** Optional seat name lookup (defaults to East/South/West/North). */
  seatLabels?: readonly string[];
  /** True when the active hand is in 3P Sanma mode. */
  isSanma?: boolean;
  /** Optional empty-state message when no coach data is available (e.g., waiting for COM turn). */
  emptyMessage?: string;
}

const DEFAULT_SEAT_LABELS = ['East', 'South', 'West', 'North'] as const;
const TILE_NORTH = 30;

function gradeBadgeClasses(grade: AssistGrade, isLight: boolean): string {
  switch (grade) {
    case 'optimal':
      return isLight
        ? 'bg-amber-200/90 text-amber-950 border-amber-500/70'
        : 'bg-amber-400/25 text-amber-200 border-amber-400/60';
    case 'excellent':
      return isLight
        ? 'bg-emerald-100 text-emerald-900 border-emerald-500/50'
        : 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50';
    case 'good':
      return isLight
        ? 'bg-sky-100 text-sky-900 border-sky-400/50'
        : 'bg-sky-500/20 text-sky-200 border-sky-400/45';
    case 'fair':
      return isLight
        ? 'bg-yellow-100 text-yellow-900 border-yellow-500/50'
        : 'bg-yellow-500/20 text-yellow-200 border-yellow-400/45';
    case 'poor':
      return isLight
        ? 'bg-orange-100 text-orange-900 border-orange-400/55'
        : 'bg-orange-500/20 text-orange-200 border-orange-400/45';
    case 'blunder':
    default:
      return isLight
        ? 'bg-rose-100 text-rose-900 border-rose-400/60'
        : 'bg-rose-500/20 text-rose-200 border-rose-400/50';
  }
}

function safetyBadgeClasses(cat: SafetyCategory, isLight: boolean): string {
  switch (cat) {
    case 'absolute_safe':
      return isLight
        ? 'bg-emerald-100 text-emerald-900 border-emerald-500/60'
        : 'bg-emerald-500/25 text-emerald-200 border-emerald-400/55';
    case 'very_safe':
      return isLight
        ? 'bg-teal-100 text-teal-900 border-teal-500/50'
        : 'bg-teal-500/20 text-teal-200 border-teal-400/45';
    case 'moderate_safe':
      return isLight
        ? 'bg-sky-100 text-sky-900 border-sky-400/50'
        : 'bg-sky-500/20 text-sky-200 border-sky-400/45';
    case 'risky':
      return isLight
        ? 'bg-amber-100 text-amber-950 border-amber-500/55'
        : 'bg-amber-500/20 text-amber-200 border-amber-400/50';
    case 'dangerous':
    default:
      return isLight
        ? 'bg-rose-100 text-rose-950 border-rose-500/65'
        : 'bg-rose-500/25 text-rose-200 border-rose-400/60';
  }
}

/** Maps Rust `TileSafety.reasons` strings into a concise localized strategy badge. */
function shortSafetyTagKey(safety: TileSafety): string | null {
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

function gradeFromNetEv(ev: number, bestEv: number): AssistGrade {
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
 * Synchronously converts a closed-hand `Coach4pAnalysis` (which already carries `discard_analysis`,
 * `tile_safeties`, and per-tenpai-candidate `riichi_decisions` computed in Rust with live table
 * weights) into an `EnrichedHandAnalysis` matching Solo Trainer's `DiscardTablePanel`.
 *
 * When any active table threat is present (`Riichi`, open melds, or `tenpai_prob >= 0.20`),
 * deducts each tile's immediate Houou Bayesian deal-in cost (`expected_loss`, incorporating
 * Genbutsu, Suji, Sotogawa, Kabe, and One-Chance) so EV rankings and grades reflect true
 * risk-adjusted table value.
 */
function buildEnrichedFromCoach(coach: Coach4pAnalysis): EnrichedHandAnalysis | null {
  const analysis = coach.discard_analysis;
  if (!analysis) return null;

  const hasActiveThreat = coach.threats.some(
    (th) => th.is_riichi || th.open_melds_count > 0 || th.tenpai_prob >= 0.2,
  );
  const safetyLossByKind = new Map<number, number>();
  if (hasActiveThreat) {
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
    const safetyLoss = hasActiveThreat ? (safetyLossByKind.get(cand.discard.kind) ?? 0) : 0;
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
 * Builds a `ReviewMoveComparison` object for `MoveComparisonPopover` when inspecting a
 * non-optimal move inside `LogReviewView`.
 */
function buildTableMoveComparison(params: {
  coach: Coach4pAnalysis;
  enriched: EnrichedHandAnalysis | null;
  openDiscards: OpenDiscardCoachRow[];
  actualTile: Tile | null | undefined;
  actualActionLabel: string | null | undefined;
  contextKey: string;
}): ReviewMoveComparison | null {
  const { coach, enriched, openDiscards, actualTile, actualActionLabel, contextKey } = params;
  if (!actualTile) return null;

  const isActualKita = Boolean(actualActionLabel?.toLowerCase().startsWith('kita'));
  const isActualAnkan = Boolean(actualActionLabel?.toLowerCase().startsWith('ankan'));
  const isActualRiichi = Boolean(actualActionLabel?.toLowerCase().startsWith('riichi'));

  if (!coach.is_open && enriched) {
    // Build optimal side
    let optSide: MoveComparisonSide | null = null;
    if (enriched.bestIsKita && enriched.kitaCandidate) {
      const k = enriched.kitaCandidate;
      const nt: Tile = { kind: TILE_NORTH, is_red: false };
      optSide = {
        action: 'kita',
        tile: nt,
        evComputed: k.ev_computed,
        ev: k.expected_score,
        winProb: k.ev_computed ? k.win_prob : null,
        tenpaiProb: k.ev_computed ? k.tenpai_prob : null,
        avgWin: k.ev_computed ? k.avg_win_score : null,
        ukeireCount: null,
        ukeireTiles: null,
        shantenAfter: null,
        isFuriten: false,
        explain: k.ev_computed
          ? { cacheKey: `${contextKey}|kita`, action: 'kita', tile: nt, forceDama: null }
          : null,
      };
    } else if (enriched.bestAnkan) {
      const a = enriched.bestAnkan;
      optSide = {
        action: 'ankan',
        tile: a.tile,
        evComputed: a.ev_computed,
        ev: a.expected_score,
        winProb: a.ev_computed ? a.win_prob : null,
        tenpaiProb: a.ev_computed ? a.tenpai_prob : null,
        avgWin: a.ev_computed ? a.avg_win_score : null,
        ukeireCount: null,
        ukeireTiles: null,
        shantenAfter: null,
        isFuriten: false,
        explain: a.ev_computed
          ? {
              cacheKey: `${contextKey}|ankan|${a.tile.kind}`,
              action: 'ankan',
              tile: a.tile,
              forceDama: null,
            }
          : null,
      };
    } else if (enriched.bestCandidate) {
      const b = enriched.bestCandidate;
      const fd =
        b.recommendedAction === 'riichi' ? false : b.recommendedAction === 'dama' ? true : null;
      optSide = {
        action: b.recommendedAction,
        tile: b.cand.discard,
        evComputed: b.cand.ev_computed,
        ev: b.effectiveEv,
        winProb: b.cand.ev_computed ? b.effectiveWinProb : null,
        tenpaiProb: b.cand.ev_computed ? b.cand.tenpai_prob : null,
        avgWin: b.cand.ev_computed ? b.effectiveAvgWinScore : null,
        ukeireCount: b.cand.ukeire_count,
        ukeireTiles: b.cand.ukeire_tiles,
        shantenAfter: b.cand.shanten,
        isFuriten: Boolean(b.cand.is_furiten),
        explain: b.cand.ev_computed
          ? {
              cacheKey: `${contextKey}|discard|${tileKey(b.cand.discard)}|${fd ?? 'auto'}`,
              action: 'discard',
              tile: b.cand.discard,
              forceDama: fd,
            }
          : null,
      };
    }

    // Build actual side
    let yourSide: MoveComparisonSide | null = null;
    if (isActualKita && enriched.kitaCandidate) {
      const k = enriched.kitaCandidate;
      const nt: Tile = { kind: TILE_NORTH, is_red: false };
      yourSide = {
        action: 'kita',
        tile: nt,
        evComputed: k.ev_computed,
        ev: k.expected_score,
        winProb: k.ev_computed ? k.win_prob : null,
        tenpaiProb: k.ev_computed ? k.tenpai_prob : null,
        avgWin: k.ev_computed ? k.avg_win_score : null,
        ukeireCount: null,
        ukeireTiles: null,
        shantenAfter: null,
        isFuriten: false,
        explain: k.ev_computed
          ? { cacheKey: `${contextKey}|kita`, action: 'kita', tile: nt, forceDama: null }
          : null,
      };
    } else if (isActualAnkan) {
      const a = enriched.ankanCandidates.find((x) => x.tile.kind === actualTile.kind);
      if (a) {
        yourSide = {
          action: 'ankan',
          tile: a.tile,
          evComputed: a.ev_computed,
          ev: a.expected_score,
          winProb: a.ev_computed ? a.win_prob : null,
          tenpaiProb: a.ev_computed ? a.tenpai_prob : null,
          avgWin: a.ev_computed ? a.avg_win_score : null,
          ukeireCount: null,
          ukeireTiles: null,
          shantenAfter: null,
          isFuriten: false,
          explain: a.ev_computed
            ? {
                cacheKey: `${contextKey}|ankan|${a.tile.kind}`,
                action: 'ankan',
                tile: a.tile,
                forceDama: null,
              }
            : null,
        };
      }
    } else {
      const c =
        enriched.candidates.find(
          (x) =>
            x.cand.discard.kind === actualTile.kind && x.cand.discard.is_red === actualTile.is_red,
        ) ?? enriched.candidates.find((x) => x.cand.discard.kind === actualTile.kind);
      if (c) {
        const rd = c.riichiDecision;
        let act: TurnActionKind = 'discard';
        let ev = c.effectiveEv;
        let wp = c.effectiveWinProb;
        let avg = c.effectiveAvgWinScore;
        let fd: boolean | null = null;
        if (rd && c.cand.shanten === 0) {
          if (isActualRiichi) {
            act = 'riichi';
            ev = rd.riichi_ev;
            wp = rd.riichi_win_prob;
            avg = rd.riichi_avg_win_score;
            fd = false;
          } else {
            act = 'dama';
            ev = rd.dama_ev;
            wp = rd.dama_win_prob;
            avg = rd.dama_avg_win_score;
            fd = true;
          }
        }
        yourSide = {
          action: act,
          tile: c.cand.discard,
          evComputed: c.cand.ev_computed,
          ev,
          winProb: c.cand.ev_computed ? wp : null,
          tenpaiProb: c.cand.ev_computed ? c.cand.tenpai_prob : null,
          avgWin: c.cand.ev_computed ? avg : null,
          ukeireCount: c.cand.ukeire_count,
          ukeireTiles: c.cand.ukeire_tiles,
          shantenAfter: c.cand.shanten,
          isFuriten: Boolean(c.cand.is_furiten),
          explain: c.cand.ev_computed
            ? {
                cacheKey: `${contextKey}|discard|${tileKey(c.cand.discard)}|${fd ?? 'auto'}`,
                action: 'discard',
                tile: c.cand.discard,
                forceDama: fd,
              }
            : null,
        };
      }
    }

    if (!optSide || !yourSide) return null;
    // Skip comparison when the player already played the optimal tile & stance (or EV diff < 1 pt)
    const sameAction =
      optSide.action === yourSide.action &&
      optSide.tile.kind === yourSide.tile.kind &&
      optSide.tile.is_red === yourSide.tile.is_red;
    if (sameAction) return null;
    if (optSide.evComputed && yourSide.evComputed && optSide.ev - yourSide.ev < 1.0) return null;

    const evDiff = optSide.evComputed && yourSide.evComputed ? yourSide.ev - optSide.ev : null;
    const winProbDiff =
      optSide.winProb != null && yourSide.winProb != null
        ? yourSide.winProb - optSide.winProb
        : null;
    const tenpaiProbDiff =
      optSide.tenpaiProb != null && yourSide.tenpaiProb != null
        ? yourSide.tenpaiProb - optSide.tenpaiProb
        : null;
    const avgWinDiff =
      optSide.avgWin != null && yourSide.avgWin != null ? yourSide.avgWin - optSide.avgWin : null;
    const ukeireDiff =
      optSide.ukeireCount != null && yourSide.ukeireCount != null
        ? yourSide.ukeireCount - optSide.ukeireCount
        : null;
    const shantenMismatch =
      optSide.shantenAfter != null &&
      yourSide.shantenAfter != null &&
      optSide.shantenAfter !== yourSide.shantenAfter;

    return {
      optimal: optSide,
      yours: yourSide,
      deltas: {
        evDiff,
        winProbDiff,
        tenpaiProbDiff,
        avgWinDiff,
        ukeireDiff,
        shantenMismatch,
      },
      hasBreakdownCharts: Boolean(optSide.explain || yourSide.explain),
      hasUkeireDiff: Boolean(optSide.ukeireTiles && yourSide.ukeireTiles),
    };
  }

  // Open-hand comparison
  if (coach.is_open && openDiscards.length > 0) {
    const best = openDiscards[0];
    const actual =
      openDiscards.find(
        (r) => r.discard.kind === actualTile.kind && r.discard.is_red === actualTile.is_red,
      ) ?? openDiscards.find((r) => r.discard.kind === actualTile.kind);
    if (!best || !actual) return null;
    if (
      best.discard.kind === actual.discard.kind &&
      best.discard.is_red === actual.discard.is_red
    ) {
      return null;
    }
    if (
      best.ev_computed &&
      actual.ev_computed &&
      best.expected_score - actual.expected_score < 1.0
    ) {
      return null;
    }
    const toSide = (r: OpenDiscardCoachRow): MoveComparisonSide => ({
      action: 'discard',
      tile: r.discard,
      evComputed: r.ev_computed,
      ev: r.expected_score,
      winProb: r.ev_computed ? r.win_prob : null,
      tenpaiProb: r.ev_computed ? r.tenpai_prob : null,
      avgWin: r.ev_computed ? r.avg_win_score : null,
      ukeireCount: r.ukeire_count,
      ukeireTiles: r.ukeire_tiles.map((u) => u.kind),
      shantenAfter: r.shanten,
      isFuriten: r.is_furiten,
      explain:
        r.shanten === 0
          ? {
              cacheKey: `${contextKey}|open|${tileKey(r.discard)}`,
              action: 'discard',
              tile: r.discard,
              forceDama: null,
            }
          : null,
    });
    const optSide = toSide(best);
    const yourSide = toSide(actual);
    return {
      optimal: optSide,
      yours: yourSide,
      deltas: {
        evDiff: optSide.evComputed && yourSide.evComputed ? yourSide.ev - optSide.ev : null,
        winProbDiff:
          optSide.winProb != null && yourSide.winProb != null
            ? yourSide.winProb - optSide.winProb
            : null,
        tenpaiProbDiff:
          optSide.tenpaiProb != null && yourSide.tenpaiProb != null
            ? yourSide.tenpaiProb - optSide.tenpaiProb
            : null,
        avgWinDiff:
          optSide.avgWin != null && yourSide.avgWin != null
            ? yourSide.avgWin - optSide.avgWin
            : null,
        ukeireDiff:
          optSide.ukeireCount != null && yourSide.ukeireCount != null
            ? yourSide.ukeireCount - optSide.ukeireCount
            : null,
        shantenMismatch:
          optSide.shantenAfter != null &&
          yourSide.shantenAfter != null &&
          optSide.shantenAfter !== yourSide.shantenAfter,
      },
      hasBreakdownCharts: Boolean(optSide.explain || yourSide.explain),
      hasUkeireDiff: true,
    };
  }

  return null;
}

export const TableCoachPanel: React.FC<TableCoachPanelProps> = ({
  settings,
  coach,
  loading,
  contextKey,
  onExplainYaku,
  onSelectDiscard,
  onSelectKita,
  onSelectAnkan,
  onSelectCall,
  onSelectPass,
  onToggleOpenEvStats,
  actualPlayedTile,
  actualActionLabel,
  seatLabels = DEFAULT_SEAT_LABELS,
  isSanma = false,
  emptyMessage,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const isLight = settings.theme === 'light';

  // Stale-while-revalidate snapshot so the coach panel never collapses & jumps during turn changes
  const [retained, setRetained] = useState<{ coach: Coach4pAnalysis; contextKey: string } | null>(
    null,
  );
  useEffect(() => {
    if (coach) {
      setRetained({ coach, contextKey });
    } else if (!loading) {
      setRetained(null);
    }
  }, [coach, contextKey, loading]);

  const activeCoach = coach ?? (loading ? (retained?.coach ?? null) : null);
  const activeKey = coach ? contextKey : (retained?.contextKey ?? contextKey);
  const isStale = Boolean(!coach && activeCoach);

  const enriched = useMemo(
    () => (activeCoach ? buildEnrichedFromCoach(activeCoach) : null),
    [activeCoach],
  );

  const safetyByKind = useMemo(() => {
    const map = new Map<number, TileSafety>();
    if (activeCoach) {
      for (const ts of activeCoach.tile_safeties) {
        map.set(ts.tile_kind, ts);
      }
    }
    return map;
  }, [activeCoach]);

  const activeThreats = useMemo(
    () =>
      activeCoach?.threats.filter(
        (th) => th.is_riichi || th.open_melds_count > 0 || th.tenpai_prob >= 0.2,
      ) ?? [],
    [activeCoach],
  );

  const hasSeriousThreat = useMemo(
    () => Boolean(activeThreats.some((th) => th.is_riichi || th.tenpai_prob >= 0.35)),
    [activeThreats],
  );

  // Risk-adjusted open-hand rows (deducting immediate Bayesian deal-in cost under active threat)
  const adjustedOpenDiscards = useMemo(() => {
    if (!activeCoach || !activeCoach.is_open || activeCoach.open_discards.length === 0) return [];
    const applySafety = activeThreats.length > 0;
    const rows = activeCoach.open_discards.map((r) => {
      const loss = applySafety ? (safetyByKind.get(r.discard.kind)?.expected_loss ?? 0) : 0;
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
  }, [activeCoach, activeThreats.length, safetyByKind]);

  const moveComparison = useMemo(() => {
    if (!activeCoach || !actualPlayedTile) return null;
    return buildTableMoveComparison({
      coach: activeCoach,
      enriched,
      openDiscards: adjustedOpenDiscards,
      actualTile: actualPlayedTile,
      actualActionLabel,
      contextKey: activeKey,
    });
  }, [activeCoach, adjustedOpenDiscards, enriched, actualPlayedTile, actualActionLabel, activeKey]);

  const loadExplainAdapter = useCallback(
    async (action: ExplainActionKind, tile: Tile, forceDama: boolean | null) => {
      if (!onExplainYaku) {
        throw new Error('Explain handler unavailable');
      }
      return onExplainYaku(action, tile, forceDama, false);
    },
    [onExplainYaku],
  );

  const showOpenEv = Boolean(
    settings.showOpenEvStats !== false && enriched?.candidates.some((c) => c.cand.open_ev_computed),
  );
  const riichiBadgeLabel = activeCoach?.is_double_riichi_eligible
    ? t('mahjong:ev_double_riichi_badge')
    : t('mahjong:ev_riichi_badge');

  // Build unified sorted closed-hand rows (discards + Kita + Ankan) matching Solo DiscardTablePanel
  type ClosedRow =
    | {
        kind: 'discard';
        item: EnrichedDiscardCandidate;
        key: string;
        sortEv: number;
        hasEv: boolean;
      }
    | { kind: 'kita'; kita: KitaAnalysis; key: string; sortEv: number; hasEv: boolean }
    | { kind: 'ankan'; ankan: AnkanAnalysis; key: string; sortEv: number; hasEv: boolean };

  const closedRows = useMemo<ClosedRow[]>(() => {
    if (!enriched) return [];
    const rows: ClosedRow[] = [];
    for (const [idx, item] of enriched.candidates.entries()) {
      rows.push({
        kind: 'discard',
        item,
        key: `${tileKey(item.cand.discard)}-${idx}`,
        sortEv: item.effectiveEv,
        hasEv: item.cand.ev_computed,
      });
    }
    if (enriched.kitaCandidate) {
      rows.push({
        kind: 'kita',
        kita: enriched.kitaCandidate,
        key: 'kita-north',
        sortEv: enriched.kitaCandidate.expected_score,
        hasEv: enriched.kitaCandidate.ev_computed,
      });
    }
    for (const ak of enriched.ankanCandidates) {
      rows.push({
        kind: 'ankan',
        ankan: ak,
        key: `ankan-${ak.tile.kind}`,
        sortEv: ak.expected_score,
        hasEv: ak.ev_computed,
      });
    }
    rows.sort((a, b) => {
      if (a.hasEv !== b.hasEv) return a.hasEv ? -1 : 1;
      if (a.hasEv && Math.abs(b.sortEv - a.sortEv) > 1e-4) return b.sortEv - a.sortEv;
      return 0;
    });
    return rows;
  }, [enriched]);

  // Helper to build Riichi vs. Dama / Pure Dama stance comparison config for AvgWin / Tenpai popovers
  const buildStanceConfig = (
    item: EnrichedDiscardCandidate,
    metric: 'avg_win' | 'tenpai',
  ): StanceComparisonConfig | undefined => {
    const rd = item.riichiDecision;
    if (!rd || !onExplainYaku || !item.cand.ev_computed) return undefined;
    const tk = tileKey(item.cand.discard);
    const hasPure = hasPureDamaDivergence(rd);
    return {
      riichiLabel: riichiBadgeLabel,
      riichiValue: metric === 'avg_win' ? rd.riichi_avg_win_score : item.cand.tenpai_prob,
      damaValue: metric === 'avg_win' ? rd.dama_avg_win_score : item.cand.tenpai_prob,
      pureDamaValue: hasPure
        ? metric === 'avg_win'
          ? rd.pure_dama_avg_win_score
          : item.cand.tenpai_prob
        : undefined,
      riichiCacheKey: `${activeKey}|r|${tk}`,
      damaCacheKey: `${activeKey}|d|${tk}`,
      pureDamaCacheKey: hasPure ? `${activeKey}|pd|${tk}` : undefined,
      loadRiichi: () => onExplainYaku('discard', item.cand.discard, false, false),
      loadDama: () => onExplainYaku('discard', item.cand.discard, true, false),
      loadPureDama: hasPure
        ? () => onExplainYaku('discard', item.cand.discard, true, true)
        : undefined,
    };
  };

  // Detect any notable table-aware wait boost/discount for a quick informative badge
  const tablePatternNote = useMemo(() => {
    if (!activeCoach?.table_ron_weights) return null;
    const notes: string[] = [];
    if (activeCoach.seat_wind !== activeCoach.round_wind) {
      notes.push(t('mahjong:coach_table_jikaze_note'));
    }
    if (activeCoach.table_cutoff_bonus > 0.005) {
      notes.push(
        t('mahjong:coach_table_cutoff_note', {
          pct: (activeCoach.table_cutoff_bonus * 100).toFixed(1),
        }),
      );
    }
    if (activeThreats.length > 0) {
      notes.push(t('mahjong:coach_net_safety_ev_note'));
    }
    return notes.length > 0 ? notes.join(' · ') : null;
  }, [activeCoach, activeThreats.length, t]);

  const shantenLabel = (sh: number) => {
    if (sh < 0) return t('mahjong:shanten_complete');
    if (sh === 0) return t('mahjong:shanten_tenpai');
    return t('mahjong:shanten_n', { n: sh });
  };

  const renderSafetyCell = (kind: number) => {
    const s = safetyByKind.get(kind);
    if (!s) return <span className="opacity-40">—</span>;
    const pct = (s.deal_in_prob * 100).toFixed(1);
    const isAbsSafe = s.category === 'absolute_safe' || s.deal_in_prob <= 0.0005;
    const tagKey = activeThreats.length > 0 || isAbsSafe ? shortSafetyTagKey(s) : null;
    const reasonTip =
      s.reasons.length > 0
        ? `${s.reasons.join(' · ')} (${t('mahjong:coach_expected_loss_short', {
            pts: Math.round(s.expected_loss),
          })})`
        : t('mahjong:coach_expected_loss_short', { pts: Math.round(s.expected_loss) });
    return (
      <div className="flex flex-col items-end leading-tight" title={reasonTip}>
        <span
          className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${safetyBadgeClasses(
            s.category,
            isLight,
          )}`}
        >
          {isAbsSafe ? t('mahjong:safety_genbutsu_short') : `${pct}%`}
        </span>
        {tagKey && <span className="mt-0.5 text-[9px] font-semibold opacity-80">{t(tagKey)}</span>}
        {s.expected_loss >= 20 && (
          <span className="text-[9px] tabular-nums opacity-60">-{Math.round(s.expected_loss)}</span>
        )}
      </div>
    );
  };

  const renderCallLabel = (opt: CallOptionAnalysis) => {
    const kindLabel =
      opt.meld.kind === 'chi'
        ? t('mahjong:action_chi')
        : opt.meld.kind === 'pon'
          ? t('mahjong:action_pon')
          : t('mahjong:action_daiminkan');
    return kindLabel;
  };

  return (
    <div
      className={`space-y-3 transition-opacity ${isStale ? 'opacity-65' : ''}`}
      aria-busy={loading || undefined}
    >
      {/* Coach Header & Mode Chips */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="flex items-center gap-1.5 text-sm font-bold tracking-wide">
            <Sparkles className="h-4 w-4 text-amber-400" />
            <span>{t('mahjong:coach_title')}</span>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin opacity-65" />}
          </h3>
          {activeCoach && (
            <>
              <span
                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                  activeCoach.shanten === 0
                    ? isLight
                      ? 'border-amber-500/60 bg-amber-100 text-amber-950'
                      : 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                    : isLight
                      ? 'border-slate-300 bg-slate-100 text-slate-800'
                      : 'border-white/15 bg-white/10 text-white/85'
                }`}
              >
                {shantenLabel(activeCoach.shanten)}
              </span>
              {activeCoach.is_open && (
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                    isLight
                      ? 'border-teal-500/50 bg-teal-100 text-teal-900'
                      : 'border-teal-400/50 bg-teal-500/20 text-teal-200'
                  }`}
                >
                  {t('mahjong:coach_open_hand_badge')}
                </span>
              )}
              {isSanma && activeCoach.kita_dora > 0 && (
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                    isLight
                      ? 'border-cyan-500/50 bg-cyan-100 text-cyan-900'
                      : 'border-cyan-400/50 bg-cyan-500/20 text-cyan-200'
                  }`}
                >
                  {t('mahjong:kita_dora_count', { count: activeCoach.kita_dora })}
                </span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!activeCoach?.is_open &&
            onToggleOpenEvStats &&
            enriched?.candidates.some((c) => c.cand.open_ev_computed) && (
              <button
                type="button"
                aria-pressed={settings.showOpenEvStats !== false}
                onClick={onToggleOpenEvStats}
                title={t('mahjong:open_ev_toggle_tooltip')}
                className={`cursor-pointer rounded-lg border px-2 py-0.5 text-[10px] font-bold transition ${
                  settings.showOpenEvStats !== false
                    ? isLight
                      ? 'border-teal-600/50 bg-teal-100 text-teal-900'
                      : 'border-teal-400/55 bg-teal-500/20 text-teal-200'
                    : 'futari-btn-secondary opacity-75'
                }`}
              >
                {t('mahjong:open_ev_toggle_label')}
              </button>
            )}
          {activeCoach && (
            <span
              title={tablePatternNote ?? t('mahjong:coach_table_aware_tooltip')}
              className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                isLight
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-900'
                  : 'border-indigo-400/35 bg-indigo-500/15 text-indigo-200'
              }`}
            >
              {t('mahjong:coach_table_aware_badge')}
            </span>
          )}
        </div>
      </div>

      {!activeCoach && (
        <p className="rounded-lg border border-white/10 bg-black/10 p-3 text-xs opacity-75">
          {loading
            ? t('mahjong:coach_computing')
            : (emptyMessage ?? t('mahjong:coach_waiting_turn'))}
        </p>
      )}

      {activeCoach && (
        <>
          {/* Table-aware EV live context note */}
          {tablePatternNote && <div className="text-[11px] opacity-75">{tablePatternNote}</div>}

          {/* Opponent Threat Pills */}
          {activeThreats.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {activeThreats.map((th) => (
                <span
                  key={th.seat}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                    th.is_riichi
                      ? isLight
                        ? 'border-rose-400 bg-rose-100 text-rose-900'
                        : 'border-rose-400/55 bg-rose-500/20 text-rose-200'
                      : isLight
                        ? 'border-amber-400 bg-amber-100 text-amber-950'
                        : 'border-amber-400/45 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>{seatLabels[th.seat] ?? `P${th.seat + 1}`}</span>
                  {th.is_riichi ? (
                    <span>{t('mahjong:ev_riichi_badge')}</span>
                  ) : (
                    <span>
                      {t('mahjong:coach_open_melds_short', { count: th.open_melds_count })}
                    </span>
                  )}
                  <span className="tabular-nums opacity-85">
                    {Math.round(th.tenpai_prob * 100)}% · ~{Math.round(th.expected_win_cost)}
                  </span>
                </span>
              ))}
            </div>
          )}

          {/* Push / Fold Verdict Banner */}
          {activeCoach.push_fold && hasSeriousThreat && (
            <div
              className={`rounded-xl border p-2.5 text-xs ${
                activeCoach.push_fold.verdict === 'fold'
                  ? isLight
                    ? 'border-sky-400 bg-sky-50 text-sky-950'
                    : 'border-sky-400/45 bg-sky-500/15 text-sky-100'
                  : activeCoach.push_fold.verdict === 'push'
                    ? isLight
                      ? 'border-rose-400 bg-rose-50 text-rose-950'
                      : 'border-rose-400/45 bg-rose-500/15 text-rose-100'
                    : isLight
                      ? 'border-amber-400 bg-amber-50 text-amber-950'
                      : 'border-amber-400/45 bg-amber-500/15 text-amber-100'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-bold">
                  {activeCoach.push_fold.verdict === 'fold' ? (
                    <Shield className="h-4 w-4" />
                  ) : (
                    <Flame className="h-4 w-4" />
                  )}
                  <span>
                    {activeCoach.push_fold.verdict === 'fold'
                      ? t('mahjong:coach_verdict_fold')
                      : activeCoach.push_fold.verdict === 'push'
                        ? t('mahjong:coach_verdict_push')
                        : t('mahjong:coach_verdict_borderline')}
                  </span>
                  <span className="tabular-nums font-mono opacity-85">
                    ({activeCoach.push_fold.ev_diff >= 0 ? '+' : ''}
                    {Math.round(activeCoach.push_fold.ev_diff)} EV)
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                  {(() => {
                    const pushSafety = safetyByKind.get(activeCoach.push_fold.best_push_discard);
                    const foldSafety = safetyByKind.get(activeCoach.push_fold.best_fold_discard);
                    const pushTag = pushSafety ? shortSafetyTagKey(pushSafety) : null;
                    const foldTag = foldSafety ? shortSafetyTagKey(foldSafety) : null;
                    return (
                      <>
                        <span className="inline-flex items-center gap-1">
                          <span className="opacity-75">{t('mahjong:coach_push_tile')}:</span>
                          <TileView
                            tile={{ kind: activeCoach.push_fold.best_push_discard, is_red: false }}
                            size="xs"
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                            indicesMode={settings.tileIndices}
                            colorblindMarkers={settings.colorblindMarkers}
                          />
                          {pushTag && (
                            <span className="text-[10px] font-semibold opacity-80">
                              {t(pushTag)}
                            </span>
                          )}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="opacity-75">{t('mahjong:coach_fold_tile')}:</span>
                          <TileView
                            tile={{ kind: activeCoach.push_fold.best_fold_discard, is_red: false }}
                            size="xs"
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                            indicesMode={settings.tileIndices}
                            colorblindMarkers={settings.colorblindMarkers}
                          />
                          {foldTag && (
                            <span className="text-[10px] font-semibold opacity-80">
                              {t(foldTag)}
                            </span>
                          )}
                        </span>
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          )}

          {/* Call vs. Pass Judgment Card */}
          {activeCoach.call_decision && (
            <div
              className={`rounded-xl border p-2.5 text-xs ${
                isLight
                  ? 'border-teal-400/70 bg-teal-50/80 text-teal-950'
                  : 'border-teal-400/40 bg-teal-500/10 text-teal-100'
              }`}
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-bold">{t('mahjong:coach_call_judgment')}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                      activeCoach.call_decision.recommend_call
                        ? isLight
                          ? 'bg-emerald-200 text-emerald-950'
                          : 'bg-emerald-500/30 text-emerald-200'
                        : isLight
                          ? 'bg-slate-200 text-slate-900'
                          : 'bg-white/15 text-white/90'
                    }`}
                  >
                    {activeCoach.call_decision.recommend_call
                      ? t('mahjong:coach_recommend_call')
                      : t('mahjong:coach_recommend_pass')}
                  </span>
                </div>
                <span className="tabular-nums text-[11px] opacity-85">
                  {t('mahjong:action_pass')}: {Math.round(activeCoach.call_decision.pass_ev)} EV (
                  {(activeCoach.call_decision.pass_win_prob * 100).toFixed(1)}% ·{' '}
                  {Math.round(activeCoach.call_decision.pass_avg_win_score)})
                </span>
              </div>

              <div className="space-y-1.5">
                {activeCoach.call_decision.options.map((opt, idx) => {
                  const isBest = idx === activeCoach.call_decision?.best_option_index;
                  const meldTiles = calledMeldToTiles(opt.meld);
                  const rowContent = (
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2 py-1.5 transition ${
                        isBest
                          ? isLight
                            ? 'border-emerald-500/70 bg-emerald-100/80'
                            : 'border-emerald-400/60 bg-emerald-500/20'
                          : isLight
                            ? 'border-slate-300/80 bg-white/80'
                            : 'border-white/10 bg-black/20'
                      } ${onSelectCall ? 'cursor-pointer hover:brightness-110' : ''}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold">{renderCallLabel(opt)}</span>
                        <span className="inline-flex items-center gap-0.5">
                          {meldTiles.map((mt, mi) => (
                            <TileView
                              key={mi}
                              tile={mt}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ))}
                        </span>
                        {opt.discard && (
                          <span className="inline-flex items-center gap-1 text-[10px] opacity-80">
                            →
                            <TileView
                              tile={opt.discard}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] tabular-nums">
                        <span className="font-bold">{Math.round(opt.net_ev)} EV</span>
                        <span
                          className={
                            opt.ev_diff_vs_pass >= 0
                              ? isLight
                                ? 'font-bold text-emerald-800'
                                : 'font-bold text-emerald-300'
                              : isLight
                                ? 'text-rose-700'
                                : 'text-rose-300'
                          }
                        >
                          ({opt.ev_diff_vs_pass >= 0 ? '+' : ''}
                          {Math.round(opt.ev_diff_vs_pass)})
                        </span>
                        <span className="opacity-80">{(opt.win_prob * 100).toFixed(1)}%</span>
                        <span className="opacity-80">{Math.round(opt.avg_win_score)}</span>
                      </div>
                    </div>
                  );
                  return onSelectCall ? (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => onSelectCall(opt)}
                      className="block w-full text-left"
                    >
                      {rowContent}
                    </button>
                  ) : (
                    <div key={idx}>{rowContent}</div>
                  );
                })}
                {onSelectPass && (
                  <button
                    type="button"
                    onClick={onSelectPass}
                    className="futari-btn-secondary w-full py-1 text-center text-[11px] font-semibold"
                  >
                    {t('mahjong:action_pass')} ({Math.round(activeCoach.call_decision.pass_ev)} EV)
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Log Review Non-Optimal Divergence Pill (`MoveComparisonPopover`) */}
          {moveComparison && onExplainYaku && (
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-xs ${
                isLight
                  ? 'border-rose-300 bg-rose-50/90 text-rose-950'
                  : 'border-rose-400/40 bg-rose-500/10 text-rose-100'
              }`}
            >
              <span className="text-[11px] font-semibold opacity-90">
                {t('mahjong:coach_move_divergence_label')}
              </span>
              <MoveComparisonPopover
                comparison={moveComparison}
                loadExplain={loadExplainAdapter}
                remainingByKind={activeCoach.remaining_by_kind}
                riichiLabel={riichiBadgeLabel}
                theme={settings.theme}
                tileSet={settings.tileSet}
                indicesMode={settings.tileIndices}
                colorblindMarkers={settings.colorblindMarkers}
              />
            </div>
          )}

          {/* Closed-Hand Full Solo-Parity EV + Safety Table */}
          {!activeCoach.is_open && closedRows.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-white/10">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr
                    className={`border-b text-[10px] uppercase tracking-wider ${
                      isLight
                        ? 'border-slate-300 bg-slate-100/90 text-slate-700'
                        : 'border-white/10 bg-black/25 text-white/70'
                    }`}
                  >
                    <th className="px-2 py-1.5">{t('mahjong:col_discard')}</th>
                    <th className="px-1.5 py-1.5 text-center">{t('mahjong:col_grade')}</th>
                    <th className="px-1.5 py-1.5 text-right">
                      {showOpenEv ? t('mahjong:col_ev_open') : t('mahjong:col_ev')}
                    </th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_win_prob')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_tenpai_prob')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_avg_score')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_deal_in')}</th>
                    <th className="px-2 py-1.5 text-right">{t('mahjong:col_ukeire')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {closedRows.map((row) => {
                    if (row.kind === 'kita') {
                      const k = row.kita;
                      const northTile: Tile = { kind: TILE_NORTH, is_red: false };
                      const isPlayed = Boolean(actualActionLabel?.toLowerCase().startsWith('kita'));
                      return (
                        <tr
                          key={row.key}
                          className={`${
                            isPlayed
                              ? isLight
                                ? 'bg-amber-100/70'
                                : 'bg-amber-500/15'
                              : isLight
                                ? 'hover:bg-slate-100/80'
                                : 'hover:bg-white/5'
                          }`}
                        >
                          <td className="px-2 py-1.5">
                            <button
                              type="button"
                              disabled={!onSelectKita}
                              onClick={() => onSelectKita?.()}
                              className={`inline-flex items-center gap-1 ${
                                onSelectKita ? 'cursor-pointer' : 'cursor-default'
                              }`}
                            >
                              <TileView
                                tile={northTile}
                                size="xs"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                              <span
                                className={`rounded border px-1 py-0.5 text-[9px] font-bold ${
                                  isLight
                                    ? 'border-cyan-500/60 bg-cyan-100 text-cyan-950'
                                    : 'border-cyan-400/50 bg-cyan-500/20 text-cyan-200'
                                }`}
                              >
                                {t('mahjong:action_kita')}
                              </span>
                              {isPlayed && (
                                <span className="rounded bg-amber-400/30 px-1 text-[9px] font-bold">
                                  {t('mahjong:coach_played_badge')}
                                </span>
                              )}
                            </button>
                          </td>
                          <td className="px-1.5 py-1.5 text-center">
                            <span
                              className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-bold ${gradeBadgeClasses(
                                k.grade,
                                isLight,
                              )}`}
                            >
                              {GRADE_SYMBOLS[k.grade]}
                            </span>
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {k.ev_computed ? (
                              <div>
                                <div className="font-bold">
                                  {Math.round(k.expected_score).toLocaleString()}
                                </div>
                                {k.ev_loss >= 1 && (
                                  <div className="text-[10px] opacity-65">
                                    -{Math.round(k.ev_loss)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {k.ev_computed ? `${(k.win_prob * 100).toFixed(1)}%` : '—'}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {k.ev_computed && onExplainYaku ? (
                              <TenpaiWaitPopover
                                tenpaiProb={k.tenpai_prob}
                                action="kita"
                                tile={northTile}
                                cacheKey={`${activeKey}|kita`}
                                loadBreakdown={() => onExplainYaku('kita', northTile, null, false)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : k.ev_computed ? (
                              `${(k.tenpai_prob * 100).toFixed(1)}%`
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {k.ev_computed && onExplainYaku ? (
                              <AvgWinPopover
                                avgWinScore={k.avg_win_score}
                                action="kita"
                                tile={northTile}
                                cacheKey={`${activeKey}|kita`}
                                loadBreakdown={() => onExplainYaku('kita', northTile, null, false)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : k.ev_computed ? (
                              Math.round(k.avg_win_score).toLocaleString()
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right">
                            {renderSafetyCell(TILE_NORTH)}
                          </td>
                          <td className="px-2 py-1.5 text-right text-[10px] opacity-60">
                            {t('mahjong:kita_dora_short')}
                          </td>
                        </tr>
                      );
                    }

                    if (row.kind === 'ankan') {
                      const ak = row.ankan;
                      const isPlayed = Boolean(
                        actualActionLabel?.toLowerCase().startsWith('ankan') &&
                        actualPlayedTile?.kind === ak.tile.kind,
                      );
                      return (
                        <tr
                          key={row.key}
                          className={`${
                            isPlayed
                              ? isLight
                                ? 'bg-amber-100/70'
                                : 'bg-amber-500/15'
                              : isLight
                                ? 'hover:bg-slate-100/80'
                                : 'hover:bg-white/5'
                          }`}
                        >
                          <td className="px-2 py-1.5">
                            <button
                              type="button"
                              disabled={!onSelectAnkan}
                              onClick={() => onSelectAnkan?.(ak.tile.kind)}
                              className={`inline-flex items-center gap-1 ${
                                onSelectAnkan ? 'cursor-pointer' : 'cursor-default'
                              }`}
                            >
                              <TileView
                                tile={ak.tile}
                                size="xs"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                              <span
                                className={`rounded border px-1 py-0.5 text-[9px] font-bold ${
                                  isLight
                                    ? 'border-purple-500/60 bg-purple-100 text-purple-950'
                                    : 'border-purple-400/50 bg-purple-500/20 text-purple-200'
                                }`}
                              >
                                {t('mahjong:action_ankan')}
                              </span>
                            </button>
                          </td>
                          <td className="px-1.5 py-1.5 text-center">
                            <span
                              className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-bold ${gradeBadgeClasses(
                                ak.grade,
                                isLight,
                              )}`}
                            >
                              {GRADE_SYMBOLS[ak.grade]}
                            </span>
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {ak.ev_computed ? (
                              <div>
                                <div className="font-bold">
                                  {Math.round(ak.expected_score).toLocaleString()}
                                </div>
                                {ak.ev_loss >= 1 && (
                                  <div className="text-[10px] opacity-65">
                                    -{Math.round(ak.ev_loss)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {ak.ev_computed ? `${(ak.win_prob * 100).toFixed(1)}%` : '—'}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {ak.ev_computed && onExplainYaku ? (
                              <TenpaiWaitPopover
                                tenpaiProb={ak.tenpai_prob}
                                action="ankan"
                                tile={ak.tile}
                                cacheKey={`${activeKey}|ankan|${ak.tile.kind}`}
                                loadBreakdown={() => onExplainYaku('ankan', ak.tile, null, false)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : ak.ev_computed ? (
                              `${(ak.tenpai_prob * 100).toFixed(1)}%`
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                            {ak.ev_computed && onExplainYaku ? (
                              <AvgWinPopover
                                avgWinScore={ak.avg_win_score}
                                action="ankan"
                                tile={ak.tile}
                                cacheKey={`${activeKey}|ankan|${ak.tile.kind}`}
                                loadBreakdown={() => onExplainYaku('ankan', ak.tile, null, false)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : ak.ev_computed ? (
                              Math.round(ak.avg_win_score).toLocaleString()
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 text-right">
                            <span className="text-[10px] opacity-60">0.0%</span>
                          </td>
                          <td className="px-2 py-1.5 text-right text-[10px] opacity-60">+Kan</td>
                        </tr>
                      );
                    }

                    // Normal discard row
                    const { item } = row;
                    const c = item.cand;
                    const rd = item.riichiDecision;
                    const avgStanceConfig = buildStanceConfig(item, 'avg_win');
                    const tenpaiStanceConfig = buildStanceConfig(item, 'tenpai');
                    const furRisk = classifyFuritenRisk(c);
                    const isPlayed = Boolean(
                      actualPlayedTile &&
                      !actualActionLabel?.toLowerCase().startsWith('kita') &&
                      !actualActionLabel?.toLowerCase().startsWith('ankan') &&
                      actualPlayedTile.kind === c.discard.kind &&
                      actualPlayedTile.is_red === c.discard.is_red,
                    );
                    const isBestRow =
                      c.ev_computed && item.effectiveEvLoss < 1.0 && !enriched?.bestIsKita;
                    const explainCacheKey = `${activeKey}|d|${tileKey(c.discard)}|${
                      item.recommendedAction
                    }`;
                    const explainForceDama =
                      item.recommendedAction === 'riichi'
                        ? false
                        : item.recommendedAction === 'dama'
                          ? true
                          : null;

                    return (
                      <tr
                        key={row.key}
                        className={`${
                          isPlayed
                            ? isLight
                              ? 'bg-amber-100/80'
                              : 'bg-amber-500/15'
                            : isBestRow
                              ? isLight
                                ? 'bg-emerald-50/80'
                                : 'bg-emerald-500/10'
                              : isLight
                                ? 'hover:bg-slate-100/80'
                                : 'hover:bg-white/5'
                        }`}
                      >
                        {/* Discard Tile + Riichi/Dama + Played badges */}
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={!onSelectDiscard}
                              onClick={() =>
                                onSelectDiscard?.(c.discard, item.recommendedAction === 'riichi')
                              }
                              title={kindToMpsz(c.discard.kind, c.discard.is_red)}
                              className={`inline-flex items-center gap-1 ${
                                onSelectDiscard ? 'cursor-pointer' : 'cursor-default'
                              }`}
                            >
                              <TileView
                                tile={c.discard}
                                size="xs"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            </button>
                            <div className="flex flex-col gap-0.5">
                              {rd && (
                                <span
                                  className={`rounded border px-1 py-0.5 text-[9px] font-bold leading-none ${
                                    rd.recommend_riichi
                                      ? isLight
                                        ? 'border-rose-400 bg-rose-100 text-rose-900'
                                        : 'border-rose-400/55 bg-rose-500/20 text-rose-200'
                                      : isLight
                                        ? 'border-sky-400 bg-sky-100 text-sky-900'
                                        : 'border-sky-400/55 bg-sky-500/20 text-sky-200'
                                  }`}
                                >
                                  {rd.recommend_riichi
                                    ? riichiBadgeLabel
                                    : t('mahjong:ev_dama_badge')}
                                </span>
                              )}
                              {hasSeriousThreat &&
                                activeCoach.push_fold?.verdict === 'fold' &&
                                activeCoach.push_fold.best_fold_discard === c.discard.kind && (
                                  <span
                                    className={`rounded border px-1 py-0.5 text-[9px] font-bold leading-none ${
                                      isLight
                                        ? 'border-sky-500/60 bg-sky-100 text-sky-950'
                                        : 'border-sky-400/60 bg-sky-500/25 text-sky-200'
                                    }`}
                                  >
                                    {t('mahjong:coach_fold_tile')}
                                  </span>
                                )}
                              {isPlayed && (
                                <span
                                  className={`rounded px-1 py-0.5 text-[9px] font-bold leading-none ${
                                    isLight
                                      ? 'bg-amber-200 text-amber-950'
                                      : 'bg-amber-400/30 text-amber-200'
                                  }`}
                                >
                                  {t('mahjong:coach_played_badge')}
                                </span>
                              )}
                            </div>
                          </div>
                        </td>

                        {/* Grade + Furiten badge */}
                        <td className="px-1.5 py-1.5 text-center">
                          <div className="inline-flex flex-col items-center gap-0.5">
                            <span
                              className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-bold leading-none ${gradeBadgeClasses(
                                item.effectiveGrade,
                                isLight,
                              )}`}
                            >
                              {GRADE_SYMBOLS[item.effectiveGrade]}
                            </span>
                            {furRisk && (
                              <span
                                title={
                                  c.is_furiten
                                    ? t('mahjong:furiten_guaranteed_tooltip')
                                    : t('mahjong:furiten_likely_tooltip', {
                                        pct: Math.round((c.furiten_prob ?? 0) * 100),
                                      })
                                }
                                className={`rounded px-1 text-[9px] font-bold leading-tight ${
                                  c.is_furiten
                                    ? isLight
                                      ? 'bg-rose-200 text-rose-950'
                                      : 'bg-rose-500/35 text-rose-200'
                                    : isLight
                                      ? 'bg-amber-200 text-amber-950'
                                      : 'bg-amber-500/30 text-amber-200'
                                }`}
                              >
                                F
                              </span>
                            )}
                          </div>
                        </td>

                        {/* EV (+ Riichi/Dama split + Open EV + EV Loss) */}
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {c.ev_computed ? (
                            <div className="leading-tight">
                              <div className="font-bold">
                                {Math.round(item.effectiveEv).toLocaleString()}
                              </div>
                              {rd && (
                                <div className="text-[9px] opacity-75">
                                  {rd.recommend_riichi
                                    ? `${t('mahjong:ev_dama_badge')}: ${Math.round(rd.dama_ev).toLocaleString()}`
                                    : `${t('mahjong:ev_riichi_badge')}: ${Math.round(rd.riichi_ev).toLocaleString()}`}
                                </div>
                              )}
                              {showOpenEv && c.open_ev_computed && (
                                <div
                                  className={`text-[9px] ${
                                    isLight ? 'text-teal-800' : 'text-teal-300'
                                  }`}
                                >
                                  ({Math.round(c.open_expected_score ?? 0).toLocaleString()})
                                </div>
                              )}
                              {item.effectiveEvLoss >= 1 && (
                                <div className="text-[9px] opacity-60">
                                  -{Math.round(item.effectiveEvLoss)}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>

                        {/* Win % */}
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {c.ev_computed ? (
                            <div className="leading-tight">
                              <div>{(item.effectiveWinProb * 100).toFixed(1)}%</div>
                              {showOpenEv && c.open_ev_computed && (
                                <div
                                  className={`text-[9px] ${
                                    isLight ? 'text-teal-800' : 'text-teal-300'
                                  }`}
                                >
                                  ({((c.open_win_prob ?? 0) * 100).toFixed(1)}%)
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>

                        {/* Tenpai % (interactive TenpaiWaitPopover) */}
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {c.ev_computed && onExplainYaku ? (
                            <TenpaiWaitPopover
                              tenpaiProb={c.tenpai_prob}
                              action="discard"
                              tile={c.discard}
                              cacheKey={explainCacheKey}
                              loadBreakdown={() =>
                                onExplainYaku('discard', c.discard, explainForceDama, false)
                              }
                              stanceComparison={tenpaiStanceConfig}
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ) : c.ev_computed ? (
                            `${(c.tenpai_prob * 100).toFixed(1)}%`
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>

                        {/* Avg Win (interactive AvgWinPopover) */}
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {c.ev_computed && onExplainYaku ? (
                            <AvgWinPopover
                              avgWinScore={item.effectiveAvgWinScore}
                              action="discard"
                              tile={c.discard}
                              cacheKey={explainCacheKey}
                              loadBreakdown={() =>
                                onExplainYaku('discard', c.discard, explainForceDama, false)
                              }
                              stanceComparison={avgStanceConfig}
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ) : c.ev_computed ? (
                            Math.round(item.effectiveAvgWinScore).toLocaleString()
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>

                        {/* Deal-In % (Houou Bayesian Safety) */}
                        <td className="px-1.5 py-1.5 text-right">
                          {renderSafetyCell(c.discard.kind)}
                        </td>

                        {/* Ukeire (interactive UkeirePopover) */}
                        <td className="px-2 py-1.5 text-right">
                          <UkeirePopover
                            discard={c.discard}
                            shantenAfter={c.shanten}
                            ukeireCount={c.ukeire_count}
                            ukeireTiles={c.ukeire_tiles}
                            isFuriten={c.is_furiten}
                            remainingByKind={activeCoach.remaining_by_kind}
                            maxInline={4}
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                            indicesMode={settings.tileIndices}
                            colorblindMarkers={settings.colorblindMarkers}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Open-Hand Full EV + Safety + Ukeire Table */}
          {activeCoach.is_open && adjustedOpenDiscards.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-white/10">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr
                    className={`border-b text-[10px] uppercase tracking-wider ${
                      isLight
                        ? 'border-slate-300 bg-slate-100/90 text-slate-700'
                        : 'border-white/10 bg-black/25 text-white/70'
                    }`}
                  >
                    <th className="px-2 py-1.5">{t('mahjong:col_discard')}</th>
                    <th className="px-1.5 py-1.5 text-center">{t('mahjong:col_grade')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_ev')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_win_prob')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_tenpai_prob')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_avg_score')}</th>
                    <th className="px-1.5 py-1.5 text-right">{t('mahjong:col_deal_in')}</th>
                    <th className="px-2 py-1.5 text-right">{t('mahjong:col_ukeire')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {adjustedOpenDiscards.map((row, idx) => {
                    const isPlayed = Boolean(
                      actualPlayedTile &&
                      actualPlayedTile.kind === row.discard.kind &&
                      actualPlayedTile.is_red === row.discard.is_red,
                    );
                    const isBest = idx === 0 && row.ev_computed;
                    const explainCacheKey = `${activeKey}|open|${tileKey(row.discard)}`;
                    return (
                      <tr
                        key={`${tileKey(row.discard)}-${idx}`}
                        className={`${
                          isPlayed
                            ? isLight
                              ? 'bg-amber-100/80'
                              : 'bg-amber-500/15'
                            : isBest
                              ? isLight
                                ? 'bg-emerald-50/80'
                                : 'bg-emerald-500/10'
                              : isLight
                                ? 'hover:bg-slate-100/80'
                                : 'hover:bg-white/5'
                        }`}
                      >
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={!onSelectDiscard}
                              onClick={() => onSelectDiscard?.(row.discard, false)}
                              className={onSelectDiscard ? 'cursor-pointer' : 'cursor-default'}
                            >
                              <TileView
                                tile={row.discard}
                                size="xs"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            </button>
                            {isPlayed && (
                              <span
                                className={`rounded px-1 py-0.5 text-[9px] font-bold ${
                                  isLight
                                    ? 'bg-amber-200 text-amber-950'
                                    : 'bg-amber-400/30 text-amber-200'
                                }`}
                              >
                                {t('mahjong:coach_played_badge')}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-1.5 py-1.5 text-center">
                          <div className="inline-flex flex-col items-center gap-0.5">
                            <span
                              className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-bold leading-none ${gradeBadgeClasses(
                                row.grade,
                                isLight,
                              )}`}
                            >
                              {GRADE_SYMBOLS[row.grade]}
                            </span>
                            {row.is_furiten && (
                              <span
                                title={t('mahjong:furiten_guaranteed_tooltip')}
                                className={`rounded px-1 text-[9px] font-bold ${
                                  isLight
                                    ? 'bg-rose-200 text-rose-950'
                                    : 'bg-rose-500/35 text-rose-200'
                                }`}
                              >
                                F
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {row.ev_computed ? (
                            <div className="leading-tight">
                              <div className="font-bold">
                                {Math.round(row.expected_score).toLocaleString()}
                              </div>
                              {row.ev_loss >= 1 && (
                                <div className="text-[9px] opacity-60">
                                  -{Math.round(row.ev_loss)}
                                </div>
                              )}
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {row.ev_computed ? `${(row.win_prob * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {row.ev_computed && row.shanten === 0 && onExplainYaku ? (
                            <TenpaiWaitPopover
                              tenpaiProb={row.tenpai_prob}
                              action="discard"
                              tile={row.discard}
                              cacheKey={explainCacheKey}
                              loadBreakdown={() =>
                                onExplainYaku('discard', row.discard, null, false)
                              }
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ) : row.ev_computed ? (
                            `${(row.tenpai_prob * 100).toFixed(1)}%`
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-1.5 py-1.5 text-right font-mono tabular-nums">
                          {row.ev_computed && row.shanten === 0 && onExplainYaku ? (
                            <AvgWinPopover
                              avgWinScore={row.avg_win_score}
                              action="discard"
                              tile={row.discard}
                              cacheKey={explainCacheKey}
                              loadBreakdown={() =>
                                onExplainYaku('discard', row.discard, null, false)
                              }
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ) : row.ev_computed ? (
                            Math.round(row.avg_win_score).toLocaleString()
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-1.5 py-1.5 text-right">
                          {renderSafetyCell(row.discard.kind)}
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          <UkeirePopover
                            discard={row.discard}
                            shantenAfter={row.shanten}
                            ukeireCount={row.ukeire_count}
                            ukeireTiles={row.ukeire_tiles.map((u) => u.kind)}
                            isFuriten={row.is_furiten}
                            remainingByKind={activeCoach.remaining_by_kind}
                            maxInline={4}
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                            indicesMode={settings.tileIndices}
                            colorblindMarkers={settings.colorblindMarkers}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Fallback Safety Grid (when e.g. under Riichi or in a Call Window with no discard rows) */}
          {closedRows.length === 0 &&
            activeCoach.open_discards.length === 0 &&
            !activeCoach.call_decision &&
            activeCoach.tile_safeties.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-semibold opacity-75">
                  {t('mahjong:coach_hand_safety_title')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {activeCoach.tile_safeties.map((ts) => (
                    <div
                      key={ts.tile_kind}
                      className="flex items-center gap-1 rounded-lg border border-white/10 bg-black/15 px-1.5 py-1"
                    >
                      <TileView
                        tile={{ kind: ts.tile_kind, is_red: false }}
                        size="xs"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                      {renderSafetyCell(ts.tile_kind)}
                    </div>
                  ))}
                </div>
              </div>
            )}
        </>
      )}
    </div>
  );
};
