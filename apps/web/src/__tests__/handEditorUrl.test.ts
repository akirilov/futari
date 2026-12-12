import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAnkanQuad, encodeAnkansMpsz } from '../engine/handUtils';
import { encodeQuizUrl, parseQuizHash } from '../engine/types';

describe('Ankan helpers & multi-dora Share URL encoding', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds a 4-tile Ankan quad with red 5 placed in a face-up center slot', () => {
    const regularQuad = buildAnkanQuad({ kind: 0, is_red: false });
    expect(regularQuad).toHaveLength(4);
    expect(regularQuad.every((t) => t.kind === 0 && !t.is_red)).toBe(true);

    const red5pQuad = buildAnkanQuad({ kind: 13, is_red: true });
    expect(red5pQuad).toHaveLength(4);
    expect(red5pQuad.filter((t) => t.is_red)).toHaveLength(1);
    expect(red5pQuad[1].is_red).toBe(true);
    expect(red5pQuad.every((t) => t.kind === 13)).toBe(true);
  });

  it('encodes locked Ankans to compact 1-tile-per-quad MPSZ notation', () => {
    const ankans = [
      buildAnkanQuad({ kind: 0, is_red: false }), // 1m
      buildAnkanQuad({ kind: 13, is_red: true }), // 0p
      buildAnkanQuad({ kind: 31, is_red: false }), // 5z (Haku)
    ];
    expect(encodeAnkansMpsz(ankans)).toBe('1m0p5z');
    expect(encodeAnkansMpsz([])).toBe('');
  });

  it('round-trips multiple dora indicators, locked Ankans, and winds in share URLs', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://futari.example', pathname: '/' },
    });

    const url = encodeQuizUrl({
      handMpsz: '123m456p78s11z2p',
      doraMpsz: '2m9p5z',
      ankansMpsz: '1s0p',
      turn: 5,
      preset: 'mahjong_soul',
      quiz: false,
      discardsMpsz: '9m1p3z4z',
      roundWind: 'west',
      seatWind: 'north',
      evModel: 'realistic_4p',
    });

    const hash = url.slice(url.indexOf('#'));
    const parsed = parseQuizHash(hash);
    expect(parsed).not.toBeNull();
    expect(parsed?.handMpsz).toBe('123m456p78s11z2p');
    expect(parsed?.doraMpsz).toBe('2m9p5z');
    expect(parsed?.ankansMpsz).toBe('1s0p');
    expect(parsed?.roundWind).toBe('west');
    expect(parsed?.seatWind).toBe('north');
    expect(parsed?.turn).toBe(5);
    expect(parsed?.quiz).toBe(false);
  });
});
