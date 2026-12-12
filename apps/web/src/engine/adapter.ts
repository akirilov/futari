import * as Comlink from 'comlink';
import type { FutariWorkerApi } from './worker';

export class AnalysisCancelledError extends Error {
  readonly isAnalysisCancelled = true;

  constructor(message = 'Analysis superseded or cancelled') {
    super(message);
    this.name = 'AnalysisCancelledError';
  }
}

export function isAnalysisCancelledError(err: unknown): boolean {
  return (
    err instanceof AnalysisCancelledError ||
    (typeof err === 'object' &&
      err !== null &&
      'isAnalysisCancelled' in err &&
      (err as { isAnalysisCancelled?: unknown }).isAnalysisCancelled === true)
  );
}

export type EngineAdapter = FutariWorkerApi & {
  /** Immediately terminates any slow in-flight EV analysis worker job (no-op when idle). */
  cancelAnalysis(): void;
};

let singleton: EngineAdapter | null = null;

function spawnWorker(): { worker: Worker; proxy: Comlink.Remote<FutariWorkerApi> } {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    type: 'module',
  });
  return { worker, proxy: Comlink.wrap<FutariWorkerApi>(worker) };
}

/**
 * Unified engine adapter backed by two dedicated Web Workers:
 * - `fastWorker`: handles UI-critical interactive operations (dealing, shanten, ukeire, scoring,
 *   MPSZ parsing, detailed analytics, Yaku Odds, batch sim) so gameplay never stalls behind heavy DP.
 * - `analysisWorker`: handles potentially expensive EV DP jobs (`analyzeDiscards`, `evaluateRiichi`,
 *   `evaluateRiichiAnkan`) and is immediately terminated + respawned whenever a new analysis request
 *   supersedes an in-flight one (e.g., turning Deep Tegawari off, discarding, or starting Next Hand).
 */
export function getEngine(): EngineAdapter {
  if (singleton) return singleton;

  const fast = spawnWorker();
  let analysis: { worker: Worker; proxy: Comlink.Remote<FutariWorkerApi> } | null = null;
  let analysisGeneration = 0;
  let activeAnalyze: {
    id: number;
    reject: (err: Error) => void;
  } | null = null;

  const ensureAnalysis = (): {
    gen: number;
    proxy: Comlink.Remote<FutariWorkerApi>;
  } => {
    if (!analysis) {
      analysis = spawnWorker();
      analysisGeneration += 1;
    }
    return { gen: analysisGeneration, proxy: analysis.proxy };
  };

  const abortActiveAnalysis = (reason: string): void => {
    if (activeAnalyze) {
      const pending = activeAnalyze;
      activeAnalyze = null;
      pending.reject(new AnalysisCancelledError(reason));
    }
    if (analysis) {
      analysis.worker.terminate();
      analysis = null;
      analysisGeneration += 1;
    }
  };

  const cancelAnalysis = (): void => {
    if (activeAnalyze) {
      abortActiveAnalysis('Analysis cancelled');
    }
  };

  let nextJobId = 0;

  singleton = {
    async init() {
      const a = ensureAnalysis();
      await Promise.all([fast.proxy.init(), a.proxy.init()]);
    },

    dealHand(rules, seed) {
      return fast.proxy.dealHand(rules, seed);
    },

    computeShanten(tiles, lockedMelds) {
      return fast.proxy.computeShanten(tiles, lockedMelds);
    },

    computeUkeire(tiles, visibleOutside, lockedMelds) {
      return fast.proxy.computeUkeire(tiles, visibleOutside, lockedMelds);
    },

    checkRiichiAnkan(hand13, ankans, drawnKind) {
      return fast.proxy.checkRiichiAnkan(hand13, ankans, drawnKind);
    },

    scoreHand(params) {
      return fast.proxy.scoreHand(params);
    },

    findIsolatedHonor(hand14, doraIndicators, sanma, kitaEnabled) {
      return fast.proxy.findIsolatedHonor(hand14, doraIndicators, sanma, kitaEnabled);
    },

    parseMpsz(input) {
      return fast.proxy.parseMpsz(input);
    },

    formatMpsz(tiles) {
      return fast.proxy.formatMpsz(tiles);
    },

    parseScenario(text) {
      return fast.proxy.parseScenario(text);
    },

    simulateChunk(rules, evShantenThreshold, startIndex, count, baseSeed) {
      return fast.proxy.simulateChunk(rules, evShantenThreshold, startIndex, count, baseSeed);
    },

    computeDetailedAnalysis(records, filter) {
      return fast.proxy.computeDetailedAnalysis(records, filter);
    },

    estimateYakuOdds(params) {
      return fast.proxy.estimateYakuOdds(params);
    },

    explainDiscardYaku(params) {
      return fast.proxy.explainDiscardYaku(params);
    },

    analyzeDiscards(params) {
      if (activeAnalyze) {
        abortActiveAnalysis('Superseded by newer analysis request');
      }
      const { proxy } = ensureAnalysis();
      const jobId = ++nextJobId;

      return new Promise((resolve, reject) => {
        activeAnalyze = { id: jobId, reject };
        proxy
          .analyzeDiscards(params)
          .then((res) => {
            if (activeAnalyze?.id === jobId) {
              activeAnalyze = null;
              resolve(res);
            }
          })
          .catch((err) => {
            if (activeAnalyze?.id === jobId) {
              activeAnalyze = null;
              reject(err);
            }
          });
      });
    },

    async evaluateRiichi(params) {
      const { gen, proxy } = ensureAnalysis();
      try {
        return await proxy.evaluateRiichi(params);
      } catch (err) {
        if (analysisGeneration !== gen) {
          throw new AnalysisCancelledError('Riichi evaluation cancelled');
        }
        throw err;
      }
    },

    async evaluateRiichiAnkan(params) {
      const { gen, proxy } = ensureAnalysis();
      try {
        return await proxy.evaluateRiichiAnkan(params);
      } catch (err) {
        if (analysisGeneration !== gen) {
          throw new AnalysisCancelledError('Riichi Ankan evaluation cancelled');
        }
        throw err;
      }
    },

    cancelAnalysis,
  };

  return singleton;
}
