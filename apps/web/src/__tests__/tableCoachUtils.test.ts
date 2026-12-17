/**
 * Unit tests for `tableCoachUtils` (safety-adjusted Net EV, hand-tile rating parity, and safety tags).
 */

import { describe, expect, it } from 'vitest';
import {
  buildAdjustedOpenDiscards,
  buildEnrichedFromCoach,
  buildHandTileAssistMap,
  shortSafetyTagKey,
} from '../engine/tableCoachUtils';
import { tileKey, type Coach4pAnalysis, type TileSafety } from '../engine/types';

function makeSafety(
  tile_kind: number,
  deal_in_prob: number,
  expected_loss: number,
  reasons: string[],
): TileSafety {
  return {
    tile_kind,
    deal_in_prob,
    expected_loss,
    category:
      deal_in_prob <= 0.0005
        ? 'absolute_safe'
        : deal_in_prob < 0.035
          ? 'very_safe'
          : deal_in_prob < 0.07
            ? 'moderate_safe'
            : deal_in_prob < 0.11
              ? 'risky'
              : 'dangerous',
    reasons,
    per_opponent_prob: [],
  };
}

describe('shortSafetyTagKey', () => {
  it('maps Genbutsu, Suji, Sotogawa, Kabe, and combined Suji+Sotogawa accurately', () => {
    expect(
      shortSafetyTagKey(makeSafety(0, 0, 0, ['Genbutsu (in river / passed after Riichi)'])),
    ).toBe('mahjong:safety_tag_genbutsu');
    expect(
      shortSafetyTagKey(
        makeSafety(0, 0.02, 130, [
          'Suji terminal (tanki/shanpon only)',
          'Early Sotogawa (outside T1 4m)',
        ]),
      ),
    ).toBe('mahjong:safety_tag_suji_sotogawa');
    expect(shortSafetyTagKey(makeSafety(1, 0.058, 380, ['Early Sotogawa (outside T2 3m)']))).toBe(
      'mahjong:safety_tag_sotogawa',
    );
    expect(shortSafetyTagKey(makeSafety(2, 0.029, 190, ['4th-tile Kabe (no-chance)']))).toBe(
      'mahjong:safety_tag_kabe',
    );
  });
});

describe('buildHandTileAssistMap & safety-adjusted Net EV', () => {
  it('ranks safer Suji/Sotogawa discard above dangerous musuji discard under Riichi threat', () => {
    const coach: Coach4pAnalysis = {
      seat: 0,
      shanten: 1,
      is_open: false,
      turn: 9,
      kita_dora: 0,
      is_double_riichi_eligible: false,
      seat_wind: 'east',
      round_wind: 'east',
      dora_indicators: [0],
      remaining_by_kind: Array(34).fill(3),
      table_ron_weights: null,
      table_cutoff_bonus: 0.045,
      threats: [
        {
          seat: 1,
          is_dealer: false,
          is_riichi: true,
          open_melds_count: 0,
          tenpai_prob: 1.0,
          expected_win_cost: 6650,
          live_suji_count: 10,
          total_suji_count: 18,
          flush_bias: null,
        },
      ],
      tile_safeties: [
        makeSafety(4, 0.14, 930, ['Non-Suji (10/18 suji left)']), // 5m dangerous
        makeSafety(1, 0.045, 300, ['Early Sotogawa (outside T1 4m)']), // 2m early sotogawa
      ],
      push_fold: null,
      discard_analysis: {
        current_shanten: 1,
        turn: 9,
        max_turns: 18,
        best_ev: 1100,
        states_visited: 500,
        truncated: false,
        candidates: [
          {
            discard: { kind: 4, is_red: false },
            shanten: 1,
            ukeire_count: 16,
            ukeire_tiles: [],
            ev_computed: true,
            expected_score: 1100,
            win_prob: 0.22,
            tenpai_prob: 0.55,
            avg_win_score: 5000,
            ev_loss: 0,
            grade: 'optimal',
            is_furiten: false,
          },
          {
            discard: { kind: 1, is_red: false },
            shanten: 1,
            ukeire_count: 14,
            ukeire_tiles: [],
            ev_computed: true,
            expected_score: 950,
            win_prob: 0.2,
            tenpai_prob: 0.5,
            avg_win_score: 4750,
            ev_loss: 150,
            grade: 'good',
            is_furiten: false,
          },
        ],
      },
      open_discards: [],
      call_decision: null,
      riichi_decision: null,
      riichi_decisions: [],
    };

    const enriched = buildEnrichedFromCoach(coach);
    expect(enriched?.candidates[0].cand.discard.kind).toBe(1); // 950 - 300 = 650 > 1100 - 930 = 170
    const map = buildHandTileAssistMap(coach);
    expect(map.get(tileKey({ kind: 1, is_red: false }))?.grade).toBe('optimal');
    expect(map.get(tileKey({ kind: 1, is_red: false }))?.evLoss).toBe(0);
    expect(map.get(tileKey({ kind: 4, is_red: false }))?.grade).toBe('blunder');
    expect(Math.round(map.get(tileKey({ kind: 4, is_red: false }))?.evLoss ?? 0)).toBe(480);
  });

  it('produces matching hand-tile ratings for open hands with negative defensive EVs', () => {
    const coach: Coach4pAnalysis = {
      seat: 0,
      shanten: 1,
      is_open: true,
      turn: 12,
      kita_dora: 0,
      is_double_riichi_eligible: false,
      seat_wind: 'north',
      round_wind: 'east',
      dora_indicators: [0],
      remaining_by_kind: Array(34).fill(2),
      table_ron_weights: null,
      table_cutoff_bonus: 0.045,
      threats: [
        {
          seat: 1,
          is_dealer: true,
          is_riichi: true,
          open_melds_count: 0,
          tenpai_prob: 1.0,
          expected_win_cost: 9500,
          live_suji_count: 8,
          total_suji_count: 18,
          flush_bias: null,
        },
      ],
      tile_safeties: [
        makeSafety(29, 0.0, 0, ['Genbutsu (in river / passed after Riichi)']),
        makeSafety(13, 0.16, 1520, ['Non-Suji (8/18 suji left)']),
      ],
      push_fold: null,
      discard_analysis: null,
      open_discards: [
        {
          discard: { kind: 13, is_red: false },
          shanten: 1,
          ukeire_count: 14,
          ukeire_tiles: [],
          is_furiten: false,
          ev_computed: true,
          expected_score: 400,
          win_prob: 0.12,
          tenpai_prob: 0.4,
          avg_win_score: 3300,
          ev_loss: 0,
          grade: 'optimal',
        },
        {
          discard: { kind: 29, is_red: false },
          shanten: 2,
          ukeire_count: 8,
          ukeire_tiles: [],
          is_furiten: false,
          ev_computed: true,
          expected_score: 0,
          win_prob: 0,
          tenpai_prob: 0,
          avg_win_score: 0,
          ev_loss: 400,
          grade: 'blunder',
        },
      ],
      call_decision: null,
      riichi_decision: null,
      riichi_decisions: [],
    };

    const rows = buildAdjustedOpenDiscards(coach);
    expect(rows[0].discard.kind).toBe(29); // Genbutsu 0 > 400 - 1520 = -1120
    const map = buildHandTileAssistMap(coach);
    expect(map.get(tileKey({ kind: 29, is_red: false }))?.grade).toBe('optimal');
    expect(map.get(tileKey({ kind: 13, is_red: false }))?.grade).toBe('poor');
  });
});
