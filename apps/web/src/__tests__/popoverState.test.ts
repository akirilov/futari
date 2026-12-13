import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearBreakdownCache,
  getCachedBreakdown,
  loadBreakdownCached,
  setCachedBreakdown,
} from '../components/breakdownCache';
import {
  allocPopoverId,
  claimActivePopover,
  getDamaComparisonMode,
  setDamaComparisonMode,
  subscribeActivePopover,
} from '../components/popoverState';
import type { DiscardYakuBreakdown } from '../engine/types';

const makeBreakdown = (avg: number): DiscardYakuBreakdown => ({
  win_prob: 0.25,
  avg_win_score: avg,
  avg_han: 3,
  avg_dora: 1,
  avg_akadora: 0,
  avg_uradora: 0,
  avg_kita_dora: 0,
  yaku: [],
  tenpai_prob: 0.5,
  avg_wait_outs: 6,
  waits: [],
});

describe('breakdownCache & popoverState', () => {
  beforeEach(() => {
    clearBreakdownCache();
    setDamaComparisonMode('optimal');
  });

  it('deduplicates concurrent in-flight loads and caches the resolved breakdown', async () => {
    const loader = vi.fn().mockResolvedValue(makeBreakdown(6400));
    const [a, b] = await Promise.all([
      loadBreakdownCached('k1', loader),
      loadBreakdownCached('k1', loader),
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(a.avg_win_score).toBe(6400);
    expect(b.avg_win_score).toBe(6400);
    expect(getCachedBreakdown('k1')?.avg_win_score).toBe(6400);
  });

  it('clears in-flight slot on rejection so subsequent calls can retry', async () => {
    const failing = vi.fn().mockRejectedValueOnce(new Error('cancelled'));
    await expect(loadBreakdownCached('k-err', failing)).rejects.toThrow('cancelled');
    expect(getCachedBreakdown('k-err')).toBeUndefined();

    const ok = vi.fn().mockResolvedValue(makeBreakdown(3900));
    const res = await loadBreakdownCached('k-err', ok);
    expect(res.avg_win_score).toBe(3900);
  });

  it('evicts least-recently-used entries past the cache cap while keeping touched entries', () => {
    for (let i = 0; i < 128; i++) {
      setCachedBreakdown(`key-${i}`, makeBreakdown(i));
    }
    // Touch key-0 so it becomes MRU
    expect(getCachedBreakdown('key-0')?.avg_win_score).toBe(0);
    // Insert one more entry -> key-1 (now LRU) should be evicted, key-0 preserved
    setCachedBreakdown('key-128', makeBreakdown(128));
    expect(getCachedBreakdown('key-0')?.avg_win_score).toBe(0);
    expect(getCachedBreakdown('key-1')).toBeUndefined();
    expect(getCachedBreakdown('key-128')?.avg_win_score).toBe(128);
  });

  it('enforces single-active-popover notifications and syncs DamaComparisonMode', () => {
    const id1 = allocPopoverId();
    const id2 = allocPopoverId();
    expect(id2).toBeGreaterThan(id1);

    const seen: (number | null)[] = [];
    const unsub = subscribeActivePopover((active) => seen.push(active));
    claimActivePopover(id1);
    claimActivePopover(id2);
    unsub();
    expect(seen).toEqual([id1, id2]);

    setDamaComparisonMode('pure');
    expect(getDamaComparisonMode()).toBe('pure');
  });
});
