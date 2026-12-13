/**
 * Bounded LRU cache with in-flight promise deduplication for `explainDiscardYaku` popover breakdowns.
 *
 * Prevents duplicate WASM breakdown jobs when hovering back and forth between `AvgWinPopover`
 * and `TenpaiWaitPopover` for the exact same hand/action/stance key.
 */

import type { DiscardYakuBreakdown } from '../engine/types';

const MAX_CACHE_ENTRIES = 128;
const breakdownCache = new Map<string, DiscardYakuBreakdown>();
const inFlightRequests = new Map<string, Promise<DiscardYakuBreakdown>>();

export function getCachedBreakdown(key: string): DiscardYakuBreakdown | undefined {
  const val = breakdownCache.get(key);
  if (val !== undefined) {
    // Refresh LRU recency
    breakdownCache.delete(key);
    breakdownCache.set(key, val);
  }
  return val;
}

export function setCachedBreakdown(key: string, val: DiscardYakuBreakdown): void {
  if (breakdownCache.has(key)) {
    breakdownCache.delete(key);
  } else if (breakdownCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = breakdownCache.keys().next().value;
    if (oldest !== undefined) breakdownCache.delete(oldest);
  }
  breakdownCache.set(key, val);
}

/**
 * Resolves a breakdown from cache or coalesces concurrent requests for the same `key`.
 */
export function loadBreakdownCached(
  key: string,
  fetcher: () => Promise<DiscardYakuBreakdown>,
): Promise<DiscardYakuBreakdown> {
  const hit = getCachedBreakdown(key);
  if (hit !== undefined) {
    return Promise.resolve(hit);
  }
  const existing = inFlightRequests.get(key);
  if (existing) {
    return existing;
  }
  const promise = fetcher()
    .then((res) => {
      setCachedBreakdown(key, res);
      return res;
    })
    .finally(() => {
      inFlightRequests.delete(key);
    });
  inFlightRequests.set(key, promise);
  return promise;
}

/** Clears the cache (used in unit tests). */
export function clearBreakdownCache(): void {
  breakdownCache.clear();
  inFlightRequests.clear();
}
