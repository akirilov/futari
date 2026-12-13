/**
 * Shared floating-popover infrastructure for EV table & review breakdown popovers
 * (`AvgWinPopover`, `TenpaiWaitPopover`, and `UkeirePopover`).
 *
 * Centralizes:
 * - Viewport-clamped fixed positioning via `createPortal` (preferring above & right-aligned)
 * - Hover delay, click-to-pin, outside-click & `Escape` dismissal, and single-active-popover bus
 * - Keyboard focus/blur handling that preserves focus when tabbing into interactive popover controls
 * - Primitive-keyed async breakdown loading backed by `loadBreakdownCached` (LRU + in-flight dedup)
 */

import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DiscardYakuBreakdown } from '../engine/types';
import { getCachedBreakdown, loadBreakdownCached } from './breakdownCache';
import {
  allocPopoverId,
  claimActivePopover,
  subscribeActivePopover,
  useDamaComparisonMode,
  type DamaComparisonMode,
} from './popoverState';

export interface StanceComparisonConfig {
  riichiLabel: string;
  riichiValue: number;
  damaValue: number;
  riichiCacheKey: string;
  damaCacheKey: string;
  loadRiichi: () => Promise<DiscardYakuBreakdown>;
  loadDama: () => Promise<DiscardYakuBreakdown>;
  pureDamaValue?: number;
  pureDamaCacheKey?: string;
  loadPureDama?: () => Promise<DiscardYakuBreakdown>;
}

export interface UseFloatingPopoverOptions {
  /** Whether the popover can open (e.g., UkeirePopover disables when ukeireTiles is empty). */
  enabled?: boolean;
  /** Optional callback invoked right when the popover opens (after hover delay, if any). */
  onOpen?: () => void;
  /** Optional predicate returning true when hover delay should be skipped (e.g., cache hit). */
  skipDelay?: () => boolean;
  /** Values whose change should trigger a layout reposition while open. */
  repositionDeps?: readonly unknown[];
}

export function useFloatingPopover<TTrigger extends HTMLElement = HTMLButtonElement>(
  options: UseFloatingPopoverOptions = {},
) {
  const { enabled = true, onOpen, skipDelay, repositionDeps = [] } = options;
  const [open, setOpen] = useState(false);
  const [popoverId] = useState(() => allocPopoverId());
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const triggerRef = useRef<TTrigger | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const pinnedRef = useRef<boolean>(false);
  const pointerDownRef = useRef<boolean>(false);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const skipDelayRef = useRef(skipDelay);
  skipDelayRef.current = skipDelay;

  const cancelTimers = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const closeNow = useCallback(() => {
    cancelTimers();
    pinnedRef.current = false;
    setOpen(false);
  }, [cancelTimers]);

  const openNow = useCallback(
    (delayMs = 0) => {
      if (!enabled) return;
      cancelTimers();
      const shouldDelay = delayMs > 0 && !(skipDelayRef.current?.() ?? false);
      if (shouldDelay) {
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null;
          claimActivePopover(popoverId);
          setOpen(true);
          onOpenRef.current?.();
        }, delayMs);
      } else {
        claimActivePopover(popoverId);
        setOpen(true);
        onOpenRef.current?.();
      }
    },
    [cancelTimers, enabled, popoverId],
  );

  const togglePin = useCallback(() => {
    if (!enabled) return;
    pointerDownRef.current = false;
    if (open && pinnedRef.current) {
      closeNow();
    } else {
      pinnedRef.current = true;
      openNow(0);
    }
  }, [closeNow, enabled, open, openNow]);

  const scheduleClose = useCallback(() => {
    cancelTimers();
    if (pinnedRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 120);
  }, [cancelTimers]);

  const clearPointerListeners = useCallback(() => {
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
  }, []);

  const handleTriggerPointerDown = useCallback(() => {
    clearPointerListeners();
    pointerDownRef.current = true;
    const clearPointerDown = () => {
      pointerDownRef.current = false;
      clearPointerListeners();
    };
    window.addEventListener('pointerup', clearPointerDown);
    window.addEventListener('pointercancel', clearPointerDown);
    pointerCleanupRef.current = () => {
      window.removeEventListener('pointerup', clearPointerDown);
      window.removeEventListener('pointercancel', clearPointerDown);
    };
  }, [clearPointerListeners]);

  const handleTriggerFocus = useCallback(() => {
    if (pointerDownRef.current) {
      pointerDownRef.current = false;
      return;
    }
    openNow(0);
  }, [openNow]);

  /**
   * Keep the popover open when keyboard focus moves between the trigger and an interactive
   * control inside the portal (e.g., tabbing into the Dama / Pure Dama toggle buttons).
   */
  const handleBlur = useCallback(
    (e: React.FocusEvent<HTMLElement>) => {
      const nextTarget = e.relatedTarget as Node | null;
      if (
        nextTarget &&
        (triggerRef.current?.contains(nextTarget) || popoverRef.current?.contains(nextTarget))
      ) {
        return;
      }
      pointerDownRef.current = false;
      scheduleClose();
    },
    [scheduleClose],
  );

  useEffect(
    () =>
      subscribeActivePopover((activeId) => {
        if (activeId !== popoverId) {
          cancelTimers();
          pinnedRef.current = false;
          setOpen(false);
        }
      }),
    [cancelTimers, popoverId],
  );

  useEffect(() => {
    if (!enabled) {
      closeNow();
    }
  }, [closeNow, enabled]);

  useEffect(
    () => () => {
      cancelTimers();
      clearPointerListeners();
    },
    [cancelTimers, clearPointerListeners],
  );

  const reposition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const popEl = popoverRef.current;
    if (!triggerEl || !popEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const popRect = popEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const gap = 8;

    let top = rect.top - popRect.height - gap;
    if (top < margin) {
      top = rect.bottom + gap;
    }
    if (top + popRect.height > vh - margin) {
      top = Math.max(margin, vh - popRect.height - margin);
    }

    let left = rect.right - popRect.width;
    if (left < margin) {
      left = rect.left;
    }
    if (left + popRect.width > vw - margin) {
      left = Math.max(margin, vw - popRect.width - margin);
    }

    setCoords({ top, left, ready: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    reposition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reposition, ...repositionDeps]);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => reposition();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      pinnedRef.current = false;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        pinnedRef.current = false;
        setOpen(false);
      }
    };
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, reposition]);

  return {
    open,
    coords,
    triggerRef,
    popoverRef,
    openNow,
    closeNow,
    togglePin,
    scheduleClose,
    cancelTimers,
    handleTriggerPointerDown,
    handleTriggerFocus,
    handleBlur,
  };
}

export interface UseBreakdownLoaderResult {
  data: DiscardYakuBreakdown | null;
  riichiData: DiscardYakuBreakdown | null;
  damaData: DiscardYakuBreakdown | null;
  pureDamaData: DiscardYakuBreakdown | null;
  loading: boolean;
  loadingPure: boolean;
  damaMode: DamaComparisonMode;
  setDamaMode: (mode: DamaComparisonMode) => void;
  hasPureDamaOption: boolean;
  isAlreadyCached: () => boolean;
  ensureLoaded: () => void;
  ensurePureDamaLoaded: () => void;
}

/**
 * Shared breakdown data hook for `AvgWinPopover` and `TenpaiWaitPopover`.
 *
 * Depends strictly on primitive cache-key strings (never the parent's freshly constructed
 * `stanceComparison` object literal) so unrelated parent re-renders cannot reset `loading`
 * mid-flight or duplicate WASM `explain_discard_yaku` calls.
 */
export function useBreakdownLoader(
  cacheKey: string,
  loadBreakdown: () => Promise<DiscardYakuBreakdown>,
  stanceComparison?: StanceComparisonConfig,
): UseBreakdownLoaderResult {
  const hasStance = Boolean(stanceComparison);
  const riichiCacheKey = stanceComparison?.riichiCacheKey ?? '';
  const damaCacheKey = stanceComparison?.damaCacheKey ?? '';
  const pureDamaCacheKey = stanceComparison?.pureDamaCacheKey ?? '';
  const hasPureDamaOption = Boolean(pureDamaCacheKey && stanceComparison?.loadPureDama);

  const combinedKey = hasStance
    ? `${riichiCacheKey}|${damaCacheKey}|${pureDamaCacheKey}`
    : cacheKey;

  const [data, setData] = useState<DiscardYakuBreakdown | null>(
    () => getCachedBreakdown(cacheKey) ?? null,
  );
  const [riichiData, setRiichiData] = useState<DiscardYakuBreakdown | null>(() =>
    riichiCacheKey ? (getCachedBreakdown(riichiCacheKey) ?? null) : null,
  );
  const [damaData, setDamaData] = useState<DiscardYakuBreakdown | null>(() =>
    damaCacheKey ? (getCachedBreakdown(damaCacheKey) ?? null) : null,
  );
  const [pureDamaData, setPureDamaData] = useState<DiscardYakuBreakdown | null>(() =>
    pureDamaCacheKey ? (getCachedBreakdown(pureDamaCacheKey) ?? null) : null,
  );
  const [loading, setLoading] = useState(false);
  const [loadingPure, setLoadingPure] = useState(false);
  const [damaMode, setDamaMode] = useDamaComparisonMode();

  const activeKeyRef = useRef<string>(combinedKey);
  const loadersRef = useRef({
    loadBreakdown,
    loadRiichi: stanceComparison?.loadRiichi,
    loadDama: stanceComparison?.loadDama,
    loadPureDama: stanceComparison?.loadPureDama,
  });
  loadersRef.current = {
    loadBreakdown,
    loadRiichi: stanceComparison?.loadRiichi,
    loadDama: stanceComparison?.loadDama,
    loadPureDama: stanceComparison?.loadPureDama,
  };

  useEffect(() => {
    activeKeyRef.current = combinedKey;
    setLoadingPure(false);
    if (hasStance) {
      setRiichiData(riichiCacheKey ? (getCachedBreakdown(riichiCacheKey) ?? null) : null);
      setDamaData(damaCacheKey ? (getCachedBreakdown(damaCacheKey) ?? null) : null);
      setPureDamaData(pureDamaCacheKey ? (getCachedBreakdown(pureDamaCacheKey) ?? null) : null);
    } else {
      setData(getCachedBreakdown(cacheKey) ?? null);
    }
    setLoading(false);
  }, [cacheKey, combinedKey, damaCacheKey, hasStance, pureDamaCacheKey, riichiCacheKey]);

  const isAlreadyCached = useCallback((): boolean => {
    if (hasStance) {
      const baseCached = Boolean(
        riichiCacheKey &&
        damaCacheKey &&
        getCachedBreakdown(riichiCacheKey) &&
        getCachedBreakdown(damaCacheKey),
      );
      if (damaMode === 'pure' && pureDamaCacheKey) {
        return baseCached && Boolean(getCachedBreakdown(pureDamaCacheKey));
      }
      return baseCached;
    }
    return Boolean(getCachedBreakdown(cacheKey));
  }, [cacheKey, damaCacheKey, damaMode, hasStance, pureDamaCacheKey, riichiCacheKey]);

  const ensureLoaded = useCallback(() => {
    const reqKey = combinedKey;
    if (hasStance) {
      const loadR = loadersRef.current.loadRiichi;
      const loadD = loadersRef.current.loadDama;
      if (!loadR || !loadD || !riichiCacheKey || !damaCacheKey) return;
      const cR = getCachedBreakdown(riichiCacheKey);
      const cD = getCachedBreakdown(damaCacheKey);
      if (cR && cD) {
        setRiichiData(cR);
        setDamaData(cD);
        setLoading(false);
        return;
      }
      setLoading(true);
      void Promise.all([
        loadBreakdownCached(riichiCacheKey, loadR),
        loadBreakdownCached(damaCacheKey, loadD),
      ])
        .then(([rRes, dRes]) => {
          if (activeKeyRef.current === reqKey) {
            setRiichiData(rRes);
            setDamaData(dRes);
            setLoading(false);
          }
        })
        .catch(() => {
          if (activeKeyRef.current === reqKey) {
            setLoading(false);
          }
        });
      return;
    }

    const cached = getCachedBreakdown(cacheKey);
    if (cached) {
      setData(cached);
      setLoading(false);
      return;
    }
    setLoading(true);
    void loadBreakdownCached(cacheKey, () => loadersRef.current.loadBreakdown())
      .then((res) => {
        if (activeKeyRef.current === reqKey) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (activeKeyRef.current === reqKey) {
          setLoading(false);
        }
      });
  }, [cacheKey, combinedKey, damaCacheKey, hasStance, riichiCacheKey]);

  const ensurePureDamaLoaded = useCallback(() => {
    const loadPure = loadersRef.current.loadPureDama;
    if (!pureDamaCacheKey || !loadPure) return;
    const reqKey = combinedKey;
    const cached = getCachedBreakdown(pureDamaCacheKey);
    if (cached) {
      setPureDamaData(cached);
      setLoadingPure(false);
      return;
    }
    setLoadingPure(true);
    void loadBreakdownCached(pureDamaCacheKey, loadPure)
      .then((res) => {
        if (activeKeyRef.current === reqKey) {
          setPureDamaData(res);
          setLoadingPure(false);
        }
      })
      .catch(() => {
        if (activeKeyRef.current === reqKey) {
          setLoadingPure(false);
        }
      });
  }, [combinedKey, pureDamaCacheKey]);

  return {
    data,
    riichiData,
    damaData,
    pureDamaData,
    loading,
    loadingPure,
    damaMode,
    setDamaMode,
    hasPureDamaOption,
    isAlreadyCached,
    ensureLoaded,
    ensurePureDamaLoaded,
  };
}
