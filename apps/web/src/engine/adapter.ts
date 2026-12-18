/**
 * Unified Web Worker engine adapter for Futari (`apps/web`).
 *
 * Uses three dedicated Web Workers to isolate latency-sensitive gameplay from heavy compute:
 * - `interactive`: instant gameplay operations (`dealHand`, `computeShanten`, `scoreHand`,
 *   `findIsolatedHonor`, MPSZ/scenario parsing) so clicking tiles never stalls.
 * - `heavy`: long-running analytics, Monte Carlo Yaku Odds, batch simulations, and popover
 *   yaku/wait explanations (`explainDiscardYaku`), isolated from both gameplay and live DP.
 * - `analysis`: preemptible EV DP worker (`analyzeDiscards`, `evaluateRiichi`,
 *   `evaluateRiichiAnkan`). All in-flight calls are tracked in `pendingAnalysisCalls` so
 *   `abortActiveAnalysis()` cleanly rejects every pending Comlink promise with
 *   `AnalysisCancelledError` before releasing the proxy and terminating the worker.
 */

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

export function getEngine(): EngineAdapter {
  if (singleton) return singleton;

  const interactive = spawnWorker();
  const heavy = spawnWorker();
  let analysis: { worker: Worker; proxy: Comlink.Remote<FutariWorkerApi> } | null = null;
  const pendingAnalysisCalls = new Map<number, (err: Error) => void>();
  let nextJobId = 0;

  const ensureAnalysis = (): Comlink.Remote<FutariWorkerApi> => {
    if (!analysis) {
      analysis = spawnWorker();
    }
    return analysis.proxy;
  };

  const abortActiveAnalysis = (reason: string): void => {
    const cancelErr = new AnalysisCancelledError(reason);
    for (const reject of pendingAnalysisCalls.values()) {
      reject(cancelErr);
    }
    pendingAnalysisCalls.clear();

    if (analysis) {
      const dead = analysis;
      analysis = null;
      try {
        dead.proxy[Comlink.releaseProxy]();
      } catch {
        // Ignore release errors on terminating worker
      }
      dead.worker.terminate();
    }
  };

  const cancelAnalysis = (): void => {
    if (pendingAnalysisCalls.size > 0) {
      abortActiveAnalysis('Analysis cancelled');
    }
  };

  const runTrackedAnalysis = <T>(
    invoke: (proxy: Comlink.Remote<FutariWorkerApi>) => Promise<T>,
  ): Promise<T> => {
    const proxy = ensureAnalysis();
    const jobId = ++nextJobId;

    return new Promise<T>((resolve, reject) => {
      pendingAnalysisCalls.set(jobId, reject);
      invoke(proxy)
        .then((res) => {
          if (pendingAnalysisCalls.delete(jobId)) {
            resolve(res);
          }
        })
        .catch((err) => {
          if (pendingAnalysisCalls.delete(jobId)) {
            reject(err);
          }
        });
    });
  };

  singleton = {
    async init() {
      const aProxy = ensureAnalysis();
      await Promise.all([interactive.proxy.init(), heavy.proxy.init(), aProxy.init()]);
    },

    dealHand(rules, seed) {
      return interactive.proxy.dealHand(rules, seed);
    },

    dealContinuationWall(params) {
      return interactive.proxy.dealContinuationWall(params);
    },

    computeShanten(tiles, lockedMelds) {
      return interactive.proxy.computeShanten(tiles, lockedMelds);
    },

    computeUkeire(tiles, visibleOutside, lockedMelds) {
      return interactive.proxy.computeUkeire(tiles, visibleOutside, lockedMelds);
    },

    checkRiichiAnkan(hand13, ankans, drawnKind) {
      return interactive.proxy.checkRiichiAnkan(hand13, ankans, drawnKind);
    },

    scoreHand(params) {
      return interactive.proxy.scoreHand(params);
    },

    findIsolatedHonor(hand14, doraIndicators, sanma, kitaEnabled) {
      return interactive.proxy.findIsolatedHonor(hand14, doraIndicators, sanma, kitaEnabled);
    },

    parseMpsz(input) {
      return interactive.proxy.parseMpsz(input);
    },

    formatMpsz(tiles) {
      return interactive.proxy.formatMpsz(tiles);
    },

    parseScenario(text) {
      return interactive.proxy.parseScenario(text);
    },

    simulateChunk(rules, evShantenThreshold, startIndex, count, baseSeed) {
      return heavy.proxy.simulateChunk(rules, evShantenThreshold, startIndex, count, baseSeed);
    },

    computeDetailedAnalysis(records, filter) {
      return heavy.proxy.computeDetailedAnalysis(records, filter);
    },

    estimateYakuOdds(params) {
      return heavy.proxy.estimateYakuOdds(params);
    },

    explainDiscardYaku(params) {
      return heavy.proxy.explainDiscardYaku(params);
    },

    analyzeDiscards(params) {
      if (pendingAnalysisCalls.size > 0) {
        abortActiveAnalysis('Superseded by newer analysis request');
      }
      return runTrackedAnalysis((proxy) => proxy.analyzeDiscards(params));
    },

    evaluateRiichi(params) {
      return runTrackedAnalysis((proxy) => proxy.evaluateRiichi(params));
    },

    evaluateRiichiAnkan(params) {
      return runTrackedAnalysis((proxy) => proxy.evaluateRiichiAnkan(params));
    },

    start4pMatch(params) {
      return interactive.proxy.start4pMatch(params);
    },

    simulatePrecedingRounds(params) {
      return interactive.proxy.simulatePrecedingRounds(params);
    },

    buildCustomTableRound(params) {
      return interactive.proxy.buildCustomTableRound(params);
    },

    apply4pTurnAction(params) {
      return interactive.proxy.apply4pTurnAction(params);
    },

    resolve4pCalls(params) {
      return interactive.proxy.resolve4pCalls(params);
    },

    step4pBot(params) {
      return interactive.proxy.step4pBot(params);
    },

    advance4pMatchRound(params) {
      return interactive.proxy.advance4pMatchRound(params);
    },

    get4pCoachAnalysis(params) {
      if (pendingAnalysisCalls.size > 0) {
        abortActiveAnalysis('Superseded by newer 4P coach request');
      }
      return runTrackedAnalysis((proxy) => proxy.get4pCoachAnalysis(params));
    },

    explain4pCoachYaku(params) {
      return heavy.proxy.explain4pCoachYaku(params);
    },

    simulate4pChunk(params) {
      return heavy.proxy.simulate4pChunk(params);
    },

    parseGameLog(rawText) {
      return interactive.proxy.parseGameLog(rawText);
    },

    replayKyokuSnapshots(kyoku, rules) {
      return interactive.proxy.replayKyokuSnapshots(kyoku, rules);
    },

    branchLogSnapshot(params) {
      return interactive.proxy.branchLogSnapshot(params);
    },

    rolloutLogBranch(params) {
      return heavy.proxy.rolloutLogBranch(params);
    },

    cancelAnalysis,
  };

  return singleton;
}
