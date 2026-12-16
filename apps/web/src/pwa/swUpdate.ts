/**
 * Deterministic PWA Service Worker update lifecycle manager for Futari.
 *
 * Replaces `virtual:pwa-register` / `workbox-window` to avoid three prompt-mode bugs:
 * 1. Uncontrolled tabs (first visit or hard refresh, where `controller === null`) never
 *    receive `controllerchange` and had `workbox._isUpdate === false`, making "Reload" a no-op.
 * 2. `workbox-window` classifies updates >60s after boot as `isExternal` and unsubscribes
 *    from `updatefound` after the first external update; `vite-plugin-pwa` also triggers
 *    `onNeedRefresh` on `installed` even when `sw-migrate.js` already called `skipWaiting()`.
 * 3. Manual browser reloads (`Cmd+R` / Refresh) overlap old and new documents so the browser
 *    keeps the waiting SW stuck unless single-client reloads explicitly promote it.
 */

export const SW_REFRESH_RACE_STORAGE_KEY = 'futari_sw_refresh_ts';
export const SW_RELOAD_PROMOTE_STORAGE_KEY = 'futari_sw_reload_promote_ts';
const DEFAULT_WAITING_SETTLE_MS = 150;
const DEFAULT_UPDATE_COOLDOWN_MS = 30_000;
const DEFAULT_RELOAD_FALLBACK_MS = 2_500;
const DEFAULT_REFRESH_RACE_TTL_MS = 5_000;
const DEFAULT_RELOAD_PROMOTE_WINDOW_MS = 4_000;
const DEFAULT_RELOAD_PROMOTE_COOLDOWN_MS = 10_000;
const BUILD_ID_PROBE_TIMEOUT_MS = 300;
const SINGLE_CLIENT_SKIP_TIMEOUT_MS = 400;

export interface SwUpdaterOptions {
  /** Called whenever the update banner should be shown (`true`) or hidden (`false`). */
  onUpdateAvailable: (available: boolean) => void;
  /** Called when an explicit reload/activation is in progress. */
  onApplyingChange?: (applying: boolean) => void;
  /** Gate registration (defaults to `import.meta.env.PROD`). */
  enabled?: boolean;
  /** Service Worker script URL (defaults to `'/sw.js'`). */
  swUrl?: string;
  /** Service Worker registration scope (defaults to `'/'`). */
  scope?: string;
  /** Minimum interval between automatic visibility/online update checks (ms). */
  updateCheckCooldownMs?: number;
  /** Settle delay before declaring a newly installed SW genuinely waiting (ms). */
  waitingSettleMs?: number;
  /** Safety timeout before forcing reload if SW activation events never fire (ms). */
  reloadFallbackMs?: number;
  /** Window for completing a single-client manual refresh race via `controllerchange` (ms). */
  refreshRaceTtlMs?: number;
  /** Build identifier for the currently running client bundle (suppresses false banners when waiting SW matches). */
  buildId?: string;
  /** Navigation type override for testing (`'reload' | 'navigate' | ...`). */
  navigationType?: string;
  /** Dependency-injection hooks for deterministic unit testing. */
  serviceWorker?: ServiceWorkerContainer;
  win?: Window;
  doc?: Document;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  reload?: () => void;
  now?: () => number;
}

export interface SwUpdaterController {
  /** Promotes the waiting Service Worker (if any) and reloads the page cleanly. */
  applyUpdate: () => Promise<void>;
  /** Triggers a throttled Service Worker update check against the server. */
  checkForUpdate: (force?: boolean) => Promise<void>;
  /** Detaches all listeners and timers (safe across React StrictMode / unmounts). */
  dispose: () => void;
}

function createNoopController(): SwUpdaterController {
  return {
    applyUpdate: async () => {},
    checkForUpdate: async () => {},
    dispose: () => {},
  };
}

function readAndConsumeRefreshRaceTs(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  now: () => number,
  ttlMs: number,
): number {
  if (!storage) return 0;
  try {
    const raw = storage.getItem(SW_REFRESH_RACE_STORAGE_KEY);
    if (!raw) return 0;
    storage.removeItem(SW_REFRESH_RACE_STORAGE_KEY);
    const ts = Number(raw);
    const current = now();
    if (Number.isFinite(ts) && current >= ts && current - ts <= ttlMs) {
      return current + ttlMs;
    }
  } catch {
    // Ignore storage access failures (e.g., restricted privacy mode)
  }
  return 0;
}

function detectNavigationType(win?: Window): string {
  try {
    const entries = win?.performance?.getEntriesByType?.('navigation');
    const first = entries && (entries[0] as PerformanceNavigationTiming | undefined);
    if (first?.type) return first.type;
  } catch {
    // Ignore unsupported performance API
  }
  return 'navigate';
}

function queryWorkerBuildId(worker: ServiceWorker): Promise<string | null> {
  if (typeof MessageChannel === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.onmessage = null;
      resolve(null);
    }, BUILD_ID_PROBE_TIMEOUT_MS);
    channel.port1.onmessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      const data = ev.data as { type?: string; buildId?: unknown } | null;
      resolve(
        data && data.type === 'FUTARI_BUILD_ID' && typeof data.buildId === 'string'
          ? data.buildId
          : null,
      );
    };
    try {
      worker.postMessage({ type: 'FUTARI_BUILD_ID_PROBE' }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function requestSingleClientSkipWaiting(worker: ServiceWorker): Promise<boolean> {
  if (typeof MessageChannel === 'undefined') {
    try {
      worker.postMessage({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
    } catch {
      // Ignore messaging failure
    }
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.onmessage = null;
      resolve(false);
    }, SINGLE_CLIENT_SKIP_TIMEOUT_MS);
    channel.port1.onmessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      const data = ev.data as { type?: string; promoted?: unknown } | null;
      resolve(Boolean(data && data.type === 'SKIP_WAITING_RESULT' && data.promoted === true));
    };
    try {
      worker.postMessage({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

function canAutoPromoteOnReload(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  now: () => number,
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(SW_RELOAD_PROMOTE_STORAGE_KEY);
    if (raw) {
      const ts = Number(raw);
      if (Number.isFinite(ts) && now() - ts < DEFAULT_RELOAD_PROMOTE_COOLDOWN_MS) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers Futari's Service Worker and manages prompt-based update notifications,
 * single-client manual refresh promotion, and reliable reload execution.
 */
export function initSwUpdater(options: SwUpdaterOptions): SwUpdaterController {
  const {
    onUpdateAvailable,
    onApplyingChange,
    enabled = import.meta.env.PROD,
    swUrl = '/sw.js',
    scope = '/',
    updateCheckCooldownMs = DEFAULT_UPDATE_COOLDOWN_MS,
    waitingSettleMs = DEFAULT_WAITING_SETTLE_MS,
    reloadFallbackMs = DEFAULT_RELOAD_FALLBACK_MS,
    refreshRaceTtlMs = DEFAULT_REFRESH_RACE_TTL_MS,
    now = () => Date.now(),
  } = options;

  const clientBuildId =
    options.buildId ?? (typeof __FUTARI_BUILD_ID__ === 'string' ? __FUTARI_BUILD_ID__ : '');

  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const swContainer =
    options.serviceWorker ??
    (typeof navigator !== 'undefined' && 'serviceWorker' in navigator
      ? navigator.serviceWorker
      : undefined);

  if (!enabled || !win || !doc || !swContainer) {
    return createNoopController();
  }

  let storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = null;
  if (options.storage !== undefined) {
    storage = options.storage;
  } else {
    try {
      storage = win.sessionStorage;
    } catch {
      storage = null;
    }
  }

  const performReload = options.reload ?? (() => win.location.reload());
  const hadInitialController = Boolean(swContainer.controller);
  const bootAt = now();
  const navigationType = options.navigationType ?? detectNavigationType(win);
  let pendingRefreshRaceUntil = readAndConsumeRefreshRaceTs(storage, now, refreshRaceTtlMs);
  let attemptedReloadPromote = false;

  let disposed = false;
  let applying = false;
  let reloaded = false;
  let staleRuntime = false;
  let bannerEmitted = false;
  let sentSingleClientSkip = false;
  let lastUpdateCheckAt = 0;
  let registration: ServiceWorkerRegistration | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let reloadFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const observedWorkers = new WeakSet<ServiceWorker>();
  const workerCleanupFns: Array<() => void> = [];

  const clearSettleTimer = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const clearReloadFallbackTimer = () => {
    if (reloadFallbackTimer !== null) {
      clearTimeout(reloadFallbackTimer);
      reloadFallbackTimer = null;
    }
  };

  const emitUpdateAvailable = (available: boolean) => {
    if (disposed) return;
    if (!available && !bannerEmitted) return;
    bannerEmitted = available;
    onUpdateAvailable(available);
  };

  const triggerReload = () => {
    if (disposed || reloaded) return;
    reloaded = true;
    pendingRefreshRaceUntil = 0;
    clearSettleTimer();
    clearReloadFallbackTimer();
    performReload();
  };

  const announceWaitingWorker = (worker: ServiceWorker) => {
    if (disposed || registration?.waiting !== worker) return;

    // If the user just manually refreshed a sole tab right after a deploy, the browser's
    // navigation SW check often finishes installing the new SW 100-500ms after reload starts.
    // Ask the waiting SW to promote itself ONLY when this is the sole client; if promoted,
    // wait for `controllerchange` to reload with zero banner flash. If another tab is open
    // (`promoted === false`), clear the refresh-race flag and show the banner normally.
    if (
      hadInitialController &&
      navigationType === 'reload' &&
      !attemptedReloadPromote &&
      now() - bootAt <= DEFAULT_RELOAD_PROMOTE_WINDOW_MS &&
      canAutoPromoteOnReload(storage, now)
    ) {
      attemptedReloadPromote = true;
      pendingRefreshRaceUntil = now() + refreshRaceTtlMs;
      try {
        storage?.setItem(SW_RELOAD_PROMOTE_STORAGE_KEY, String(now()));
      } catch {
        // Ignore storage failures
      }
      void requestSingleClientSkipWaiting(worker).then((promoted) => {
        if (disposed || reloaded) return;
        if (promoted) {
          return;
        }
        pendingRefreshRaceUntil = 0;
        if (registration?.waiting === worker) {
          emitUpdateAvailable(true);
        }
      });
      return;
    }

    // On uncontrolled tabs (e.g., after a Hard Refresh Ctrl+Shift+R that already fetched the
    // newest index.html while another tab keeps an older SW active), suppress the banner if
    // the waiting SW is the exact same build this tab is already running. Also opportunistically
    // let it activate if this is the sole client so the registration catches up cleanly.
    if (!hadInitialController && clientBuildId) {
      void queryWorkerBuildId(worker).then((swBuildId) => {
        if (disposed || registration?.waiting !== worker) return;
        if (swBuildId && swBuildId === clientBuildId) {
          try {
            worker.postMessage({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
          } catch {
            // Ignore messaging failures
          }
          return;
        }
        emitUpdateAvailable(true);
      });
      return;
    }

    emitUpdateAvailable(true);
  };

  const trackWorker = (
    worker: ServiceWorker | null | undefined,
    { immediateIfWaiting = false } = {},
  ) => {
    if (!worker || observedWorkers.has(worker)) {
      return;
    }
    observedWorkers.add(worker);

    const onStateChange = () => {
      if (disposed) return;

      if (worker.state === 'installed') {
        // Wait briefly before showing the prompt so installs that immediately call
        // `self.skipWaiting()` (first install or `sw-migrate.js`) don't flash a stale banner.
        if (registration?.waiting === worker) {
          clearSettleTimer();
          settleTimer = setTimeout(() => {
            settleTimer = null;
            if (disposed) return;
            if (registration?.waiting === worker && worker.state === 'installed') {
              announceWaitingWorker(worker);
            }
          }, waitingSettleMs);
        }
        return;
      }

      if (worker.state === 'activating') {
        clearSettleTimer();
        return;
      }

      if (worker.state === 'activated') {
        clearSettleTimer();
        if (applying) {
          // Covers uncontrolled tabs (`controller === null`) where `controllerchange` never fires.
          triggerReload();
          return;
        }
        if (!hadInitialController && !staleRuntime && !registration?.waiting) {
          emitUpdateAvailable(false);
        }
        return;
      }

      if (worker.state === 'redundant') {
        clearSettleTimer();
        if (applying) {
          const nextWaiting = registration?.waiting ?? null;
          if (nextWaiting && nextWaiting !== worker) {
            trackWorker(nextWaiting);
            try {
              nextWaiting.postMessage({ type: 'SKIP_WAITING' });
            } catch {
              triggerReload();
            }
          } else {
            triggerReload();
          }
          return;
        }
        if (registration?.waiting) {
          trackWorker(registration.waiting, { immediateIfWaiting: true });
        } else if (!staleRuntime) {
          emitUpdateAvailable(false);
        }
      }
    };

    worker.addEventListener('statechange', onStateChange);
    workerCleanupFns.push(() => worker.removeEventListener('statechange', onStateChange));

    if (immediateIfWaiting && registration?.waiting === worker) {
      announceWaitingWorker(worker);
    }
  };

  const onUpdateFound = () => {
    if (disposed || !registration) return;
    trackWorker(registration.installing);
  };

  const onControllerChange = () => {
    if (disposed) return;
    if (applying) {
      triggerReload();
      return;
    }
    if (pendingRefreshRaceUntil > 0 && now() <= pendingRefreshRaceUntil) {
      triggerReload();
      return;
    }
    if (hadInitialController) {
      // Another tab or `sw-migrate.js` activated a newer SW while this tab still runs old JS.
      // Keep the current hand intact, surface the banner, and let Reload refresh immediately.
      staleRuntime = true;
      emitUpdateAvailable(true);
    }
  };

  const checkForUpdate = async (force = false) => {
    if (disposed) return;
    const current = now();
    if (!force && current - lastUpdateCheckAt < updateCheckCooldownMs) return;
    lastUpdateCheckAt = current;
    try {
      const reg = registration ?? (await registrationPromise);
      if (disposed || !reg) return;
      await reg.update();
      if (!disposed && reg.waiting) {
        trackWorker(reg.waiting, { immediateIfWaiting: true });
      }
    } catch {
      // Offline or transient network error — retry on next visibility/online event
    }
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState === 'visible') {
      void checkForUpdate();
    }
  };

  const onOnline = () => {
    void checkForUpdate(true);
  };

  const onUnload = () => {
    if (disposed || applying || sentSingleClientSkip) return;
    const waiting = registration?.waiting;
    if (!waiting) return;
    sentSingleClientSkip = true;
    try {
      storage?.setItem(SW_REFRESH_RACE_STORAGE_KEY, String(now()));
    } catch {
      // Ignore storage access failures
    }
    try {
      waiting.postMessage({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
    } catch {
      // Ignore messaging failures during unload
    }
  };

  const onPageShow = () => {
    sentSingleClientSkip = false;
  };

  swContainer.addEventListener('controllerchange', onControllerChange);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win.addEventListener('online', onOnline);
  win.addEventListener('beforeunload', onUnload);
  win.addEventListener('pagehide', onUnload);
  win.addEventListener('pageshow', onPageShow);

  const registrationPromise: Promise<ServiceWorkerRegistration | null> = swContainer
    .register(swUrl, { scope, updateViaCache: 'none' })
    .then((reg) => {
      if (disposed) return null;
      registration = reg;
      lastUpdateCheckAt = now();
      reg.addEventListener('updatefound', onUpdateFound);
      if (reg.waiting) {
        trackWorker(reg.waiting, { immediateIfWaiting: true });
      }
      if (reg.installing) {
        trackWorker(reg.installing);
      }
      return reg;
    })
    .catch(() => null);

  const applyUpdate = async () => {
    if (disposed || applying) return;
    applying = true;
    onApplyingChange?.(true);

    const reg = registration ?? (await registrationPromise);
    if (disposed) return;

    const waiting = reg?.waiting ?? null;
    if (!waiting) {
      // New SW already activated (e.g., via another tab or `sw-migrate.js`) — reload directly.
      triggerReload();
      return;
    }

    trackWorker(waiting);
    clearReloadFallbackTimer();
    reloadFallbackTimer = setTimeout(() => {
      reloadFallbackTimer = null;
      triggerReload();
    }, reloadFallbackMs);

    try {
      waiting.postMessage({ type: 'SKIP_WAITING' });
    } catch {
      triggerReload();
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearSettleTimer();
    clearReloadFallbackTimer();
    swContainer.removeEventListener('controllerchange', onControllerChange);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win.removeEventListener('online', onOnline);
    win.removeEventListener('beforeunload', onUnload);
    win.removeEventListener('pagehide', onUnload);
    win.removeEventListener('pageshow', onPageShow);
    registration?.removeEventListener('updatefound', onUpdateFound);
    for (const cleanup of workerCleanupFns) {
      cleanup();
    }
    workerCleanupFns.length = 0;
  };

  return {
    applyUpdate,
    checkForUpdate,
    dispose,
  };
}
