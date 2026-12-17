/**
 * Deterministic live MJAI event recorder for `Table4pView` (`vs. COM`).
 *
 * Diffs consecutive `RoundState4p` snapshots (one atomic turn action or call resolution at a time)
 * to produce canonical `ParsedKyoku` records compatible with Rust's `replay_kyoku_snapshots`
 * for both 4-player and 3-player (Sanma + `nukidora`) games.
 */

import {
  wall136DoraIndicators,
  type CalledMeld,
  type ParsedKyoku,
  type RoundState4p,
  type Tile,
  type Wind,
} from './types';

function windToMjai(w: Wind): string {
  switch (w) {
    case 'south':
      return 'S';
    case 'west':
      return 'W';
    case 'north':
      return 'N';
    default:
      return 'E';
  }
}

/** Formats a `Tile` in canonical MJAI notation (`"1m".."9m"`, `"5mr"`, `"E"`, `"S"`, `"W"`, `"N"`, `"P"`, `"F"`, `"C"`). */
export function tileToMjai(tile: Tile): string {
  const k = tile.kind;
  if (k < 9) {
    return tile.is_red && k === 4 ? '5mr' : `${k + 1}m`;
  }
  if (k < 18) {
    return tile.is_red && k === 13 ? '5pr' : `${k - 8}p`;
  }
  if (k < 27) {
    return tile.is_red && k === 22 ? '5sr' : `${k - 17}s`;
  }
  const honors = ['E', 'S', 'W', 'N', 'P', 'F', 'C'];
  return honors[k - 27] ?? '?';
}

function buildOpenCallMjaiEvent(
  caller: number,
  discarder: number,
  offered: Tile,
  meld: CalledMeld,
): Record<string, unknown> | null {
  if (meld.kind === 'chi') {
    const consumed: string[] = [];
    for (let off = 0; off < 3; off++) {
      const tk = meld.start + off;
      if (tk === meld.called_tile.kind) continue;
      const isRed = (meld.red_mask & (1 << off)) !== 0;
      consumed.push(tileToMjai({ kind: tk, is_red: isRed }));
    }
    return {
      type: 'chi',
      actor: caller,
      target: discarder,
      pai: tileToMjai(offered),
      consumed: consumed.slice(0, 2),
    };
  }
  if (meld.kind === 'pon') {
    const handReds = Math.max(0, meld.red_count - (offered.is_red ? 1 : 0));
    const consumed =
      handReds > 0
        ? [
            tileToMjai({ kind: meld.tile, is_red: true }),
            tileToMjai({ kind: meld.tile, is_red: false }),
          ]
        : [
            tileToMjai({ kind: meld.tile, is_red: false }),
            tileToMjai({ kind: meld.tile, is_red: false }),
          ];
    return {
      type: 'pon',
      actor: caller,
      target: discarder,
      pai: tileToMjai(offered),
      consumed,
    };
  }
  if (meld.kind === 'daiminkan') {
    const handReds = Math.max(0, meld.red_count - (offered.is_red ? 1 : 0));
    const norm = tileToMjai({ kind: meld.tile, is_red: false });
    const consumed =
      handReds > 0
        ? [tileToMjai({ kind: meld.tile, is_red: true }), norm, norm]
        : [norm, norm, norm];
    return {
      type: 'daiminkan',
      actor: caller,
      target: discarder,
      pai: tileToMjai(offered),
      consumed,
    };
  }
  return null;
}

function uradoraMarkersMjai(round: RoundState4p): string[] {
  const wallLen = round.wall.tiles.length || 136;
  const start = Math.max(0, wallLen - 5);
  const n = Math.min(5, Math.max(1, round.wall.dora_count));
  return round.wall.tiles.slice(start, start + n).map((t) => tileToMjai(t));
}

export class LiveRoundRecorder {
  readonly kyokuIndex: number;
  readonly roundWind: Wind;
  readonly kyokuNumber: number;
  readonly dealer: number;
  readonly honba: number;
  readonly kyotaku: number;
  readonly startScores: [number, number, number, number];
  readonly doraMarkers: Tile[];
  readonly events: Record<string, unknown>[];
  private emittedDoraCount: number;
  private finalized = false;

  constructor(initialRound: RoundState4p, kyokuIndex: number) {
    this.kyokuIndex = kyokuIndex;
    this.roundWind = initialRound.round_wind;
    this.kyokuNumber = initialRound.kyoku + 1;
    this.dealer = initialRound.dealer;
    this.honba = initialRound.honba;
    this.kyotaku = initialRound.riichi_sticks;
    this.startScores = [
      initialRound.seats[0].score,
      initialRound.seats[1].score,
      initialRound.seats[2].score,
      initialRound.seats[3].score,
    ];

    const playerCount = initialRound.rules.sanma ? 3 : 4;
    const tehais: [string[], string[], string[], string[]] = [[], [], [], []];
    for (let s = 0; s < playerCount; s++) {
      for (let i = 0; i < 13; i++) {
        const t = initialRound.wall.tiles[s * 13 + i];
        if (t) tehais[s].push(tileToMjai(t));
      }
    }

    const initDora = wall136DoraIndicators(initialRound.wall);
    const firstDora = initDora[0] ?? { kind: 0, is_red: false };
    this.doraMarkers = [firstDora];
    this.emittedDoraCount = 1;

    this.events = [
      {
        type: 'start_kyoku',
        bakaze: windToMjai(initialRound.round_wind),
        dora_marker: tileToMjai(firstDora),
        kyoku: initialRound.kyoku + 1,
        honba: initialRound.honba,
        kyotaku: initialRound.riichi_sticks,
        oya: initialRound.dealer,
        scores: [...this.startScores],
        tehais,
      },
    ];

    const firstDraw = initialRound.seats[initialRound.dealer]?.last_draw;
    if (firstDraw) {
      this.events.push({
        type: 'tsumo',
        actor: initialRound.dealer,
        pai: tileToMjai(firstDraw),
      });
    }
  }

  private emitNewDora(round: RoundState4p): void {
    const all = wall136DoraIndicators(round.wall);
    while (this.emittedDoraCount < round.wall.dora_count) {
      const dt = all[this.emittedDoraCount];
      if (dt) {
        this.doraMarkers.push(dt);
        this.events.push({ type: 'dora', dora_marker: tileToMjai(dt) });
      }
      this.emittedDoraCount += 1;
    }
  }

  /**
   * Records a single atomic transition (`prev` -> `next`).
   * Returns a completed `ParsedKyoku` once `next.phase.phase === 'round_over'`, or `null` while in progress.
   */
  recordTransition(prev: RoundState4p, next: RoundState4p): ParsedKyoku | null {
    if (this.finalized) return null;

    if (prev.phase.phase === 'awaiting_turn_action') {
      const seat = prev.phase.seat;
      const prevSt = prev.seats[seat];
      const nextSt = next.seats[seat];

      if (next.phase.phase === 'round_over') {
        const out = next.phase.outcome;
        if (out.type === 'tsumo') {
          this.events.push({
            type: 'hora',
            actor: out.winner,
            target: out.winner,
            deltas: [...out.point_deltas],
            ura_markers: next.seats[out.winner].riichi_turn != null ? uradoraMarkersMjai(next) : [],
          });
        } else if (out.type === 'abortive_draw') {
          this.events.push({
            type: 'ryukyoku',
            deltas: [0, 0, 0, 0],
            reason: out.kind === 'kyuushu_kyuuhai' ? 'yao9' : out.kind,
          });
        }
        return this.finalize(next);
      }

      if (nextSt.river.length > prevSt.river.length) {
        const rt = nextSt.river[nextSt.river.length - 1];
        if (rt) {
          if (rt.is_riichi) {
            this.events.push({ type: 'reach', actor: seat });
          }
          this.events.push({
            type: 'dahai',
            actor: seat,
            pai: tileToMjai(rt.tile),
            tsumogiri: !rt.is_tedashi,
          });
        }
      } else if ((nextSt.kita_tiles?.length ?? 0) > (prevSt.kita_tiles?.length ?? 0)) {
        this.events.push({ type: 'nukidora', actor: seat, pai: 'N' });
        if (next.phase.phase === 'awaiting_turn_action' && nextSt.last_draw) {
          this.events.push({ type: 'tsumo', actor: seat, pai: tileToMjai(nextSt.last_draw) });
        }
      } else if (nextSt.melds.length > prevSt.melds.length) {
        const meld = nextSt.melds[nextSt.melds.length - 1];
        if (meld && meld.kind === 'ankan') {
          const norm = tileToMjai({ kind: meld.tile, is_red: false });
          const consumed =
            meld.red_count > 0
              ? [tileToMjai({ kind: meld.tile, is_red: true }), norm, norm, norm]
              : [norm, norm, norm, norm];
          this.events.push({ type: 'ankan', actor: seat, consumed });
          this.emitNewDora(next);
          if (next.phase.phase === 'awaiting_turn_action' && nextSt.last_draw) {
            this.events.push({ type: 'tsumo', actor: seat, pai: tileToMjai(nextSt.last_draw) });
          }
        }
      } else {
        // Kakan upgrades an existing Pon meld in-place
        const upgraded = nextSt.melds.find(
          (m, idx) => m.kind === 'kakan' && prevSt.melds[idx]?.kind === 'pon',
        );
        if (upgraded && upgraded.kind === 'kakan') {
          const prevPon = prevSt.melds.find((m) => m.kind === 'pon' && m.tile === upgraded.tile);
          const prevReds = prevPon && prevPon.kind === 'pon' ? prevPon.red_count : 0;
          const addedIsRed = upgraded.red_count > prevReds;
          const norm = tileToMjai({ kind: upgraded.tile, is_red: false });
          this.events.push({
            type: 'kakan',
            actor: seat,
            pai: tileToMjai({ kind: upgraded.tile, is_red: addedIsRed }),
            consumed: [norm, norm, norm],
          });
          this.emitNewDora(next);
          if (next.phase.phase === 'awaiting_turn_action' && nextSt.last_draw) {
            this.events.push({ type: 'tsumo', actor: seat, pai: tileToMjai(nextSt.last_draw) });
          }
        }
      }
      return null;
    }

    if (prev.phase.phase === 'awaiting_calls') {
      const { discarder, tile, pending_riichi, is_chankan } = prev.phase;

      if (next.phase.phase === 'round_over') {
        const out = next.phase.outcome;
        if (out.type === 'ron') {
          out.winners.forEach((rw, idx) => {
            this.events.push({
              type: 'hora',
              actor: rw.seat,
              target: out.loser,
              deltas: idx === 0 ? [...out.point_deltas] : null,
              ura_markers: next.seats[rw.seat].riichi_turn != null ? uradoraMarkersMjai(next) : [],
            });
          });
        } else if (out.type === 'exhaustive_draw') {
          if (pending_riichi && !is_chankan) {
            this.events.push({ type: 'reach_accepted', actor: discarder });
          }
          this.emitNewDora(next);
          this.events.push({
            type: 'ryukyoku',
            deltas: [...out.point_deltas],
            reason: 'exhaustive',
          });
        } else if (out.type === 'abortive_draw') {
          if (pending_riichi && !is_chankan && out.kind !== 'sanchahou') {
            this.events.push({ type: 'reach_accepted', actor: discarder });
          }
          this.events.push({
            type: 'ryukyoku',
            deltas: [0, 0, 0, 0],
            reason: out.kind,
          });
        }
        return this.finalize(next);
      }

      if (pending_riichi && !is_chankan) {
        this.events.push({ type: 'reach_accepted', actor: discarder });
      }
      this.emitNewDora(next);

      if (next.phase.phase === 'awaiting_turn_action') {
        const { seat: nextSeat, after_rinshan, after_call } = next.phase;
        const nextSt = next.seats[nextSeat];
        if (after_call) {
          const meld = nextSt.melds[nextSt.melds.length - 1];
          if (meld) {
            const ev = buildOpenCallMjaiEvent(nextSeat, discarder, tile, meld);
            if (ev) this.events.push(ev);
          }
        } else if (after_rinshan) {
          if (!is_chankan) {
            const meld = nextSt.melds[nextSt.melds.length - 1];
            if (meld) {
              const ev = buildOpenCallMjaiEvent(nextSeat, discarder, tile, meld);
              if (ev) this.events.push(ev);
            }
          }
          if (nextSt.last_draw) {
            this.events.push({ type: 'tsumo', actor: nextSeat, pai: tileToMjai(nextSt.last_draw) });
          }
        } else if (nextSt.last_draw) {
          this.events.push({ type: 'tsumo', actor: nextSeat, pai: tileToMjai(nextSt.last_draw) });
        }
      }
    }

    return null;
  }

  /** Returns true once at least one discard, call, Kita, or Kan has been recorded beyond initial deal/draw. */
  hasActions(): boolean {
    return this.events.some(
      (ev) =>
        ev.type === 'dahai' ||
        ev.type === 'chi' ||
        ev.type === 'pon' ||
        ev.type === 'daiminkan' ||
        ev.type === 'ankan' ||
        ev.type === 'kakan' ||
        ev.type === 'nukidora' ||
        ev.type === 'hora' ||
        ev.type === 'ryukyoku',
    );
  }

  /**
   * Produces a non-finalized `ParsedKyoku` snapshot of an in-progress round so partially-played
   * games can be saved to IndexedDB and replayed immediately in `LogReviewView`.
   */
  snapshotInProgress(currentRound: RoundState4p): ParsedKyoku {
    return {
      index: this.kyokuIndex,
      round_wind: this.roundWind,
      kyoku_number: this.kyokuNumber,
      dealer: this.dealer,
      honba: this.honba,
      kyotaku: this.kyotaku,
      start_scores: [...this.startScores],
      end_scores: [
        currentRound.seats[0].score,
        currentRound.seats[1].score,
        currentRound.seats[2].score,
        currentRound.seats[3].score,
      ],
      dora_markers: [...this.doraMarkers],
      events: [...this.events],
    };
  }

  private finalize(endRound: RoundState4p): ParsedKyoku {
    this.finalized = true;
    this.events.push({ type: 'end_kyoku' });
    return {
      index: this.kyokuIndex,
      round_wind: this.roundWind,
      kyoku_number: this.kyokuNumber,
      dealer: this.dealer,
      honba: this.honba,
      kyotaku: this.kyotaku,
      start_scores: [...this.startScores],
      end_scores: [
        endRound.seats[0].score,
        endRound.seats[1].score,
        endRound.seats[2].score,
        endRound.seats[3].score,
      ],
      dora_markers: [...this.doraMarkers],
      events: [...this.events],
    };
  }
}
