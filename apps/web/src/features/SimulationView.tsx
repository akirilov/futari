/**
 * COM Batch Simulation runner (`SimulationView`).
 *
 * Runs deterministic chunks on the `heavy` Web Worker, stops cleanly on unmount,
 * and saves benchmark runs to IndexedDB for comparison in `DetailedAnalysisView`.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cpu, Play, Save, Square } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import type { DetailedAnalysisReport, HandRecord } from '../engine/types';
import { saveComBenchmark, type AppSettings } from '../storage/db';

interface SimulationViewProps {
  settings: AppSettings;
  onBenchmarkSaved: () => void;
  onNotify: (msg: string) => void;
}

export const SimulationView: React.FC<SimulationViewProps> = ({
  settings,
  onBenchmarkSaved,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);

  const [numHands, setNumHands] = useState<number>(500);
  const [evThreshold, setEvThreshold] = useState<number>(1);
  const [running, setRunning] = useState<boolean>(false);
  const [doneCount, setDoneCount] = useState<number>(0);
  const [records, setRecords] = useState<HandRecord[]>([]);
  const [report, setReport] = useState<DetailedAnalysisReport | null>(null);

  const stopRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRef.current = true;
    };
  }, []);

  const runSimulation = async () => {
    stopRef.current = false;
    setRunning(true);
    setDoneCount(0);
    setRecords([]);
    setReport(null);

    const baseSeed = Math.floor(Math.random() * 1_000_000_000) + 1;
    const chunkSize = evThreshold >= 2 ? 10 : 40;
    const previewInterval = Math.max(chunkSize * 4, Math.floor(numHands / 5));
    let nextPreviewAt = previewInterval;
    const collected: HandRecord[] = [];
    const emptyFilter = {
      recent_n: null,
      mode: null,
      min_start_shanten: null,
      max_start_shanten: null,
      min_end_shanten: null,
      max_end_shanten: null,
      riichi: null,
      required_yaku: [],
      yaku_logic: 'and' as const,
    };

    try {
      for (let start = 0; start < numHands; start += chunkSize) {
        if (stopRef.current) break;
        const count = Math.min(chunkSize, numHands - start);
        const chunk = await engine.simulateChunk(
          settings.rules,
          evThreshold,
          start,
          count,
          baseSeed,
        );
        if (stopRef.current || !mountedRef.current) break;
        collected.push(...chunk);
        setDoneCount(collected.length);

        if (collected.length >= nextPreviewAt && collected.length < numHands) {
          nextPreviewAt += previewInterval;
          const rep = await engine.computeDetailedAnalysis(collected, emptyFilter);
          if (!mountedRef.current) break;
          setReport(rep);
        }
      }

      if (!mountedRef.current) return;
      setRecords(collected);
      if (collected.length > 0) {
        const finalRep = await engine.computeDetailedAnalysis(collected, emptyFilter);
        if (mountedRef.current) {
          setReport(finalRep);
        }
      }
    } finally {
      if (mountedRef.current) {
        setRunning(false);
      }
    }
  };

  const handleSaveBenchmark = async () => {
    if (records.length === 0) return;
    const isSanma = Boolean(settings.rules.sanma);
    const saved = await saveComBenchmark(
      settings.rules.preset,
      settings.rules.mode,
      records,
      isSanma,
    );
    if (!saved) {
      onNotify(t('mahjong:sim_save_error'));
      return;
    }
    onBenchmarkSaved();
    onNotify(
      t('mahjong:sim_save_success', {
        count: records.length.toLocaleString(),
        preset: settings.rules.preset,
        mode: t(`mahjong:mode_${settings.rules.mode}`, { defaultValue: settings.rules.mode }),
        players: isSanma ? '3P' : '4P',
      }),
    );
  };

  const isLight = settings.theme === 'light';

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="futari-panel p-5 space-y-4">
        <div className="flex items-center gap-2.5">
          <Cpu className={`h-5 w-5 ${isLight ? 'text-emerald-700' : 'text-emerald-400'}`} />
          <div>
            <h2 className="flex items-center gap-2 text-lg font-bold">
              <span>{t('mahjong:sim_title')}</span>
              <span
                className={`rounded-md px-1.5 py-0.5 text-[10px] font-extrabold ${
                  settings.rules.sanma
                    ? 'bg-amber-400 text-slate-950'
                    : isLight
                      ? 'bg-emerald-100 text-emerald-900'
                      : 'bg-emerald-500/25 text-emerald-200'
                }`}
              >
                {settings.rules.sanma ? t('mahjong:badge_3p_sanma') : '4P'}
              </span>
            </h2>
            <p className="text-xs opacity-75">{t('mahjong:sim_description')}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 text-xs">
          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:sim_num_hands')}</span>
            <input
              type="number"
              min={10}
              max={20000}
              step={100}
              value={numHands}
              disabled={running}
              onChange={(e) =>
                setNumHands(Math.max(10, Math.min(20000, Number(e.target.value) || 100)))
              }
              className="futari-input w-full tabular-nums"
            />
          </label>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:sim_ev_threshold')}</span>
            <select
              value={evThreshold}
              disabled={running}
              onChange={(e) => setEvThreshold(Number(e.target.value))}
              className="futari-select w-full"
            >
              <option value={0}>{t('mahjong:sim_thresh_0')}</option>
              <option value={1}>{t('mahjong:sim_thresh_1')}</option>
              <option value={2}>{t('mahjong:sim_thresh_2')}</option>
            </select>
          </label>

          <div className="flex items-end gap-2">
            {!running ? (
              <button
                type="button"
                onClick={() => void runSimulation()}
                className="futari-btn-primary inline-flex flex-1 items-center justify-center gap-1.5 py-2 text-xs"
              >
                <Play className="h-3.5 w-3.5" />
                {t('mahjong:sim_run')}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  stopRef.current = true;
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-rose-600 py-2 text-xs font-bold text-white"
              >
                <Square className="h-3.5 w-3.5" />
                {t('mahjong:sim_stop')}
              </button>
            )}
          </div>
        </div>

        {/* Progress Bar */}
        {(running || doneCount > 0) && (
          <div className="space-y-1.5">
            <div className="flex justify-between text-xs tabular-nums">
              <span>{t('mahjong:sim_progress', { done: doneCount, total: numHands })}</span>
              <span>{Math.round((doneCount / numHands) * 100)}%</span>
            </div>
            <div
              className={`h-2.5 overflow-hidden rounded-full ${isLight ? 'bg-slate-900/10' : 'bg-white/10'}`}
            >
              <div
                className="h-full bg-emerald-400 transition-all duration-150"
                style={{ width: `${Math.min(100, (doneCount / numHands) * 100)}%` }}
              />
            </div>
          </div>
        )}

        {/* Simulation Summary Preview */}
        {report && report.hands_played > 0 && (
          <div className="space-y-4 border-t border-[var(--border-subtle)] pt-4 tabular-nums">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl bg-[var(--input-bg)] p-3">
                <div className="text-[11px] opacity-70">{t('mahjong:metric_ev')}</div>
                <div
                  className={`text-xl font-black ${isLight ? 'text-emerald-700' : 'text-emerald-300'}`}
                >
                  {Math.round(report.expected_value).toLocaleString()} {t('mahjong:unit_pts')}
                </div>
              </div>
              <div className="rounded-xl bg-[var(--input-bg)] p-3">
                <div className="text-[11px] opacity-70">{t('mahjong:metric_win_rate')}</div>
                <div className="text-xl font-black">{(report.win_rate * 100).toFixed(2)}%</div>
              </div>
              <div className="rounded-xl bg-[var(--input-bg)] p-3">
                <div className="text-[11px] opacity-70">{t('mahjong:metric_tenpai_rate')}</div>
                <div className="text-xl font-black">{(report.tenpai_rate * 100).toFixed(2)}%</div>
              </div>
              <div className="rounded-xl bg-[var(--input-bg)] p-3">
                <div className="text-[11px] opacity-70">{t('mahjong:metric_avg_score')}</div>
                <div
                  className={`text-xl font-black ${isLight ? 'text-amber-700' : 'text-amber-300'}`}
                >
                  {Math.round(report.avg_win_score).toLocaleString()} {t('mahjong:unit_pts')}
                </div>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                disabled={running || records.length === 0}
                onClick={() => void handleSaveBenchmark()}
                className="futari-btn-primary inline-flex items-center gap-1.5 px-4 py-2 text-xs disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" />
                {t('mahjong:sim_save_benchmark')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
