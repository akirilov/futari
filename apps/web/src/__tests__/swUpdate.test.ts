import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import swMigrateSource from '../../public/sw-migrate.js?raw';
import {
  initSwUpdater,
  SW_REFRESH_RACE_STORAGE_KEY,
  SW_RELOAD_PROMOTE_STORAGE_KEY,
} from '../pwa/swUpdate';

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      listener(new Event(type));
    }
  }
}

class FakeServiceWorker extends FakeEventTarget {
  state: ServiceWorkerState;
  readonly messages: unknown[] = [];
  onPostMessage?: (message: unknown, transfer?: Transferable[]) => void;

  constructor(initialState: ServiceWorkerState = 'installing') {
    super();
    this.state = initialState;
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.messages.push(message);
    this.onPostMessage?.(message, transfer);
  }

  setState(next: ServiceWorkerState): void {
    this.state = next;
    this.dispatch('statechange');
  }
}

class FakeRegistration extends FakeEventTarget {
  installing: FakeServiceWorker | null = null;
  waiting: FakeServiceWorker | null = null;
  active: FakeServiceWorker | null = null;
  readonly update = vi.fn(async () => {});
}

class FakeSwContainer extends FakeEventTarget {
  controller: FakeServiceWorker | null;
  readonly registration: FakeRegistration;
  readonly register = vi.fn(async (_url: string, _opts?: RegistrationOptions) => this.registration);

  constructor(initialController: FakeServiceWorker | null = null) {
    super();
    this.controller = initialController;
    this.registration = new FakeRegistration();
  }
}

class FakeWindow extends FakeEventTarget {}

class FakeDocument extends FakeEventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
}

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('initSwUpdater (PWA Service Worker update lifecycle)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers /sw.js with updateViaCache: "none" and does not show a banner on initial first-visit install', async () => {
    const swContainer = new FakeSwContainer(null);
    const win = new FakeWindow();
    const doc = new FakeDocument();
    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();

    const controller = initSwUpdater({
      enabled: true,
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      storage: new MemoryStorage(),
      reload,
    });

    await flushMicrotasks();
    expect(swContainer.register).toHaveBeenCalledWith('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });

    // Simulate first-visit install -> immediate activation (no waiting phase)
    const firstSw = new FakeServiceWorker('installing');
    swContainer.registration.installing = firstSw;
    swContainer.registration.dispatch('updatefound');
    swContainer.registration.installing = null;
    swContainer.registration.active = firstSw;
    firstSw.setState('installed');
    firstSw.setState('activating');
    firstSw.setState('activated');

    vi.advanceTimersByTime(500);
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('reloads an UNCONTROLLED tab (first visit or hard refresh, controller === null) via waiting.statechange when Reload is clicked', async () => {
    const swContainer = new FakeSwContainer(null);
    const activeSw = new FakeServiceWorker('activated');
    const waitingSw = new FakeServiceWorker('installed');
    swContainer.registration.active = activeSw;
    swContainer.registration.waiting = waitingSw;

    const win = new FakeWindow();
    const doc = new FakeDocument();
    const onUpdateAvailable = vi.fn();
    const onApplyingChange = vi.fn();
    const reload = vi.fn();

    const controller = initSwUpdater({
      enabled: true,
      buildId: '',
      onUpdateAvailable,
      onApplyingChange,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      storage: new MemoryStorage(),
      reload,
    });

    await flushMicrotasks();
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);

    // Clicking Reload sends SKIP_WAITING to waitingSw. On uncontrolled tabs,
    // controllerchange NEVER fires, so activation of waitingSw must trigger reload.
    await controller.applyUpdate();
    expect(onApplyingChange).toHaveBeenCalledWith(true);
    expect(waitingSw.messages).toEqual([{ type: 'SKIP_WAITING' }]);

    swContainer.registration.waiting = null;
    swContainer.registration.active = waitingSw;
    waitingSw.setState('activating');
    expect(reload).not.toHaveBeenCalled();

    waitingSw.setState('activated');
    expect(reload).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('reloads a controlled tab exactly once on controllerchange after clicking Reload', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;

    const win = new FakeWindow();
    const doc = new FakeDocument();
    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();

    const controller = initSwUpdater({
      enabled: true,
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      storage: new MemoryStorage(),
      reload,
    });
    await flushMicrotasks();

    // New SW installs and stays in waiting
    const newSw = new FakeServiceWorker('installing');
    swContainer.registration.installing = newSw;
    swContainer.registration.dispatch('updatefound');
    swContainer.registration.installing = null;
    swContainer.registration.waiting = newSw;
    newSw.setState('installed');

    // Settle delay confirms it did not call skipWaiting() during install
    vi.advanceTimersByTime(150);
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);

    await controller.applyUpdate();
    expect(newSw.messages).toEqual([{ type: 'SKIP_WAITING' }]);

    // Both statechange('activated') and controllerchange fire — reload must happen once
    swContainer.registration.waiting = null;
    swContainer.registration.active = newSw;
    swContainer.controller = newSw;
    newSw.setState('activated');
    swContainer.dispatch('controllerchange');
    vi.advanceTimersByTime(5000);

    expect(reload).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('does NOT silently no-op when Reload is clicked after waiting SW already activated externally', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;

    const win = new FakeWindow();
    const doc = new FakeDocument();
    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();

    const controller = initSwUpdater({
      enabled: true,
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      storage: new MemoryStorage(),
      reload,
    });
    await flushMicrotasks();

    // Another tab or sw-migrate.js activates a new SW -> controllerchange fires while
    // registration.waiting is already null
    const newSw = new FakeServiceWorker('activated');
    swContainer.registration.active = newSw;
    swContainer.registration.waiting = null;
    swContainer.controller = newSw;
    swContainer.dispatch('controllerchange');

    // Current tab keeps its active hand (no forced reload) and surfaces the banner
    expect(reload).not.toHaveBeenCalled();
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);

    // Clicking Reload immediately reloads even though registration.waiting is null
    await controller.applyUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('continues detecting subsequent deploys on long-lived tabs after dismissing an earlier update', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;

    const win = new FakeWindow();
    const doc = new FakeDocument();
    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();
    let clock = 1000;

    const controller = initSwUpdater({
      enabled: true,
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      storage: new MemoryStorage(),
      reload,
      now: () => clock,
    });
    await flushMicrotasks();

    // Deploy #1 after >60 seconds (where workbox-window would drop updatefound!)
    clock += 120_000;
    const sw2 = new FakeServiceWorker('installing');
    swContainer.registration.installing = sw2;
    swContainer.registration.dispatch('updatefound');
    swContainer.registration.installing = null;
    swContainer.registration.waiting = sw2;
    sw2.setState('installed');
    vi.advanceTimersByTime(150);
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenLastCalledWith(true);

    // Visibility check with the SAME waiting SW must NOT spam banner after dismiss
    clock += 60_000;
    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    await flushMicrotasks();
    expect(swContainer.registration.update).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);

    // Deploy #2 supersedes sw2 -> banner must surface again and target sw3
    clock += 120_000;
    const sw3 = new FakeServiceWorker('installing');
    swContainer.registration.installing = sw3;
    swContainer.registration.dispatch('updatefound');
    swContainer.registration.installing = null;
    swContainer.registration.waiting = sw3;
    sw2.setState('redundant');
    sw3.setState('installed');
    vi.advanceTimersByTime(150);
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);

    await controller.applyUpdate();
    expect(sw3.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    controller.dispose();
  });

  it('promotes a waiting SW on sole-tab manual browser refresh and resolves navigation races without looping', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const waitingSw = new FakeServiceWorker('installed');
    const storage = new MemoryStorage();
    let clock = 50_000;

    const swContainer1 = new FakeSwContainer(oldSw);
    swContainer1.registration.active = oldSw;
    swContainer1.registration.waiting = waitingSw;
    const win1 = new FakeWindow();
    const doc1 = new FakeDocument();

    const controller1 = initSwUpdater({
      enabled: true,
      onUpdateAvailable: vi.fn(),
      serviceWorker: swContainer1 as unknown as ServiceWorkerContainer,
      win: win1 as unknown as Window,
      doc: doc1 as unknown as Document,
      storage,
      reload: vi.fn(),
      now: () => clock,
    });
    await flushMicrotasks();

    // User hits manual browser Refresh (triggers beforeunload + pagehide)
    win1.dispatch('beforeunload');
    win1.dispatch('pagehide');
    expect(waitingSw.messages).toEqual([{ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' }]);
    expect(storage.getItem(SW_REFRESH_RACE_STORAGE_KEY)).toBe('50000');
    controller1.dispose();

    // Reloaded document boots 200ms later; storage key is consumed immediately
    clock += 200;
    const swContainer2 = new FakeSwContainer(oldSw);
    const reload2 = vi.fn();
    const controller2 = initSwUpdater({
      enabled: true,
      onUpdateAvailable: vi.fn(),
      serviceWorker: swContainer2 as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage,
      reload: reload2,
      now: () => clock,
    });
    expect(storage.getItem(SW_REFRESH_RACE_STORAGE_KEY)).toBeNull();

    // New SW finishes activating right after navigation -> single clean follow-up reload
    swContainer2.controller = waitingSw;
    swContainer2.dispatch('controllerchange');
    expect(reload2).toHaveBeenCalledTimes(1);

    // Subsequent controllerchange cannot loop
    swContainer2.dispatch('controllerchange');
    expect(reload2).toHaveBeenCalledTimes(1);
    controller2.dispose();
  });

  it('falls back to reload if browser never fires controllerchange or activated after clicking Reload', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const waitingSw = new FakeServiceWorker('installed');
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;
    swContainer.registration.waiting = waitingSw;

    const reload = vi.fn();
    const controller = initSwUpdater({
      enabled: true,
      onUpdateAvailable: vi.fn(),
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage: new MemoryStorage(),
      reload,
      reloadFallbackMs: 2000,
    });
    await flushMicrotasks();

    await controller.applyUpdate();
    expect(reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(reload).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});

describe('initSwUpdater build-ID suppression & manual-reload auto-promotion', () => {
  it('suppresses false banner on uncontrolled hard-refresh tab when waiting SW matches client buildId', async () => {
    const swContainer = new FakeSwContainer(null);
    const waitingSw = new FakeServiceWorker('installed');
    waitingSw.onPostMessage = (msg, transfer) => {
      if ((msg as { type?: string })?.type === 'FUTARI_BUILD_ID_PROBE') {
        const port = transfer?.[0] as MessagePort | undefined;
        port?.postMessage({ type: 'FUTARI_BUILD_ID', buildId: 'build-v2' });
      }
    };
    swContainer.registration.active = new FakeServiceWorker('activated');
    swContainer.registration.waiting = waitingSw;

    const onUpdateAvailable = vi.fn();
    const controller = initSwUpdater({
      enabled: true,
      buildId: 'build-v2',
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage: new MemoryStorage(),
      reload: vi.fn(),
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(waitingSw.messages).toContainEqual({ type: 'FUTARI_BUILD_ID_PROBE' });
    expect(waitingSw.messages).toContainEqual({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
    controller.dispose();
  });

  it('shows banner on uncontrolled tab when waiting SW has a newer buildId', async () => {
    const swContainer = new FakeSwContainer(null);
    const waitingSw = new FakeServiceWorker('installed');
    waitingSw.onPostMessage = (msg, transfer) => {
      if ((msg as { type?: string })?.type === 'FUTARI_BUILD_ID_PROBE') {
        const port = transfer?.[0] as MessagePort | undefined;
        port?.postMessage({ type: 'FUTARI_BUILD_ID', buildId: 'build-v3' });
      }
    };
    swContainer.registration.active = new FakeServiceWorker('activated');
    swContainer.registration.waiting = waitingSw;

    const onUpdateAvailable = vi.fn();
    const controller = initSwUpdater({
      enabled: true,
      buildId: 'build-v2',
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage: new MemoryStorage(),
      reload: vi.fn(),
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);
    controller.dispose();
  });

  it('auto-promotes a waiting SW arriving right after manual browser reload on a sole tab with zero banner flash', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;
    const storage = new MemoryStorage();
    let clock = 100_000;

    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();
    const controller = initSwUpdater({
      enabled: true,
      navigationType: 'reload',
      waitingSettleMs: 5,
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage,
      reload,
      now: () => clock,
    });
    await flushMicrotasks();

    // Navigation SW check installs the new SW 200ms after reload boot
    clock += 200;
    const newSw = new FakeServiceWorker('installing');
    newSw.onPostMessage = (msg, transfer) => {
      if ((msg as { type?: string })?.type === 'SKIP_WAITING_IF_SINGLE_CLIENT') {
        const port = transfer?.[0] as MessagePort | undefined;
        port?.postMessage({ type: 'SKIP_WAITING_RESULT', promoted: true });
      }
    };
    swContainer.registration.installing = newSw;
    swContainer.registration.dispatch('updatefound');
    swContainer.registration.installing = null;
    swContainer.registration.waiting = newSw;
    newSw.setState('installed');

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(newSw.messages).toContainEqual({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(storage.getItem(SW_RELOAD_PROMOTE_STORAGE_KEY)).toBe(String(clock));

    // SW activates -> controllerchange cleanly reloads onto the new build
    swContainer.registration.waiting = null;
    swContainer.registration.active = newSw;
    swContainer.controller = newSw;
    swContainer.dispatch('controllerchange');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('shows banner cleanly on manual reload when multiple tabs decline single-client promotion, and respects cooldown', async () => {
    const oldSw = new FakeServiceWorker('activated');
    const waitingSw = new FakeServiceWorker('installed');
    waitingSw.onPostMessage = (msg, transfer) => {
      if ((msg as { type?: string })?.type === 'SKIP_WAITING_IF_SINGLE_CLIENT') {
        const port = transfer?.[0] as MessagePort | undefined;
        port?.postMessage({ type: 'SKIP_WAITING_RESULT', promoted: false });
      }
    };
    const swContainer = new FakeSwContainer(oldSw);
    swContainer.registration.active = oldSw;
    swContainer.registration.waiting = waitingSw;
    const storage = new MemoryStorage();
    const clock = 200_000;

    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();
    const controller = initSwUpdater({
      enabled: true,
      navigationType: 'reload',
      onUpdateAvailable,
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage,
      reload,
      now: () => clock,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(waitingSw.messages).toContainEqual({ type: 'SKIP_WAITING_IF_SINGLE_CLIENT' });
    expect(onUpdateAvailable).toHaveBeenCalledWith(true);
    expect(reload).not.toHaveBeenCalled();

    // If another tab reloads shortly after, controllerchange must NOT force-reload this tab
    swContainer.controller = waitingSw;
    swContainer.dispatch('controllerchange');
    expect(reload).not.toHaveBeenCalled();
    controller.dispose();

    // Second manual reload within 10s cooldown skips auto-promote and immediately shows banner
    const waitingSw2 = new FakeServiceWorker('installed');
    const swContainer2 = new FakeSwContainer(oldSw);
    swContainer2.registration.active = oldSw;
    swContainer2.registration.waiting = waitingSw2;
    const onUpdateAvailable2 = vi.fn();
    const controller2 = initSwUpdater({
      enabled: true,
      navigationType: 'reload',
      onUpdateAvailable: onUpdateAvailable2,
      serviceWorker: swContainer2 as unknown as ServiceWorkerContainer,
      win: new FakeWindow() as unknown as Window,
      doc: new FakeDocument() as unknown as Document,
      storage,
      reload: vi.fn(),
      now: () => clock + 3_000,
    });
    await flushMicrotasks();
    expect(waitingSw2.messages).toEqual([]);
    expect(onUpdateAvailable2).toHaveBeenCalledWith(true);
    controller2.dispose();
  });
});

describe('sw-migrate.js Service Worker message & install handlers', () => {
  function loadSwMigrate(
    clientsList: Array<{ postMessage: ReturnType<typeof vi.fn> }>,
    buildId?: string,
  ) {
    const listeners = new Map<string, (ev: unknown) => void>();
    const skipWaiting = vi.fn(async () => {});

    const selfMock = {
      __FUTARI_BUILD_ID__: buildId,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.set(type, fn);
      },
      skipWaiting,
      clients: {
        matchAll: vi.fn(async () => clientsList),
      },
    };

    const run = new Function(
      'self',
      'MessageChannel',
      'setTimeout',
      'clearTimeout',
      'Promise',
      swMigrateSource,
    );
    run(selfMock, MessageChannel, setTimeout, clearTimeout, Promise);
    return { listeners, skipWaiting };
  }

  it('replies with FUTARI_BUILD_ID when probed by a client', () => {
    const { listeners } = loadSwMigrate([], 'build-xyz-42');
    const onMessage = listeners.get('message');
    const replyPort = { postMessage: vi.fn() };
    onMessage?.({
      data: { type: 'FUTARI_BUILD_ID_PROBE' },
      ports: [replyPort],
      waitUntil: vi.fn(),
    });
    expect(replyPort.postMessage).toHaveBeenCalledWith({
      type: 'FUTARI_BUILD_ID',
      buildId: 'build-xyz-42',
    });
  });

  it('handles SKIP_WAITING via waitUntil and replies with SKIP_WAITING_ACK when a port is supplied', async () => {
    const { listeners, skipWaiting } = loadSwMigrate([]);
    const onMessage = listeners.get('message');
    expect(onMessage).toBeDefined();

    const waitPromises: Promise<unknown>[] = [];
    const replyPort = { postMessage: vi.fn() };
    onMessage?.({
      data: { type: 'SKIP_WAITING' },
      ports: [replyPort],
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });

    await Promise.all(waitPromises);
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    expect(replyPort.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING_ACK' });
  });

  it('calls skipWaiting on SKIP_WAITING_IF_SINGLE_CLIENT when <= 1 window client exists and replies promoted: true', async () => {
    const { listeners, skipWaiting } = loadSwMigrate([{ postMessage: vi.fn() }]);
    const onMessage = listeners.get('message');
    const waitPromises: Promise<unknown>[] = [];
    const replyPort = { postMessage: vi.fn() };
    onMessage?.({
      data: { type: 'SKIP_WAITING_IF_SINGLE_CLIENT' },
      ports: [replyPort],
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });

    await Promise.all(waitPromises);
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    expect(replyPort.postMessage).toHaveBeenCalledWith({
      type: 'SKIP_WAITING_RESULT',
      promoted: true,
    });
  });

  it('does NOT call skipWaiting on SKIP_WAITING_IF_SINGLE_CLIENT when multiple tabs are open and replies promoted: false', async () => {
    const { listeners, skipWaiting } = loadSwMigrate([
      { postMessage: vi.fn() },
      { postMessage: vi.fn() },
    ]);
    const onMessage = listeners.get('message');
    const waitPromises: Promise<unknown>[] = [];
    const replyPort = { postMessage: vi.fn() };
    onMessage?.({
      data: { type: 'SKIP_WAITING_IF_SINGLE_CLIENT' },
      ports: [replyPort],
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });

    await Promise.all(waitPromises);
    expect(skipWaiting).not.toHaveBeenCalled();
    expect(replyPort.postMessage).toHaveBeenCalledWith({
      type: 'SKIP_WAITING_RESULT',
      promoted: false,
    });
  });

  it('stays in waiting during install when a modern client replies FUTARI_PROMPT_ACK', async () => {
    const modernClient = {
      postMessage: vi.fn((msg: unknown, transfer?: MessagePort[]) => {
        if ((msg as { type?: string })?.type === 'FUTARI_PROMPT_PROBE') {
          transfer?.[0]?.postMessage({ type: 'FUTARI_PROMPT_ACK' });
        }
      }),
    };
    const { listeners, skipWaiting } = loadSwMigrate([modernClient]);
    const onInstall = listeners.get('install');
    const waitPromises: Promise<unknown>[] = [];
    onInstall?.({
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });

    await Promise.all(waitPromises);
    expect(modernClient.postMessage).toHaveBeenCalledTimes(1);
    expect(skipWaiting).not.toHaveBeenCalled();
  });
});
