import { tileAkadoraBit, type HandRecord, type Tile, type TurnLogEntry } from './types';

/** Default maximum shanten for analytical EV review. */
export const MAX_REVIEW_EV_SHANTEN = 3;

/** Minimum EV loss (in points) considered a notable mistake. */
export const MISTAKE_EV_LOSS_THRESHOLD = 15;

/**
 * Counts visible tile kinds outside the player's hand (dora indicator + discard river)
 * along with the visible akadora bitmask.
 */
export function buildVisibleStats(
  doraIndicator: Tile,
  discards: readonly { tile: Tile }[],
  extraVisibleTiles: readonly Tile[] = [],
): { vis: number[]; visAka: number } {
  const vis = new Array<number>(34).fill(0);
  let visAka = 0;
  vis[doraIndicator.kind] += 1;
  visAka |= tileAkadoraBit(doraIndicator);
  for (const d of discards) {
    vis[d.tile.kind] += 1;
    visAka |= tileAkadoraBit(d.tile);
  }
  for (const t of extraVisibleTiles) {
    vis[t.kind] += 1;
    visAka |= tileAkadoraBit(t);
  }
  return { vis, visAka };
}

/** Returns true if a logged turn is eligible for analytical EV evaluation. */
export function isTurnAnalyzable(entry: TurnLogEntry, maxShanten = MAX_REVIEW_EV_SHANTEN): boolean {
  return !entry.was_riichi_locked && entry.shanten_before <= maxShanten;
}

/** Returns true if a logged turn recorded an EV mistake. */
export function isMistakeTurn(entry: TurnLogEntry): boolean {
  if (entry.was_riichi_locked || !entry.ev_computed) return false;
  return (
    entry.ev_loss >= MISTAKE_EV_LOSS_THRESHOLD ||
    (entry.grade !== null && entry.grade !== 'optimal' && entry.grade !== 'excellent')
  );
}

/** Counts the number of EV mistake turns in a turn log. */
export function countMistakesInTurns(turns: readonly TurnLogEntry[]): number {
  let count = 0;
  for (const tr of turns) {
    if (isMistakeTurn(tr)) count += 1;
  }
  return count;
}

/** Returns true if a saved hand record has at least one EV-analyzed non-riichi turn. */
export function hasEvAnalysis(rec: HandRecord): boolean {
  if (rec.turn_log && rec.turn_log.length > 0) {
    return rec.turn_log.some((tr) => !tr.was_riichi_locked && tr.ev_computed);
  }
  return rec.total_ev_loss > 0;
}
