import { describe, expect, it } from 'vitest';
import { RULES_PRESETS, type CustomTableSpec4p } from '../engine/types';
import {
  collectCustomTablePhysicalTiles,
  encodeMeldsToken,
  encodeRiverMpsz,
  encodeTableUrl,
  encodeTilesMpsz,
  formatTableTextCard,
  parseMeldsToken,
  parseRiverMpsz,
  parseTableHash,
  parseTableImportText,
  parseTilesMpsz,
} from '../engine/tableUrl';

describe('tableUrl (#t4=...) & table text/meld/river codecs', () => {
  it('round-trips MPSZ tiles, rivers with Riichi/called markers, and all 5 meld kinds', () => {
    const tiles = parseTilesMpsz('123m406p789s11227z');
    expect(tiles).not.toBeNull();
    expect(encodeTilesMpsz(tiles!)).toBe('123m406p789s11227z');

    const river = parseRiverMpsz('9m1s4z*0p~2p');
    expect(river).not.toBeNull();
    expect(river).toHaveLength(5);
    expect(river![2].is_riichi).toBe(true);
    expect(river![3].was_called).toBe(true);
    expect(river![3].tile).toEqual({ kind: 13, is_red: true });
    expect(encodeRiverMpsz(river!)).toBe('9m1s4z*0p~2p');

    const melds = parseMeldsToken('c406m.1,p7z-a,d0p-r,a9s');
    expect(melds).not.toBeNull();
    expect(melds).toHaveLength(4);
    expect(melds![0]).toEqual({
      kind: 'chi',
      start: 3,
      called_tile: { kind: 4, is_red: true },
      red_mask: 2,
    });
    expect(encodeMeldsToken(melds!)).toBe('c406m.1,p7z-a,d0p-r,a9s');

    const kakan = parseMeldsToken('k0s-l');
    expect(kakan).toEqual([{ kind: 'kakan', tile: 22, from: 'kamicha', red_count: 1 }]);
    expect(encodeMeldsToken(kakan!)).toBe('k0s-l');
  });

  it('encodes and decodes a full 4P table URL & quiz URL losslessly', () => {
    const spec: CustomTableSpec4p = {
      rules: { ...RULES_PRESETS.mahjong_soul, sanma: false, mode: 'normal' },
      round_wind: 'south',
      kyoku: 2,
      honba: 1,
      riichi_sticks: 2,
      active_seat: 1,
      dora_indicators: [
        { kind: 14, is_red: false },
        { kind: 22, is_red: true },
      ],
      seats: [
        {
          hand: null,
          melds: [{ kind: 'pon', tile: 33, from: 'toimen', red_count: 0 }],
          river: [
            {
              tile: { kind: 8, is_red: false },
              is_tedashi: true,
              is_riichi: false,
              was_called: false,
            },
          ],
          kita_count: 0,
          score: 31_200,
        },
        {
          hand: parseTilesMpsz('123m406p789s11227z')!,
          melds: [],
          river: parseRiverMpsz('9m1s4z*2p')!,
          kita_count: 0,
          score: 22_800,
        },
        {
          hand: null,
          melds: [],
          river: parseRiverMpsz('7z~3p')!,
          kita_count: 0,
          score: 24_000,
        },
        {
          hand: null,
          melds: [],
          river: [],
          kita_count: 0,
          score: 20_000,
        },
      ],
      call_window_discarder: null,
    };

    const url = encodeTableUrl(
      { spec, preset: 'mahjong_soul', quiz: true },
      'https://futari.test/',
    );
    const hash = url.slice(url.indexOf('#'));
    expect(hash.length).toBeLessThan(300);

    const parsed = parseTableHash(hash);
    expect(parsed).not.toBeNull();
    expect(parsed!.quiz).toBe(true);
    expect(parsed!.spec.round_wind).toBe('south');
    expect(parsed!.spec.kyoku).toBe(2);
    expect(parsed!.spec.honba).toBe(1);
    expect(parsed!.spec.riichi_sticks).toBe(2);
    expect(parsed!.spec.active_seat).toBe(1);
    expect(parsed!.spec.seats[0].score).toBe(31_200);
    expect(parsed!.spec.seats[0].melds).toEqual(spec.seats[0].melds);
    expect(encodeTilesMpsz(parsed!.spec.seats[1].hand!)).toBe('123m406p789s11227z');
    expect(encodeRiverMpsz(parsed!.spec.seats[1].river)).toBe('9m1s4z*2p');

    // Text card round-trip
    const card = formatTableTextCard(spec);
    const reparsed = parseTableImportText(card, RULES_PRESETS.mahjong_soul);
    expect(reparsed).not.toBeNull();
    expect(reparsed!.spec.honba).toBe(1);
    expect(reparsed!.spec.seats[0].score).toBe(31_200);
    expect(encodeTilesMpsz(reparsed!.spec.seats[1].hand!)).toBe('123m406p789s11227z');

    // Tile accounting excludes `was_called` ghost discard (`7z~`)
    const accounting = collectCustomTablePhysicalTiles(spec);
    // 14 (seat1) + 13*3 (opponents incl seat0's 3-tile pon) + 6 uncalled rivers = 59 outside wall -> 136 - 14 - 59 = 63
    expect(accounting.liveTilesRemaining).toBe(63);
  });

  it('rejects oversized, malformed, or self-call-window hashes safely', () => {
    expect(parseTableHash('#h=123m456p789s11223z')).toBeNull();
    expect(parseTableHash(`#t4=1&h=${'1'.repeat(1500)}m`)).toBeNull();
    expect(parseTableHash('#t4=1&w=e9&d=1m&h=123m456p789s11223z')).toBeNull();
    expect(parseTableHash('#t4=1&hs=1&cd=1&d=1m&h=123m456p789s11223z')).toBeNull();
  });
});
