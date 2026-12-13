/**
 * Module-scoped UI coordination store for floating table popovers:
 * - Single-active-popover bus ensuring only one hover/pinned popover is visible at a time.
 * - Synchronized Optimal Dama vs. Pure Dama comparison mode (`useSyncExternalStore`).
 */

import { useSyncExternalStore } from 'react';

export type DamaComparisonMode = 'optimal' | 'pure';

let nextPopoverId = 1;
export function allocPopoverId(): number {
  return nextPopoverId++;
}

type ActiveListener = (activeId: number) => void;
const activeListeners = new Set<ActiveListener>();

/**
 * Notifies all mounted table/card popovers (`AvgWinPopover`, `TenpaiWaitPopover`, `UkeirePopover`)
 * that `id` is now the single active popover so any previously open/pinned popover closes cleanly.
 */
export function claimActivePopover(id: number): void {
  for (const listener of activeListeners) {
    listener(id);
  }
}

export function subscribeActivePopover(listener: ActiveListener): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

let currentDamaMode: DamaComparisonMode = 'optimal';
const damaModeListeners = new Set<() => void>();

export function getDamaComparisonMode(): DamaComparisonMode {
  return currentDamaMode;
}

export function setDamaComparisonMode(mode: DamaComparisonMode): void {
  if (currentDamaMode === mode) return;
  currentDamaMode = mode;
  for (const listener of damaModeListeners) {
    listener();
  }
}

function subscribeDamaMode(listener: () => void): () => void {
  damaModeListeners.add(listener);
  return () => {
    damaModeListeners.delete(listener);
  };
}

/**
 * Shared Dama comparison mode (`'optimal'` vs `'pure'`) synced across all `AvgWinPopover` and
 * `TenpaiWaitPopover` instances so switching modes in one popover persists when hovering another.
 */
export function useDamaComparisonMode(): [DamaComparisonMode, (mode: DamaComparisonMode) => void] {
  const mode = useSyncExternalStore(subscribeDamaMode, getDamaComparisonMode);
  return [mode, setDamaComparisonMode];
}
