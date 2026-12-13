/**
 * Pure tile, visibility-accounting, Ankan-quad, and turn-log grading utilities shared by
 * PlayView, HandReviewView, HandEditorView, and DetailedAnalysisView.
 */

import { kindToMpsz, tileAkadoraBit, type HandRecord, type Tile, type TurnLogEntry } from './types';

/** Default maximum shanten for analytical EV review. */
export const MAX_REVIEW_EV_SHANTEN = 3;

/** Minimum EV loss (in points) considered a notable mistake. */
export const MISTAKE_EV_LOSS_THRESHOLD = 15;

/**
 * Counts visible tile kinds outside the player's hand (dora indicators + discard river +
 * optional extra visible tiles such as extracted Kita or locked Ankan quads) along with
 * the visible akadora bitmask.
 */
export function buildVisibleStats(
  doraIndicators: Tile | readonly Tile[],
  discards: readonly { tile: Tile }[],
  extraVisibleTiles: readonly Tile[] = [],
  lockedMeldTiles: readonly Tile[] = [],
): { vis: number[]; visAka: number } {
  const vis = new Array<number>(34).fill(0);
  let visAka = 0;
  const doraList = Array.isArray(doraIndicators) ? doraIndicators : [doraIndicators];
  for (const ind of doraList) {
    vis[ind.kind] += 1;
    visAka |= tileAkadoraBit(ind);
  }
  for (const d of discards) {
    vis[d.tile.kind] += 1;
    visAka |= tileAkadoraBit(d.tile);
  }
  for (const t of extraVisibleTiles) {
    vis[t.kind] += 1;
    visAka |= tileAkadoraBit(t);
  }
  for (const t of lockedMeldTiles) {
    vis[t.kind] = Math.min(4, vis[t.kind] + 1);
  }
  return { vis, visAka };
}

/** Computes the 3-bit akadora mask (0m/0p/0s) contained within locked Ankan quads. */
export function ankanAkadoraMask(ankans: readonly (readonly Tile[])[]): number {
  let mask = 0;
  for (const quad of ankans) {
    for (const t of quad) {
      mask |= tileAkadoraBit(t);
    }
  }
  return mask;
}

/** Builds a 4-tile locked Ankan quad with any red 5 placed in one of the center face-up slots. */
export function buildAnkanQuad(tile: Tile): Tile[] {
  const normal: Tile = { kind: tile.kind, is_red: false };
  if (tile.is_red) {
    return [normal, { kind: tile.kind, is_red: true }, { ...normal }, { ...normal }];
  }
  return [normal, { ...normal }, { ...normal }, { ...normal }];
}

/** Encodes locked Ankan quads as compact MPSZ (1 tile per quad; red 5s use `0m`/`0p`/`0s`). */
export function encodeAnkansMpsz(ankans: readonly (readonly Tile[])[]): string {
  return ankans
    .filter((q) => q.length > 0)
    .map((q) =>
      kindToMpsz(
        q[0].kind,
        q.some((t) => t.is_red),
      ),
    )
    .join('');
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
