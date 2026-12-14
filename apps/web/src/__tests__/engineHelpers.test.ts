import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ankanAkadoraMask,
  buildAnkanQuad,
  buildVisibleStats,
  countMistakesInTurns,
  hasEvAnalysis,
  isMistakeTurn,
  isRiichiAnkanCandidateTurn,
  isRiichiAnkanDecisionTurn,
  isTurnAnalyzable,
} from '../engine/handUtils';
import {
  computeRemainingCounts,
  enrichAnalysisWithRiichi,
  hasPureDamaDivergence,
  removeOneTile,
} from '../engine/riichiAnalysis';
import {
  classifyFuritenRisk,
  effectiveRealisticK,
  effectiveRealisticKRiichi,
  getWindSequence,
  gradeFromEvRatio,
  RULES_PRESETS,
  type HandAnalysisResult,
  type RiichiDecisionResult,
  type Tile,
  type TurnLogEntry,
} from '../engine/types';
import { encodeQuizUrl, parseQuizHash } from '../engine/quizUrl';
import type { getEngine } from '../engine/adapter';
import { buildEvOptions, DEFAULT_SETTINGS } from '../storage/db';

const T = (kind: number, is_red = false): Tile => ({ kind, is_red });

describe('engine helpers & scoring/URL invariants', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computes visible stats and ankan akadora masks accurately', () => {
    const dora = [T(4, true)]; // red 5m indicator
    const discards = [{ tile: T(13, true), isRiichi: false, turn: 1 }];
    const kita = [T(30), T(30)];
    const lockedAnkans = [buildAnkanQuad(T(22, true))]; // 5s quad with red 5s

    const { vis, visAka } = buildVisibleStats(dora, discards, kita, lockedAnkans.flat());
    expect(vis[4]).toBe(1);
    expect(vis[13]).toBe(1);
    expect(vis[30]).toBe(2);
    expect(vis[22]).toBe(4);
    expect(visAka).toBe(1 | 2); // locked meld red-5 is tracked separately via ankanAkadoraMask
    expect(ankanAkadoraMask(lockedAnkans)).toBe(4);
  });

  it('classifies grades, furiten risk, and Realistic k scaling consistently', () => {
    expect(gradeFromEvRatio(1000, 1000)).toBe('optimal');
    expect(gradeFromEvRatio(950, 1000)).toBe('excellent');
    expect(gradeFromEvRatio(850, 1000)).toBe('good');
    expect(gradeFromEvRatio(700, 1000)).toBe('fair');
    expect(gradeFromEvRatio(650, 1000)).toBe('poor');
    expect(gradeFromEvRatio(500, 1000)).toBe('blunder');

    expect(classifyFuritenRisk({ is_furiten: true, furiten_prob: 1 } as never)).toBe('guaranteed');
    expect(classifyFuritenRisk({ is_furiten: false, furiten_prob: 0.45 } as never)).toBe('likely');
    expect(classifyFuritenRisk({ is_furiten: false, furiten_prob: 0.1 } as never)).toBeUndefined();

    // 3P scaling: 1 + (2.2 - 1) * (2/3) = 1.8
    expect(effectiveRealisticK(2.2, true)).toBeCloseTo(1.8, 6);
    // 4P seat scaling: Oya 0.75× -> 1.9, Ko 13/12× -> 2.3
    expect(effectiveRealisticKRiichi(2.2, false, true, true)).toBeCloseTo(1.9, 6);
    expect(effectiveRealisticKRiichi(2.2, false, false, true)).toBeCloseTo(2.3, 6);

    expect(getWindSequence('tonpuu', false)).toHaveLength(4);
    expect(getWindSequence('tonpuu', true)).toHaveLength(3);
    expect(getWindSequence('hanchan', true)).toHaveLength(6);
  });

  it('evaluates turn analyzability and mistake counts accurately', () => {
    const base: TurnLogEntry = {
      turn: 3,
      hand13: [],
      drawn: T(0),
      discards_before: [],
      chosen_discard: T(0),
      declared_riichi: false,
      was_riichi_locked: false,
      shanten_before: 2,
      shanten_after: 2,
      ev_computed: true,
      chosen_ev: 800,
      best_ev: 900,
      best_discard: T(1),
      ev_loss: 100,
      grade: 'good',
    };
    expect(isTurnAnalyzable(base)).toBe(true);
    expect(isTurnAnalyzable({ ...base, shanten_before: 4 })).toBe(false);
    expect(isTurnAnalyzable({ ...base, was_riichi_locked: true })).toBe(false);
    expect(isMistakeTurn(base)).toBe(true);
    expect(isMistakeTurn({ ...base, ev_loss: 5, grade: 'excellent' })).toBe(false);
    expect(countMistakesInTurns([base, { ...base, ev_loss: 0, grade: 'optimal' }])).toBe(1);
    expect(hasEvAnalysis({ turn_log: [base], total_ev_loss: 100 } as never)).toBe(true);
    expect(hasEvAnalysis({ turn_log: [], total_ev_loss: 0 } as never)).toBe(false);

    // Post-Riichi closed Kan (Okuri-kan) candidate & decision handling
    const riichiQuadTurn: TurnLogEntry = {
      ...base,
      turn: 10,
      hand13: [T(0), T(0), T(0), T(1), T(2), T(3), T(4), T(5), T(6), T(7), T(8), T(9), T(9)],
      drawn: T(0),
      chosen_discard: T(0),
      was_riichi_locked: true,
      ev_computed: false,
      ev_loss: 0,
      grade: null,
    };
    expect(isRiichiAnkanCandidateTurn(riichiQuadTurn, true, 18)).toBe(true);
    expect(isRiichiAnkanCandidateTurn(riichiQuadTurn, false, 18)).toBe(false);
    expect(isRiichiAnkanCandidateTurn({ ...riichiQuadTurn, turn: 18 }, true, 18)).toBe(false);
    expect(isTurnAnalyzable(riichiQuadTurn, 3, { ankanEnabled: true, maxTurns: 18 })).toBe(true);
    expect(isTurnAnalyzable(riichiQuadTurn, 3, { ankanEnabled: false, maxTurns: 18 })).toBe(false);
    // Unanalyzed regular locked turn is not a mistake; evaluated skipped Ankan with EV loss is
    expect(isMistakeTurn(riichiQuadTurn)).toBe(false);
    const skippedAnkanMistake: TurnLogEntry = {
      ...riichiQuadTurn,
      ev_computed: true,
      chosen_ev: 4200,
      best_ev: 5100,
      best_action: 'ankan',
      ev_loss: 900,
      grade: 'poor',
    };
    expect(isRiichiAnkanDecisionTurn(skippedAnkanMistake)).toBe(true);
    expect(isMistakeTurn(skippedAnkanMistake)).toBe(true);
    expect(hasEvAnalysis({ turn_log: [skippedAnkanMistake], total_ev_loss: 900 } as never)).toBe(
      true,
    );
  });

  it('handles negative EVs, Pure Dama divergence, and tile removal in riichiAnalysis', async () => {
    const hand = [T(4, false), T(4, true), T(5, false)];
    const afterRed = removeOneTile(hand, T(4, true));
    expect(afterRed).toEqual([T(4, false), T(5, false)]);

    const rem = computeRemainingCounts([T(0), T(0)], new Array(34).fill(0));
    expect(rem[0]).toBe(2);
    expect(rem[1]).toBe(4);

    const rd: RiichiDecisionResult = {
      is_tenpai: true,
      is_furiten: false,
      riichi_ev: -200,
      riichi_win_prob: 0.1,
      riichi_avg_win_score: 2000,
      riichi_stick_cost: 900,
      dama_ev: -100,
      dama_win_prob: 0.05,
      dama_avg_win_score: 1000,
      dama_stick_cost: 150,
      pure_dama_ev: -140,
      pure_dama_win_prob: 0.04,
      pure_dama_avg_win_score: 1000,
      recommend_riichi: false,
      ev_diff: -100,
    };
    expect(hasPureDamaDivergence(rd)).toBe(true);

    const mockEngine = {
      evaluateRiichi: vi.fn().mockResolvedValue(rd),
    } as unknown as ReturnType<typeof getEngine>;

    const analysis: HandAnalysisResult = {
      current_shanten: 0,
      turn: 17,
      max_turns: 18,
      best_ev: -100,
      candidates: [
        {
          discard: T(0),
          shanten: 0,
          ukeire_count: 2,
          ukeire_tiles: [1],
          expected_score: -100,
          win_prob: 0.05,
          tenpai_prob: 1,
          avg_win_score: 1000,
          ev_loss: 0,
          grade: 'optimal',
          ev_computed: true,
          is_furiten: false,
        },
      ],
      states_visited: 10,
      truncated: false,
    };

    const enriched = await enrichAnalysisWithRiichi({
      engine: mockEngine,
      analysis,
      hand14: [T(0), T(1), T(2)],
      doraIndicators: [3],
      visibleOutside: new Array(34).fill(0),
      visibleAkadora: 0,
      discardsBeforeKinds: [],
      turn: 17,
      kitaDora: 0,
      canRiichi: true,
      rules: RULES_PRESETS.mahjong_soul,
      options: buildEvOptions(DEFAULT_SETTINGS, 3),
    });
    expect(enriched.bestEv).toBe(-100);
    expect(enriched.candidates[0].effectiveEvLoss).toBe(0);
    expect(enriched.candidates[0].recommendedAction).toBe('dama');

    // Classic Solo (Option A): skips automatic Riichi vs. Dama split on Tenpai
    const classicEngine = {
      evaluateRiichi: vi.fn().mockResolvedValue(rd),
    } as unknown as ReturnType<typeof getEngine>;
    const classicOpts = buildEvOptions({ ...DEFAULT_SETTINGS, evModel: 'solo' }, 3);
    expect(classicOpts.improve_1shanten).toBe(false);
    const classicEnriched = await enrichAnalysisWithRiichi({
      engine: classicEngine,
      analysis,
      hand14: [T(0), T(1), T(2)],
      doraIndicators: [3],
      visibleOutside: new Array(34).fill(0),
      visibleAkadora: 0,
      discardsBeforeKinds: [],
      turn: 17,
      kitaDora: 0,
      canRiichi: true,
      rules: RULES_PRESETS.classic_hmr,
      options: classicOpts,
    });
    expect(classicEngine.evaluateRiichi).not.toHaveBeenCalled();
    expect(classicEnriched.candidates[0].riichiDecision).toBeNull();
    expect(classicEnriched.candidates[0].recommendedAction).toBe('discard');
  });

  it('validates custom presets, Sanma, Kita clamping, and oversized hashes in quizUrl', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://futari.example', pathname: '/' },
    });
    const url = encodeQuizUrl({
      handMpsz: '19m123456p789s111z',
      doraMpsz: '1p',
      turn: 20,
      preset: 'custom',
      quiz: true,
      sanma: true,
      kitaCount: 9,
    });
    const parsed = parseQuizHash(url.slice(url.indexOf('#')));
    expect(parsed?.preset).toBe('custom');
    expect(parsed?.turn).toBe(20);
    expect(parsed?.sanma).toBe(true);
    expect(parsed?.kitaCount).toBe(4);

    // Oversized hash (>512 chars) rejected
    expect(parseQuizHash(`#h=${'1'.repeat(600)}`)).toBeNull();
    // Invalid preset falls back to mahjong_soul
    expect(parseQuizHash('#h=123m&p=unknown')?.preset).toBe('mahjong_soul');
  });
});
