import { describe, expect, it } from 'vitest';
import type {
  DiscardAnalysis,
  DiscardYakuBreakdown,
  RiichiDecisionResult,
  Tile,
  TurnLogEntry,
} from '../engine/types';
import type { EnrichedDiscardCandidate } from '../engine/riichiAnalysis';
import {
  buildReviewMoveComparison,
  formatSignedCount,
  formatSignedPct,
  formatSignedPts,
  mergeUkeireDiff,
  mergeWaitsComparison,
  mergeYakuComparison,
} from '../components/moveComparisonUtils';

const tile = (kind: number, is_red = false): Tile => ({ kind, is_red });

function makeCand(
  discard: Tile,
  overrides: Partial<DiscardAnalysis> = {},
  rd: RiichiDecisionResult | null = null,
): EnrichedDiscardCandidate {
  const cand: DiscardAnalysis = {
    discard,
    shanten: 1,
    ukeire_count: 16,
    ukeire_tiles: [0, 1, 2, 3],
    ev_computed: true,
    expected_score: 2000,
    win_prob: 0.3,
    tenpai_prob: 0.6,
    avg_win_score: 6667,
    ev_loss: 0,
    grade: 'optimal',
    ...overrides,
  };
  return {
    cand,
    riichiDecision: rd,
    effectiveEv: cand.expected_score,
    effectiveWinProb: cand.win_prob,
    effectiveAvgWinScore: cand.avg_win_score,
    effectiveEvLoss: cand.ev_loss,
    effectiveGrade: cand.grade,
    recommendedAction: rd ? (rd.recommend_riichi ? 'riichi' : 'dama') : 'discard',
  };
}

function makeTurnEntry(overrides: Partial<TurnLogEntry> = {}): TurnLogEntry {
  return {
    turn: 5,
    hand13: [],
    drawn: tile(0),
    discards_before: [],
    chosen_discard: tile(9),
    declared_riichi: false,
    was_riichi_locked: false,
    shanten_before: 1,
    shanten_after: 1,
    ev_computed: true,
    chosen_ev: 1700,
    best_ev: 2000,
    best_discard: tile(0),
    ev_loss: 300,
    grade: 'fair',
    ...overrides,
  };
}

describe('moveComparisonUtils', () => {
  it('returns null when chosen move is optimal', () => {
    const best = makeCand(tile(0));
    const res = buildReviewMoveComparison({
      entry: makeTurnEntry({ chosen_discard: tile(0), ev_loss: 0, grade: 'optimal' }),
      chosenIsOptimal: true,
      reviewExplainContextKey: 'ctx',
      bestAction: 'discard',
      bestTile: tile(0),
      bestIsKita: false,
      bestAnkan: null,
      bestCandidate: best,
      chosenAction: 'discard',
      chosenCandidate: best,
      kitaCandidate: null,
      ankanCandidates: [],
    });
    expect(res).toBeNull();
  });

  it('computes Your Move minus Optimal deltas and shared cache keys for two discards', () => {
    const best = makeCand(tile(0), {
      expected_score: 2180,
      win_prob: 0.324,
      tenpai_prob: 0.65,
      avg_win_score: 6728,
      ukeire_count: 20,
      ukeire_tiles: [1, 2, 3, 4],
    });
    const yours = makeCand(tile(9), {
      expected_score: 2000,
      win_prob: 0.28,
      tenpai_prob: 0.61,
      avg_win_score: 7143,
      ukeire_count: 16,
      ukeire_tiles: [2, 3, 5],
      ev_loss: 180,
      grade: 'good',
    });

    const comp = buildReviewMoveComparison({
      entry: makeTurnEntry({ chosen_discard: tile(9) }),
      chosenIsOptimal: false,
      reviewExplainContextKey: 'rev:1',
      bestAction: 'discard',
      bestTile: tile(0),
      bestIsKita: false,
      bestAnkan: null,
      bestCandidate: best,
      chosenAction: 'discard',
      chosenCandidate: yours,
      kitaCandidate: null,
      ankanCandidates: [],
    });

    expect(comp).not.toBeNull();
    expect(comp!.deltas.evDiff).toBeCloseTo(-180, 5);
    expect(comp!.deltas.winProbDiff).toBeCloseTo(-0.044, 5);
    expect(comp!.deltas.tenpaiProbDiff).toBeCloseTo(-0.04, 5);
    expect(comp!.deltas.avgWinDiff).toBeCloseTo(415, 5);
    expect(comp!.deltas.ukeireDiff).toBe(-4);
    expect(comp!.deltas.shantenMismatch).toBe(false);
    expect(comp!.optimal.explain?.cacheKey).toBe('rev:1:discard:0:auto');
    expect(comp!.yours.explain?.cacheKey).toBe('rev:1:discard:9:auto');
    expect(comp!.hasBreakdownCharts).toBe(true);
    expect(comp!.hasUkeireDiff).toBe(true);
  });

  it('uses Riichi vs. Dama stance metrics and cache keys for same-tile stance mismatch', () => {
    const rd: RiichiDecisionResult = {
      is_tenpai: true,
      riichi_ev: 3400,
      riichi_win_prob: 0.42,
      riichi_avg_win_score: 8800,
      dama_ev: 2800,
      dama_win_prob: 0.48,
      dama_avg_win_score: 5833,
      recommend_riichi: true,
      ev_diff: 600,
    };
    const cand = makeCand(
      tile(5),
      { shanten: 0, ukeire_count: 8, ukeire_tiles: [1, 4], tenpai_prob: 1 },
      rd,
    );

    const comp = buildReviewMoveComparison({
      entry: makeTurnEntry({
        chosen_discard: tile(5),
        declared_riichi: false,
        shanten_before: 0,
        shanten_after: 0,
      }),
      chosenIsOptimal: false,
      reviewExplainContextKey: 'rev:2',
      bestAction: 'riichi',
      bestTile: tile(5),
      bestIsKita: false,
      bestAnkan: null,
      bestCandidate: cand,
      chosenAction: 'dama',
      chosenCandidate: cand,
      kitaCandidate: null,
      ankanCandidates: [],
    });

    expect(comp).not.toBeNull();
    expect(comp!.optimal.action).toBe('riichi');
    expect(comp!.yours.action).toBe('dama');
    expect(comp!.deltas.evDiff).toBe(-600);
    expect(comp!.deltas.winProbDiff).toBeCloseTo(0.06, 5);
    expect(comp!.deltas.tenpaiProbDiff).toBe(0);
    expect(comp!.deltas.avgWinDiff).toBe(-2967);
    expect(comp!.optimal.explain?.cacheKey).toBe('rev:2:discard:5:r');
    expect(comp!.optimal.explain?.forceDama).toBe(false);
    expect(comp!.yours.explain?.cacheKey).toBe('rev:2:discard:5:d');
    expect(comp!.yours.explain?.forceDama).toBe(true);
  });

  it('handles Kita vs. Discard comparison without ukeire diff', () => {
    const yours = makeCand(tile(2));
    const comp = buildReviewMoveComparison({
      entry: makeTurnEntry({ chosen_discard: tile(2) }),
      chosenIsOptimal: false,
      reviewExplainContextKey: 'rev:3',
      bestAction: 'kita',
      bestTile: tile(30),
      bestIsKita: true,
      bestAnkan: null,
      bestCandidate: yours,
      chosenAction: 'discard',
      chosenCandidate: yours,
      kitaCandidate: {
        ev_computed: true,
        expected_score: 2600,
        win_prob: 0.36,
        tenpai_prob: 0.7,
        avg_win_score: 7222,
        ev_loss: 0,
        grade: 'optimal',
      },
      ankanCandidates: [],
    });

    expect(comp).not.toBeNull();
    expect(comp!.optimal.action).toBe('kita');
    expect(comp!.optimal.explain?.cacheKey).toBe('rev:3:kita:30');
    expect(comp!.deltas.evDiff).toBe(-600);
    expect(comp!.deltas.ukeireDiff).toBeNull();
    expect(comp!.hasUkeireDiff).toBe(false);
    expect(comp!.hasBreakdownCharts).toBe(true);
  });

  it('merges yaku and wait shapes across Optimal and Your Move', () => {
    const optBreakdown: DiscardYakuBreakdown = {
      win_prob: 0.35,
      avg_win_score: 7000,
      avg_han: 3.5,
      avg_dora: 1.2,
      avg_akadora: 0.5,
      avg_uradora: 0.3,
      avg_kita_dora: 0,
      yaku: [
        { yaku: 'riichi', prob: 0.9 },
        { yaku: 'pinfu', prob: 0.6 },
      ],
      tenpai_prob: 0.65,
      avg_wait_outs: 6.4,
      waits: [
        { waits: [1, 4], prob: 0.5, avg_remaining: 7.0, furiten_prob: 0 },
        { waits: [2, 5], prob: 0.3, avg_remaining: 6.0, furiten_prob: 0 },
      ],
    };
    const yourBreakdown: DiscardYakuBreakdown = {
      win_prob: 0.28,
      avg_win_score: 8200,
      avg_han: 4.1,
      avg_dora: 1.2,
      avg_akadora: 0.5,
      avg_uradora: 0.3,
      avg_kita_dora: 0,
      yaku: [
        { yaku: 'riichi', prob: 0.85 },
        { yaku: 'tanyao', prob: 0.75 },
      ],
      tenpai_prob: 0.55,
      avg_wait_outs: 4.2,
      waits: [
        { waits: [1, 4], prob: 0.2, avg_remaining: 7.0, furiten_prob: 0 },
        { waits: [7], prob: 0.7, avg_remaining: 3.0, furiten_prob: 0.8 },
      ],
    };

    const yakuRows = mergeYakuComparison(optBreakdown, yourBreakdown);
    expect(yakuRows.map((r) => r.yaku)).toEqual(['riichi', 'tanyao', 'pinfu']);
    expect(yakuRows[1]).toEqual({ yaku: 'tanyao', optProb: 0, yourProb: 0.75 });

    const waitsRes = mergeWaitsComparison(optBreakdown, yourBreakdown);
    expect(waitsRes.rows.map((r) => r.key)).toEqual(['7', '1-4', '2-5']);
    expect(waitsRes.otherOpt).toBeCloseTo(0.2, 5);
    expect(waitsRes.otherYours).toBeCloseTo(0.1, 5);
  });

  it('computes combined ukeire tile diff with optimal-only, yours-only, and shared ownership', () => {
    const rem = new Array<number>(34).fill(4);
    rem[1] = 3;
    rem[2] = 2;
    rem[5] = 4;
    rem[9] = 1;

    const diff = mergeUkeireDiff([1, 2, 5], [2, 9], rem);
    expect(diff.tiles).toEqual([
      { kind: 1, owner: 'optimal', remaining: 3 },
      { kind: 2, owner: 'both', remaining: 2 },
      { kind: 5, owner: 'optimal', remaining: 4 },
      { kind: 9, owner: 'yours', remaining: 1 },
    ]);
    expect(diff.sharedKinds).toBe(1);
    expect(diff.optimalOnlyKinds).toBe(2);
    expect(diff.yoursOnlyKinds).toBe(1);
    expect(diff.sharedCount).toBe(2);
    expect(diff.optimalOnlyCount).toBe(7);
    expect(diff.yoursOnlyCount).toBe(1);
    expect(diff.optimalTotal).toBe(9);
    expect(diff.yoursTotal).toBe(3);
  });

  it('formats signed point, percentage, and count deltas cleanly', () => {
    expect(formatSignedPts(420.4)).toBe('+420');
    expect(formatSignedPts(-180.2)).toBe('-180');
    expect(formatSignedPts(0.2)).toBe('±0');

    expect(formatSignedPct(0.0144)).toBe('+1.4%');
    expect(formatSignedPct(-0.0241)).toBe('-2.4%');
    expect(formatSignedPct(-0.0001)).toBe('±0.0%');

    expect(formatSignedCount(3)).toBe('+3');
    expect(formatSignedCount(-4)).toBe('-4');
    expect(formatSignedCount(0)).toBe('±0');
  });
});
