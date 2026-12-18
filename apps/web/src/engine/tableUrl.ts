/**
 * Compact URL-hash (`#t4=...`), MPSZ-extended river/meld token, and human-readable text card
 * encoder/decoder for 4-player and 3-player (Sanma) Table Positions & Spoiler-Free Quizzes.
 *
 * Security & validation invariants:
 * - Treats URL hashes and pasted text cards as untrusted input: length-bounded, allowlist-validated,
 *   and range-clamped before any tile list reaches Rust/WASM or React state.
 * - Preserves full physical tile provenance (red fives `0m`/`0p`/`0s`, meld caller direction,
 *   Riichi declaration markers `*`, called-discard ghost markers `~`, 3P Kita counts, and call-window
 *   discarder seat).
 */

import {
  calledMeldToTiles,
  handCountsToTiles,
  kindToMpsz,
  RULES_PRESETS,
  type CalledMeld,
  type CallFrom,
  type CustomSeatSpec4p,
  type CustomTableSpec4p,
  type RiverTile4p,
  type RoundState4p,
  type RulePreset,
  type Rules,
  type Tile,
  type Wind,
} from './types';

export interface TableShareSpec {
  spec: CustomTableSpec4p;
  preset: RulePreset;
  quiz: boolean;
}

const MAX_TABLE_HASH_LENGTH = 1_400;
const VALID_PRESETS: readonly RulePreset[] = ['mahjong_soul', 'tenhou', 'classic_hmr', 'custom'];

function suitOffset(suit: string): number {
  if (suit === 'm') return 0;
  if (suit === 'p') return 9;
  if (suit === 's') return 18;
  if (suit === 'z') return 27;
  return -1;
}

function kindSuit(kind: number): 'm' | 'p' | 's' | 'z' {
  if (kind < 9) return 'm';
  if (kind < 18) return 'p';
  if (kind < 27) return 's';
  return 'z';
}

function tileDigit(tile: Tile): string {
  if (tile.kind >= 27) return String(tile.kind - 26);
  const rank = (tile.kind % 9) + 1;
  return tile.is_red && rank === 5 ? '0' : String(rank);
}

/** Encodes an ordered list of tiles into standard MPSZ (`0m`/`0p`/`0s` for red fives). */
export function encodeTilesMpsz(tiles: readonly Tile[]): string {
  if (tiles.length === 0) return '';
  let out = '';
  let curSuit: string | null = null;
  let buf = '';
  for (const t of tiles) {
    if (t.kind < 0 || t.kind >= 34) continue;
    const s = kindSuit(t.kind);
    if (curSuit !== null && curSuit !== s) {
      out += buf + curSuit;
      buf = '';
    }
    curSuit = s;
    buf += tileDigit(t);
  }
  if (curSuit !== null && buf.length > 0) {
    out += buf + curSuit;
  }
  return out;
}

/** Parses standard MPSZ (`123m406p789s1122z`) into exact `Tile[]` (returns `null` on invalid syntax). */
export function parseTilesMpsz(raw: string): Tile[] | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return [];
  const tiles: Tile[] = [];
  let digits: string[] = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch >= '0' && ch <= '9') {
      digits.push(ch);
      continue;
    }
    const off = suitOffset(ch);
    if (off < 0 || digits.length === 0) return null;
    for (const d of digits) {
      const n = Number(d);
      if (ch === 'z') {
        if (n < 1 || n > 7) return null;
        tiles.push({ kind: 27 + (n - 1), is_red: false });
      } else if (n === 0) {
        tiles.push({ kind: off + 4, is_red: true });
      } else {
        tiles.push({ kind: off + (n - 1), is_red: false });
      }
    }
    digits = [];
  }
  if (digits.length > 0) return null;
  return tiles;
}

/**
 * Encodes a seat's discard river into compact MPSZ-extended form:
 * - `*` marks the seat's Riichi declaration tile (e.g. `4z*`).
 * - `~` marks a called ghost discard (`was_called: true`, e.g. `0p~`).
 */
export function encodeRiverMpsz(river: readonly RiverTile4p[]): string {
  if (river.length === 0) return '';
  let out = '';
  let curSuit: string | null = null;
  let buf = '';
  for (const rt of river) {
    if (rt.tile.kind < 0 || rt.tile.kind >= 34) continue;
    const s = kindSuit(rt.tile.kind);
    if (curSuit !== null && curSuit !== s) {
      out += buf + curSuit;
      buf = '';
      curSuit = null;
    }
    curSuit = s;
    buf += tileDigit(rt.tile);
    if (rt.is_riichi || rt.was_called) {
      out += buf + curSuit + (rt.is_riichi ? '*' : '') + (rt.was_called ? '~' : '');
      buf = '';
      curSuit = null;
    }
  }
  if (curSuit !== null && buf.length > 0) {
    out += buf + curSuit;
  }
  return out;
}

/**
 * Parses an MPSZ-extended river string into `RiverTile4p[]`.
 * Accepts `*` (Riichi) and `~` (called) either after the suit letter (`4z*`, `0p~`)
 * or directly after a digit (`4*z`, `0~2p`).
 */
export function parseRiverMpsz(raw: string): RiverTile4p[] | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return [];
  const out: RiverTile4p[] = [];
  let pending: { digit: string; isRiichi: boolean; wasCalled: boolean }[] = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch >= '0' && ch <= '9') {
      pending.push({ digit: ch, isRiichi: false, wasCalled: false });
      continue;
    }
    if (ch === '*') {
      if (pending.length > 0) {
        pending[pending.length - 1].isRiichi = true;
        continue;
      }
      if (out.length > 0) {
        out[out.length - 1].is_riichi = true;
        continue;
      }
      return null;
    }
    if (ch === '~') {
      if (pending.length > 0) {
        pending[pending.length - 1].wasCalled = true;
        continue;
      }
      if (out.length > 0) {
        out[out.length - 1].was_called = true;
        continue;
      }
      return null;
    }
    const off = suitOffset(ch);
    if (off < 0 || pending.length === 0) return null;
    for (const item of pending) {
      const n = Number(item.digit);
      if (ch === 'z') {
        if (n < 1 || n > 7) return null;
        out.push({
          tile: { kind: 27 + (n - 1), is_red: false },
          is_tedashi: true,
          is_riichi: item.isRiichi,
          was_called: item.wasCalled,
        });
      } else if (n === 0) {
        out.push({
          tile: { kind: off + 4, is_red: true },
          is_tedashi: true,
          is_riichi: item.isRiichi,
          was_called: item.wasCalled,
        });
      } else {
        out.push({
          tile: { kind: off + (n - 1), is_red: false },
          is_tedashi: true,
          is_riichi: item.isRiichi,
          was_called: item.wasCalled,
        });
      }
    }
    pending = [];
  }
  if (pending.length > 0) return null;
  return out;
}

function fromToCode(from: CallFrom): string {
  if (from === 'kamicha') return 'l';
  if (from === 'toimen') return 'a';
  if (from === 'shimocha') return 'r';
  return 's';
}

function codeToFrom(code: string | undefined): CallFrom {
  if (code === 'a') return 'toimen';
  if (code === 'r') return 'shimocha';
  return 'kamicha';
}

/**
 * Encodes a seat's melds into compact comma-separated tokens:
 * - Chii: `c456m` (or `c406m` for red 5; optional `.1`/`.2` suffix for called tile offset)
 * - Pon: `p1z-l`, `p05p-a` (`l`=kamicha, `a`=toimen, `r`=shimocha)
 * - Daiminkan: `d5s-r`, `d05s-l`
 * - Ankan: `a9m`, `a05p`
 * - Kakan: `k7z-a`, `k05s-r`
 */
export function encodeMeldsToken(melds: readonly CalledMeld[]): string {
  if (melds.length === 0) return '';
  return melds
    .map((m) => {
      if (m.kind === 'chi') {
        const suit = kindSuit(m.start);
        let digits = '';
        for (let i = 0; i < 3; i += 1) {
          const k = m.start + i;
          const isRed = (m.red_mask & (1 << i)) !== 0;
          digits += tileDigit({ kind: k, is_red: isRed });
        }
        const offset = Math.max(0, Math.min(2, m.called_tile.kind - m.start));
        return `c${digits}${suit}${offset > 0 ? `.${offset}` : ''}`;
      }
      const base = kindToMpsz(m.tile, m.red_count > 0);
      if (m.kind === 'ankan') {
        return `a${base}`;
      }
      const prefix = m.kind === 'pon' ? 'p' : m.kind === 'daiminkan' ? 'd' : 'k';
      return `${prefix}${base}-${fromToCode(m.from)}`;
    })
    .join(',');
}

/** Parses compact comma-separated meld tokens back into `CalledMeld[]`. */
export function parseMeldsToken(raw: string): CalledMeld[] | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return [];
  const parts = trimmed.split(',').filter(Boolean);
  if (parts.length > 4) return null;
  const out: CalledMeld[] = [];
  for (const part of parts) {
    const prefix = part[0];
    if (prefix === 'c') {
      const [body, offStr] = part.slice(1).split('.');
      const tiles = parseTilesMpsz(body);
      if (!tiles || tiles.length !== 3) return null;
      const start = tiles[0].kind;
      if (start >= 27 || start % 9 > 6) return null;
      if (tiles[1].kind !== start + 1 || tiles[2].kind !== start + 2) return null;
      let redMask = 0;
      for (let i = 0; i < 3; i += 1) {
        if (tiles[i].is_red) redMask |= 1 << i;
      }
      const off = offStr !== undefined ? Math.max(0, Math.min(2, Number(offStr))) : 0;
      if (!Number.isFinite(off)) return null;
      const calledIdx = Math.trunc(off);
      out.push({
        kind: 'chi',
        start,
        called_tile: tiles[calledIdx],
        red_mask: redMask,
      });
    } else if (prefix === 'p' || prefix === 'd' || prefix === 'a' || prefix === 'k') {
      const [body, dirCode] = part.slice(1).split('-');
      const tiles = parseTilesMpsz(body);
      if (!tiles || tiles.length !== 1) return null;
      const t = tiles[0];
      const redCount = t.is_red ? 1 : 0;
      if (prefix === 'a') {
        out.push({ kind: 'ankan', tile: t.kind, red_count: redCount });
      } else {
        const from = codeToFrom(dirCode);
        if (prefix === 'p') {
          out.push({ kind: 'pon', tile: t.kind, from, red_count: redCount });
        } else if (prefix === 'd') {
          out.push({ kind: 'daiminkan', tile: t.kind, from, red_count: redCount });
        } else {
          out.push({ kind: 'kakan', tile: t.kind, from, red_count: redCount });
        }
      }
    } else {
      return null;
    }
  }
  return out;
}

/** Converts a live `RoundState4p` into an editable `CustomTableSpec4p`. */
export function roundStateToCustomTableSpec(
  round: RoundState4p,
  humanSeat: number,
  includeOpponentHands = false,
): CustomTableSpec4p {
  const n = round.rules.sanma ? 3 : 4;
  const hs = ((humanSeat % n) + n) % n;
  const doraStart = Math.max(0, round.wall.tiles.length - 10);
  const doraCount = Math.max(1, Math.min(5, round.wall.dora_count));
  const doraIndicators = round.wall.tiles.slice(doraStart, doraStart + doraCount);

  const callDiscarder =
    round.phase.phase === 'awaiting_calls' && round.phase.discarder !== hs
      ? round.phase.discarder
      : null;

  const seats: CustomSeatSpec4p[] = [0, 1, 2, 3].map((s) => {
    const st = round.seats[s];
    const shouldIncludeHand = s < n && (s === hs || includeOpponentHands);
    let hand: Tile[] | null = null;
    if (shouldIncludeHand) {
      const tiles = handCountsToTiles(st.hand);
      // Keep last_draw at the end of the active seat's closed hand when present
      if (s === hs && st.last_draw && callDiscarder === null) {
        const idx = tiles.findIndex(
          (t) => t.kind === st.last_draw?.kind && t.is_red === st.last_draw?.is_red,
        );
        if (idx >= 0) {
          const [drawn] = tiles.splice(idx, 1);
          tiles.push(drawn);
        }
      }
      hand = tiles;
    }
    return {
      hand,
      melds: [...st.melds],
      river: st.river.map((rt) => ({ ...rt })),
      kita_count: st.kita_tiles?.length ?? 0,
      score: st.score,
    };
  });

  return {
    rules: { ...round.rules },
    round_wind: round.round_wind,
    kyoku: round.kyoku,
    honba: round.honba,
    riichi_sticks: round.riichi_sticks,
    active_seat: hs,
    dora_indicators: doraIndicators.length > 0 ? doraIndicators : [{ kind: 0, is_red: false }],
    seats,
    call_window_discarder: callDiscarder,
  };
}

/** Computes exact physical tiles used across all active seats and dora indicators (`was_called` excluded). */
export function collectCustomTablePhysicalTiles(spec: CustomTableSpec4p): {
  counts: number[];
  redMask: number;
  totalOutsideWall: number;
  liveTilesRemaining: number;
} {
  const n = spec.rules.sanma ? 3 : 4;
  const counts = new Array<number>(34).fill(0);
  let redMask = 0;
  const addTile = (t: Tile) => {
    if (t.kind < 0 || t.kind >= 34) return;
    counts[t.kind] += 1;
    if (t.is_red) {
      if (t.kind === 4) redMask |= 1;
      else if (t.kind === 13) redMask |= 2;
      else if (t.kind === 22) redMask |= 4;
    }
  };

  for (const dt of spec.dora_indicators) {
    addTile(dt);
  }

  let totalOutsideWall = 0;
  for (let s = 0; s < n; s += 1) {
    const st = spec.seats[s];
    if (!st) continue;
    for (const m of st.melds) {
      const mt = calledMeldToTiles(m);
      for (const t of mt) {
        addTile(t);
        totalOutsideWall += 1;
      }
    }
    const kitaN = spec.rules.sanma && spec.rules.sanma_kita ? Math.min(4, st.kita_count) : 0;
    for (let k = 0; k < kitaN; k += 1) {
      addTile({ kind: 30, is_red: false });
      totalOutsideWall += 1;
    }
    for (const rt of st.river) {
      if (!rt.was_called) {
        addTile(rt.tile);
        totalOutsideWall += 1;
      }
    }
    const expectedHand =
      spec.call_window_discarder === null && s === spec.active_seat
        ? Math.max(1, 14 - 3 * st.melds.length)
        : Math.max(1, 13 - 3 * st.melds.length);
    if (st.hand) {
      for (const ht of st.hand) {
        addTile(ht);
      }
      totalOutsideWall += st.hand.length;
    } else {
      totalOutsideWall += expectedHand;
    }
  }

  const wallSize = spec.rules.sanma ? 108 : 136;
  const liveTilesRemaining = wallSize - 14 - totalOutsideWall;
  return { counts, redMask, totalOutsideWall, liveTilesRemaining };
}

/** Encodes a `TableShareSpec` into a compact `#t4=1&...` URL on the current origin. */
export function encodeTableUrl(share: TableShareSpec, originPrefix?: string): string {
  const { spec, preset, quiz } = share;
  const n = spec.rules.sanma ? 3 : 4;
  const sp = new URLSearchParams();
  sp.set('t4', '1');
  if (spec.rules.sanma) sp.set('s', '1');
  if (preset !== 'mahjong_soul') sp.set('p', preset);
  const wPrefix = spec.round_wind === 'south' ? 's' : 'e';
  sp.set('w', `${wPrefix}${(spec.kyoku % n) + 1}`);
  if (spec.active_seat % n !== 0) sp.set('hs', String(spec.active_seat % n));
  if (spec.honba > 0) sp.set('hb', String(Math.min(15, spec.honba)));
  if (spec.riichi_sticks > 0) sp.set('rs', String(Math.min(15, spec.riichi_sticks)));
  sp.set(
    'sc',
    spec.seats
      .slice(0, n)
      .map((st) => String(Math.round(st.score / 100)))
      .join(','),
  );
  sp.set('d', encodeTilesMpsz(spec.dora_indicators));

  const humanSeat = spec.active_seat % n;
  const humanHand = spec.seats[humanSeat]?.hand ?? [];
  sp.set('h', encodeTilesMpsz(humanHand));

  for (let s = 0; s < n; s += 1) {
    const st = spec.seats[s];
    if (!st) continue;
    if (s !== humanSeat && st.hand && st.hand.length > 0) {
      sp.set(`h${s}`, encodeTilesMpsz(st.hand));
    }
    if (st.river.length > 0) {
      sp.set(`r${s}`, encodeRiverMpsz(st.river));
    }
    if (st.melds.length > 0) {
      sp.set(`m${s}`, encodeMeldsToken(st.melds));
    }
  }
  if (spec.rules.sanma && spec.seats.slice(0, n).some((st) => st.kita_count > 0)) {
    sp.set(
      'k',
      spec.seats
        .slice(0, n)
        .map((st) => String(Math.max(0, Math.min(4, st.kita_count))))
        .join(','),
    );
  }
  if (spec.call_window_discarder !== null) {
    sp.set('cd', String(spec.call_window_discarder % n));
  }
  if (quiz) sp.set('quiz', '1');

  const prefix =
    originPrefix ??
    (typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : '');
  return `${prefix}#${sp.toString()}`;
}

/** Parses and strictly validates an untrusted `#t4=1&...` URL hash. */
export function parseTableHash(hash: string): TableShareSpec | null {
  const clean = hash.replace(/^#/, '');
  if (clean.length === 0 || clean.length > MAX_TABLE_HASH_LENGTH || !clean.includes('t4=')) {
    return null;
  }
  const sp = new URLSearchParams(clean);
  if (sp.get('t4') !== '1') return null;

  const isSanma = sp.get('s') === '1';
  const n = isSanma ? 3 : 4;
  const presetRaw = sp.get('p') as RulePreset | null;
  const preset: RulePreset =
    presetRaw && VALID_PRESETS.includes(presetRaw) ? presetRaw : 'mahjong_soul';
  const baseRules: Rules = {
    ...(preset !== 'custom' ? RULES_PRESETS[preset] : RULES_PRESETS.mahjong_soul),
    sanma: isSanma,
    sanma_kita: isSanma,
    mode: 'normal',
  };

  const wRaw = (sp.get('w') || 'e1').trim().toLowerCase();
  const roundWind: Wind = wRaw.startsWith('s') ? 'south' : 'east';
  const kyokuNum = Math.trunc(Number(wRaw.slice(1) || '1'));
  if (!Number.isFinite(kyokuNum) || kyokuNum < 1 || kyokuNum > n) return null;
  const kyoku = kyokuNum - 1;

  const hsRaw = Math.trunc(Number(sp.get('hs') || '0'));
  if (!Number.isFinite(hsRaw) || hsRaw < 0 || hsRaw >= n) return null;
  const activeSeat = hsRaw;

  const hbRaw = Math.trunc(Number(sp.get('hb') || '0'));
  const honba = Number.isFinite(hbRaw) ? Math.max(0, Math.min(15, hbRaw)) : 0;
  const rsRaw = Math.trunc(Number(sp.get('rs') || '0'));
  const riichiSticks = Number.isFinite(rsRaw) ? Math.max(0, Math.min(15, rsRaw)) : 0;

  const defaultScore = isSanma ? 35_000 : 25_000;
  const scParts = (sp.get('sc') || '').split(',').filter(Boolean);
  const scores: [number, number, number, number] = [
    defaultScore,
    defaultScore,
    defaultScore,
    isSanma ? 0 : defaultScore,
  ];
  if (scParts.length >= n) {
    for (let s = 0; s < n; s += 1) {
      const v = Math.trunc(Number(scParts[s]));
      if (!Number.isFinite(v) || v < -2000 || v > 5000) return null;
      scores[s] = v * 100;
    }
  }

  const doraTiles = parseTilesMpsz((sp.get('d') || '').slice(0, 24));
  if (!doraTiles || doraTiles.length < 1 || doraTiles.length > 5) return null;

  const humanHand = parseTilesMpsz((sp.get('h') || '').slice(0, 64));
  if (!humanHand || humanHand.length < 1 || humanHand.length > 14) return null;

  const kitaParts = (sp.get('k') || '').split(',').filter(Boolean);
  const seats: CustomSeatSpec4p[] = [];
  for (let s = 0; s < 4; s += 1) {
    if (s >= n) {
      seats.push({ hand: null, melds: [], river: [], kita_count: 0, score: 0 });
      continue;
    }
    const handRaw = sp.get(`h${s}`);
    let hand: Tile[] | null = s === activeSeat ? humanHand : null;
    if (s !== activeSeat && handRaw) {
      const parsed = parseTilesMpsz(handRaw.slice(0, 64));
      if (!parsed) return null;
      hand = parsed;
    }
    const riverRaw = sp.get(`r${s}`) || '';
    if (riverRaw.length > 120) return null;
    const river = parseRiverMpsz(riverRaw);
    if (!river) return null;

    const meldsRaw = sp.get(`m${s}`) || '';
    if (meldsRaw.length > 80) return null;
    const melds = parseMeldsToken(meldsRaw);
    if (!melds) return null;

    const kVal = kitaParts[s] ? Math.trunc(Number(kitaParts[s])) : 0;
    const kitaCount = isSanma && Number.isFinite(kVal) ? Math.max(0, Math.min(4, kVal)) : 0;

    seats.push({
      hand,
      melds,
      river,
      kita_count: kitaCount,
      score: scores[s],
    });
  }

  let callDiscarder: number | null = null;
  const cdRaw = sp.get('cd');
  if (cdRaw !== null && cdRaw !== '') {
    const cd = Math.trunc(Number(cdRaw));
    if (!Number.isFinite(cd) || cd < 0 || cd >= n || cd === activeSeat) return null;
    callDiscarder = cd;
  }

  return {
    spec: {
      rules: baseRules,
      round_wind: roundWind,
      kyoku,
      honba,
      riichi_sticks: riichiSticks,
      active_seat: activeSeat,
      dora_indicators: doraTiles,
      seats,
      call_window_discarder: callDiscarder,
    },
    preset,
    quiz: sp.get('quiz') === '1',
  };
}

/** Formats a readable multi-line MPSZ table card for quick copy/paste & sharing in chat. */
export function formatTableTextCard(spec: CustomTableSpec4p): string {
  const n = spec.rules.sanma ? 3 : 4;
  const w = spec.round_wind === 'south' ? 'S' : 'E';
  const lines: string[] = [
    `# Futari Table (${n}P) ${w}${(spec.kyoku % n) + 1} Honba:${spec.honba} Sticks:${spec.riichi_sticks}`,
    `Dora: ${encodeTilesMpsz(spec.dora_indicators)}`,
    `ActiveSeat: ${spec.active_seat % n}${spec.call_window_discarder !== null ? ` CallFrom:${spec.call_window_discarder % n}` : ''}`,
  ];
  for (let s = 0; s < n; s += 1) {
    const st = spec.seats[s];
    if (!st) continue;
    const parts = [`Seat${s}: Score=${st.score}`];
    if (st.hand && st.hand.length > 0) parts.push(`Hand=${encodeTilesMpsz(st.hand)}`);
    if (st.melds.length > 0) parts.push(`Melds=${encodeMeldsToken(st.melds)}`);
    if (st.river.length > 0) parts.push(`River=${encodeRiverMpsz(st.river)}`);
    if (spec.rules.sanma && st.kita_count > 0) parts.push(`Kita=${st.kita_count}`);
    lines.push(parts.join(' '));
  }
  return lines.join('\n');
}

/** Parses either a `#t4=...` URL/hash, a Futari Table JSON object, or a multi-line Table Text Card. */
export function parseTableImportText(
  raw: string,
  fallbackRules: Rules,
): { spec: CustomTableSpec4p; preset?: RulePreset } | null {
  const text = raw.trim();
  if (!text) return null;

  // 1. URL or `#t4=...` hash
  const hashIdx = text.indexOf('#t4=');
  if (hashIdx >= 0 || text.startsWith('t4=')) {
    const parsed = parseTableHash(hashIdx >= 0 ? text.slice(hashIdx) : text);
    if (parsed) return { spec: parsed.spec, preset: parsed.preset };
  }

  // 2. JSON object (`CustomTableSpec4p` or `{ spec: CustomTableSpec4p }`)
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const candidate = (
        obj.spec && typeof obj.spec === 'object' ? obj.spec : obj
      ) as Partial<CustomTableSpec4p>;
      if (
        Array.isArray(candidate.seats) &&
        candidate.seats.length >= 3 &&
        Array.isArray(candidate.dora_indicators) &&
        candidate.dora_indicators.length >= 1
      ) {
        const rules: Rules = {
          ...fallbackRules,
          ...(candidate.rules ?? {}),
          mode: 'normal',
        };
        const n = rules.sanma ? 3 : 4;
        const seats: CustomSeatSpec4p[] = [0, 1, 2, 3].map((i) => {
          const src = candidate.seats?.[i];
          return {
            hand: Array.isArray(src?.hand) ? src.hand : null,
            melds: Array.isArray(src?.melds) ? src.melds : [],
            river: Array.isArray(src?.river) ? src.river : [],
            kita_count: typeof src?.kita_count === 'number' ? src.kita_count : 0,
            score: typeof src?.score === 'number' ? src.score : rules.sanma ? 35_000 : 25_000,
          };
        });
        return {
          spec: {
            rules,
            round_wind: candidate.round_wind === 'south' ? 'south' : 'east',
            kyoku: typeof candidate.kyoku === 'number' ? Math.max(0, candidate.kyoku % n) : 0,
            honba: typeof candidate.honba === 'number' ? Math.max(0, candidate.honba) : 0,
            riichi_sticks:
              typeof candidate.riichi_sticks === 'number'
                ? Math.max(0, candidate.riichi_sticks)
                : 0,
            active_seat:
              typeof candidate.active_seat === 'number'
                ? Math.max(0, candidate.active_seat % n)
                : 0,
            dora_indicators: candidate.dora_indicators.slice(0, 5),
            seats,
            call_window_discarder:
              typeof candidate.call_window_discarder === 'number'
                ? candidate.call_window_discarder % n
                : null,
          },
        };
      }
    } catch {
      return null;
    }
  }

  // 3. Multi-line Table Text Card (`formatTableTextCard`)
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;

  let sanma = Boolean(fallbackRules.sanma);
  let roundWind: Wind = 'east';
  let kyoku = 0;
  let honba = 0;
  let riichiSticks = 0;
  let activeSeat = 0;
  let callDiscarder: number | null = null;
  let doraIndicators: Tile[] = [{ kind: 0, is_red: false }];
  const seats: CustomSeatSpec4p[] = [0, 1, 2, 3].map(() => ({
    hand: null,
    melds: [],
    river: [],
    kita_count: 0,
    score: 25_000,
  }));
  let parsedAnySeat = false;

  for (const line of lines) {
    const hdr = line.match(
      /^#\s*Futari\s+Table\s*\((\d)P\)\s*([ES])(\d)\s+Honba:(\d+)\s+Sticks:(\d+)/i,
    );
    if (hdr) {
      sanma = hdr[1] === '3';
      roundWind = hdr[2].toUpperCase() === 'S' ? 'south' : 'east';
      kyoku = Math.max(0, Number(hdr[3]) - 1);
      honba = Math.max(0, Number(hdr[4]));
      riichiSticks = Math.max(0, Number(hdr[5]));
      continue;
    }
    const doraM = line.match(/^Dora:\s*(\S+)/i);
    if (doraM) {
      const parsed = parseTilesMpsz(doraM[1]);
      if (!parsed || parsed.length < 1 || parsed.length > 5) return null;
      doraIndicators = parsed;
      continue;
    }
    const actM = line.match(/^ActiveSeat:\s*(\d)(?:\s+CallFrom:(\d))?/i);
    if (actM) {
      activeSeat = Number(actM[1]);
      callDiscarder = actM[2] !== undefined ? Number(actM[2]) : null;
      continue;
    }
    const seatM = line.match(/^Seat(\d):\s*(.+)$/i);
    if (seatM) {
      const idx = Number(seatM[1]);
      if (idx < 0 || idx > 3) return null;
      parsedAnySeat = true;
      for (const tok of seatM[2].split(/\s+/)) {
        const [k, v] = tok.split('=');
        if (!k || v === undefined) continue;
        const kl = k.toLowerCase();
        if (kl === 'score') {
          const n = Math.trunc(Number(v));
          if (Number.isFinite(n)) seats[idx].score = n;
        } else if (kl === 'hand') {
          const parsed = parseTilesMpsz(v);
          if (!parsed) return null;
          seats[idx].hand = parsed;
        } else if (kl === 'melds') {
          const parsed = parseMeldsToken(v);
          if (!parsed) return null;
          seats[idx].melds = parsed;
        } else if (kl === 'river') {
          const parsed = parseRiverMpsz(v);
          if (!parsed) return null;
          seats[idx].river = parsed;
        } else if (kl === 'kita') {
          const n = Math.trunc(Number(v));
          if (Number.isFinite(n)) seats[idx].kita_count = Math.max(0, Math.min(4, n));
        }
      }
    }
  }

  if (!parsedAnySeat) return null;
  const n = sanma ? 3 : 4;
  return {
    spec: {
      rules: { ...fallbackRules, sanma, sanma_kita: sanma, mode: 'normal' },
      round_wind: roundWind,
      kyoku: kyoku % n,
      honba,
      riichi_sticks: riichiSticks,
      active_seat: activeSeat % n,
      dora_indicators: doraIndicators,
      seats,
      call_window_discarder: callDiscarder !== null ? callDiscarder % n : null,
    },
  };
}
