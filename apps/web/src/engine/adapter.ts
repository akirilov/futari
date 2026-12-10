import * as Comlink from 'comlink';
import type { FutariWorkerApi } from './worker';

export type EngineAdapter = Comlink.Remote<FutariWorkerApi>;

let singleton: EngineAdapter | null = null;

/**
 * Unified engine adapter. Currently backed by `mahjong-wasm` in a dedicated Web Worker;
 * can transparently switch to a Tauri v2 native IPC adapter when packaged for desktop.
 */
export function getEngine(): EngineAdapter {
  if (!singleton) {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      type: 'module',
    });
    singleton = Comlink.wrap<FutariWorkerApi>(worker);
  }
  return singleton;
}
