import type { DiscardYakuBreakdown } from '../engine/types';

const MAX_CACHE_ENTRIES = 128;
const breakdownCache = new Map<string, DiscardYakuBreakdown>();

export function getCachedBreakdown(key: string): DiscardYakuBreakdown | undefined {
  return breakdownCache.get(key);
}

export function setCachedBreakdown(key: string, val: DiscardYakuBreakdown): void {
  if (breakdownCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = breakdownCache.keys().next().value;
    if (oldest !== undefined) breakdownCache.delete(oldest);
  }
  breakdownCache.set(key, val);
}
