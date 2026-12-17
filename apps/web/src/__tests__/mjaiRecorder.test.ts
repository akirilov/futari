/**
 * Unit tests for `LiveRoundRecorder` and `tileToMjai` (4P & 3P Sanma MJAI event recording).
 */

import { describe, expect, it } from 'vitest';
import { LiveRoundRecorder, tileToMjai } from '../engine/mjaiRecorder';
import { RULES_PRESETS, type RoundState4p, type SeatState4p, type Tile } from '../engine/types';

function makeEmptySeat(seat: number, score: number): SeatState4p {
  return {
    seat,
    score,
    hand: { counts: Array(34).fill(0), akadora: 0 },
    last_draw: null,
    melds: [],
    kita_tiles: [],
    river: [],
    riichi_turn: null,
    is_double_riichi: false,
    ippatsu_active: false,
    temporary_furiten: false,
    riichi_furiten: false,
    kuikae_forbidden_mask: 0,
    post_riichi_passed_mask: 0,
    pao_daisangen: null,
    pao_daisuushii: null,
    nagashi_eligible: true,
  };
}

function makeRound(sanma: boolean): RoundState4p {
  const n = sanma ? 3 : 4;
  const wallLen = sanma ? 108 : 136;
  const tiles: Tile[] = Array.from({ length: wallLen }, (_, i) => ({
    kind: sanma ? (i % 27 < 9 && i % 9 > 0 && i % 9 < 8 ? 9 : i % 34) : i % 34,
    is_red: false,
  }));
  const doraStart = wallLen - 10;
  tiles[doraStart] = { kind: 0, is_red: false }; // 1m dora indicator
  const seats = [
    makeEmptySeat(0, sanma ? 35000 : 25000),
    makeEmptySeat(1, sanma ? 35000 : 25000),
    makeEmptySeat(2, sanma ? 35000 : 25000),
    makeEmptySeat(3, sanma ? 0 : 25000),
  ];
  seats[0].last_draw = { kind: 30, is_red: false }; // North (4z)
  return {
    round_wind: 'east',
    kyoku: 0,
    dealer: 0,
    honba: 0,
    riichi_sticks: 0,
    rules: { ...RULES_PRESETS.mahjong_soul, sanma, sanma_kita: true, mode: 'normal' },
    wall: {
      tiles,
      live_cursor: n * 13 + 1,
      dead_wall_draws: 0,
      dora_count: 1,
      seed: 42,
    },
    seats: [seats[0], seats[1], seats[2], seats[3]],
    phase: { phase: 'awaiting_turn_action', seat: 0, after_rinshan: false, after_call: false },
    any_call_made: false,
    kans_by_seat: [0, 0, 0, 0],
    pending_kandora: 0,
  };
}

function cloneRound(r: RoundState4p): RoundState4p {
  return structuredClone(r);
}

function eventTypes(events: unknown[]): unknown[] {
  return events.map((e) => (e as Record<string, unknown>).type);
}

describe('tileToMjai', () => {
  it('formats numbered, red-five, and honor tiles in canonical MJAI notation', () => {
    expect(tileToMjai({ kind: 0, is_red: false })).toBe('1m');
    expect(tileToMjai({ kind: 4, is_red: true })).toBe('5mr');
    expect(tileToMjai({ kind: 13, is_red: true })).toBe('5pr');
    expect(tileToMjai({ kind: 22, is_red: true })).toBe('5sr');
    expect(tileToMjai({ kind: 27, is_red: false })).toBe('E');
    expect(tileToMjai({ kind: 30, is_red: false })).toBe('N');
    expect(tileToMjai({ kind: 33, is_red: false })).toBe('C');
  });
});

describe('LiveRoundRecorder', () => {
  it('records 4P Riichi discard, reach_accepted, draw, and Tsumo into a finalized ParsedKyoku', () => {
    const r0 = makeRound(false);
    const rec = new LiveRoundRecorder(r0, 0);
    expect(rec.hasActions()).toBe(false);

    // Seat 0 declares Riichi and discards 1m (tedashi)
    const r1 = cloneRound(r0);
    r1.seats[0].river.push({
      tile: { kind: 0, is_red: false },
      is_tedashi: true,
      is_riichi: true,
      was_called: false,
    });
    r1.phase = {
      phase: 'awaiting_calls',
      discarder: 0,
      tile: { kind: 0, is_red: false },
      pending_riichi: true,
      is_chankan: false,
      chankan_is_ankan: false,
    };
    expect(rec.recordTransition(r0, r1)).toBeNull();
    expect(rec.hasActions()).toBe(true);
    const partial = rec.snapshotInProgress(r1);
    expect(eventTypes(partial.events)).toEqual(['start_kyoku', 'tsumo', 'reach', 'dahai']);

    // Everyone passes -> reach_accepted + Seat 1 draws 5pr
    const r2 = cloneRound(r1);
    r2.seats[0].riichi_turn = 1;
    r2.seats[0].score -= 1000;
    r2.riichi_sticks = 1;
    r2.seats[1].last_draw = { kind: 13, is_red: true };
    r2.phase = { phase: 'awaiting_turn_action', seat: 1, after_rinshan: false, after_call: false };
    expect(rec.recordTransition(r1, r2)).toBeNull();

    // Seat 1 wins by Tsumo
    const r3 = cloneRound(r2);
    r3.seats[1].score += 4000;
    r3.phase = {
      phase: 'round_over',
      outcome: {
        type: 'tsumo',
        winner: 1,
        score: {
          han: 3,
          fu: 30,
          points: 4000,
          yakuman_mult: 0,
          tier: 'normal',
          yaku: [],
          dora: 1,
          uradora: 0,
          akadora: 1,
          kita_dora: 0,
        },
        point_deltas: [-2000, 4000, -1000, -1000],
      },
    };
    const kyoku = rec.recordTransition(r2, r3);
    expect(kyoku).not.toBeNull();
    expect(eventTypes(kyoku!.events)).toEqual([
      'start_kyoku',
      'tsumo',
      'reach',
      'dahai',
      'reach_accepted',
      'tsumo',
      'hora',
      'end_kyoku',
    ]);
    expect(kyoku!.events[3]).toMatchObject({
      type: 'dahai',
      actor: 0,
      pai: '1m',
      tsumogiri: false,
    });
    expect(kyoku!.events[5]).toMatchObject({ type: 'tsumo', actor: 1, pai: '5pr' });
  });

  it('records 3P Sanma Kita (nukidora) extraction, rinshan draw, and exhaustive draw', () => {
    const r0 = makeRound(true);
    const rec = new LiveRoundRecorder(r0, 0);

    // Seat 0 extracts North (Kita) and draws rinshan 9p
    const r1 = cloneRound(r0);
    r1.seats[0].kita_tiles = [{ kind: 30, is_red: false }];
    r1.seats[0].last_draw = { kind: 17, is_red: false };
    r1.phase = { phase: 'awaiting_turn_action', seat: 0, after_rinshan: true, after_call: false };
    expect(rec.recordTransition(r0, r1)).toBeNull();

    // Seat 0 discards 9p (tsumogiri) -> awaiting_calls -> exhaustive_draw
    const r2 = cloneRound(r1);
    r2.seats[0].river.push({
      tile: { kind: 17, is_red: false },
      is_tedashi: false,
      is_riichi: false,
      was_called: false,
    });
    r2.phase = {
      phase: 'awaiting_calls',
      discarder: 0,
      tile: { kind: 17, is_red: false },
      pending_riichi: false,
      is_chankan: false,
      chankan_is_ankan: false,
    };
    expect(rec.recordTransition(r1, r2)).toBeNull();

    const r3 = cloneRound(r2);
    r3.phase = {
      phase: 'round_over',
      outcome: {
        type: 'exhaustive_draw',
        tenpai_seats: [true, false, false, false],
        nagashi_seats: [false, false, false, false],
        point_deltas: [2000, -1000, -1000, 0],
      },
    };
    const kyoku = rec.recordTransition(r2, r3);
    expect(kyoku).not.toBeNull();
    expect(eventTypes(kyoku!.events)).toEqual([
      'start_kyoku',
      'tsumo',
      'nukidora',
      'tsumo',
      'dahai',
      'ryukyoku',
      'end_kyoku',
    ]);
    expect(kyoku!.events[2]).toMatchObject({ type: 'nukidora', actor: 0, pai: 'N' });
    expect(kyoku!.events[3]).toMatchObject({ type: 'tsumo', actor: 0, pai: '9p' });
  });
});
