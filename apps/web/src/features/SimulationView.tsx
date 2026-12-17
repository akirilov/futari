/**
 * COM Batch Simulation runner (`SimulationView`).
 *
 * Runs deterministic chunks on the `heavy` Web Worker, stops cleanly on unmount,
 * and saves benchmark runs to IndexedDB for comparison in `DetailedAnalysisView`.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cpu, FileText, Play, Save, Square, Swords } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import type {
  BotKind,
  DetailedAnalysisReport,
  HandRecord,
  ParsedGameLog,
  ParsedKyoku,
  Sim4pReport,
} from '../engine/types';
import { saveComBenchmark, type AppSettings } from '../storage/db';

interface SimulationViewProps {
  settings: AppSettings;
  onBenchmarkSaved: () => void;
  onInspectLog?: (log: ParsedGameLog) => void;
  onNotify: (msg: string) => void;
}

export const SimulationView: React.FC<SimulationViewProps> = ({
  settings,
  onBenchmarkSaved,
  onInspectLog,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);

  const [simTab, setSimTab] = useState<'solo' | '4p'>('solo');
  const [numHands, setNumHands] = useState<number>(500);
  const [evThreshold, setEvThreshold] = useState<number>(1);
  const [running, setRunning] = useState<boolean>(false);
  const [doneCount, setDoneCount] = useState<number>(0);
  const [records, setRecords] = useState<HandRecord[]>([]);
  const [report, setReport] = useState<DetailedAnalysisReport | null>(null);

  // 4P / 3P Self-Play state
  const [sim4pSanma, setSim4pSanma] = useState<boolean>(Boolean(settings.rules.sanma));
  const [sim4pMode, setSim4pMode] = useState<'rounds' | 'east_only' | 'hanchan'>('rounds');
  const [sim4pCount, setSim4pCount] = useState<number>(40);
  const [sim4pBot, setSim4pBot] = useState<BotKind>('fast');
  const [sim4pRunning, setSim4pRunning] = useState<boolean>(false);
  const [sim4pReport, setSim4pReport] = useState<Sim4pReport | null>(null);
  const [sim4pSamples, setSim4pSamples] = useState<ParsedKyoku[]>([]);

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

  const run4pSimulation = async () => {
    setSim4pRunning(true);
    setSim4pReport(null);
    setSim4pSamples([]);
    try {
      const baseSeed = Math.floor(Math.random() * 1_000_000_000) + 1;
      const res = await engine.simulate4pChunk({
        rules: { ...settings.rules, sanma: sim4pSanma, mode: 'normal' },
        mode: sim4pMode,
        count: sim4pCount,
        bot_kind: sim4pBot,
        base_seed: baseSeed,
        record_samples: 4,
      });
      if (mountedRef.current) {
        setSim4pReport(res.report);
        setSim4pSamples(res.sample_kyokus);
      }
    } catch (err) {
      onNotify(String(err));
    } finally {
      if (mountedRef.current) {
        setSim4pRunning(false);
      }
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      {/* Mode Tab Switcher: Solo Hand Bench vs 4P Realistic Self-Play */}
      <div className="futari-panel flex flex-wrap items-center gap-2 p-2">
        <button
          type="button"
          onClick={() => setSimTab('solo')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
            simTab === 'solo'
              ? 'bg-emerald-500 text-slate-950 shadow'
              : 'opacity-75 hover:opacity-100'
          }`}
        >
          <Cpu className="h-3.5 w-3.5" />
          {t('mahjong:sim_tab_solo')}
        </button>
        <button
          type="button"
          onClick={() => setSimTab('4p')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
            simTab === '4p'
              ? 'bg-emerald-500 text-slate-950 shadow'
              : 'opacity-75 hover:opacity-100'
          }`}
        >
          <Swords className="h-3.5 w-3.5" />
          {t('mahjong:sim_tab_4p')}
        </button>
      </div>

      {simTab === '4p' ? (
        <div className="futari-panel space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <Swords className={`h-5 w-5 ${isLight ? 'text-emerald-700' : 'text-emerald-400'}`} />
              <div>
                <h2 className="text-lg font-bold">{t('mahjong:sim4p_title')}</h2>
                <p className="text-xs opacity-75">{t('mahjong:sim4p_description')}</p>
              </div>
            </div>
            <div
              className={`inline-flex rounded-lg border p-0.5 text-xs ${
                isLight ? 'border-slate-300 bg-slate-100' : 'border-white/15 bg-black/20'
              }`}
            >
              {([false, true] as const).map((sanmaOpt) => (
                <button
                  key={sanmaOpt ? '3p' : '4p'}
                  type="button"
                  disabled={sim4pRunning}
                  onClick={() => setSim4pSanma(sanmaOpt)}
                  className={`cursor-pointer rounded-md px-2.5 py-1 font-bold transition ${
                    sim4pSanma === sanmaOpt
                      ? 'bg-emerald-400 text-slate-950'
                      : 'opacity-75 hover:opacity-100'
                  }`}
                >
                  {sanmaOpt ? t('mahjong:mode_3p_short') : t('mahjong:mode_4p_short')}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-4">
            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:sim4p_mode_label')}</span>
              <select
                value={sim4pMode}
                disabled={sim4pRunning}
                onChange={(e) => {
                  const m = e.target.value as 'rounds' | 'east_only' | 'hanchan';
                  setSim4pMode(m);
                  setSim4pCount(m === 'rounds' ? 40 : m === 'east_only' ? 6 : 4);
                }}
                className="futari-select w-full"
              >
                <option value="rounds">{t('mahjong:sim4p_mode_rounds')}</option>
                <option value="east_only">{t('mahjong:table4p_east_only')}</option>
                <option value="hanchan">{t('mahjong:table4p_hanchan')}</option>
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:sim4p_count_label')}</span>
              <input
                type="number"
                min={1}
                max={sim4pMode === 'rounds' ? 100 : sim4pMode === 'east_only' ? 20 : 10}
                value={sim4pCount}
                disabled={sim4pRunning}
                onChange={(e) =>
                  setSim4pCount(Math.max(1, Math.min(100, Number(e.target.value) || 10)))
                }
                className="futari-input w-full tabular-nums"
              />
            </label>

            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:table4p_bot_label')}</span>
              <select
                value={sim4pBot}
                disabled={sim4pRunning}
                onChange={(e) => setSim4pBot(e.target.value as BotKind)}
                className="futari-select w-full"
              >
                <option value="fast">{t('mahjong:bot_fast')}</option>
                <option value="houou_analytical">{t('mahjong:bot_houou_analytical')}</option>
              </select>
            </label>

            <div className="flex items-end">
              <button
                type="button"
                disabled={sim4pRunning}
                onClick={() => void run4pSimulation()}
                className="futari-btn-primary inline-flex w-full items-center justify-center gap-1.5 py-2 text-xs"
              >
                <Play className="h-3.5 w-3.5" />
                {sim4pRunning ? t('common:loading') : t('mahjong:sim_run')}
              </button>
            </div>
          </div>

          {sim4pReport &&
            sim4pReport.rounds_played > 0 &&
            (() => {
              const seatN = sim4pReport.player_count === 3 ? 3 : 4;
              return (
                <div className="space-y-4 border-t border-[var(--border-subtle)] pt-4 tabular-nums">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">{t('mahjong:sim4p_win_rate')}</div>
                      <div className="text-xl font-black">
                        {((sim4pReport.wins / (seatN * sim4pReport.rounds_played)) * 100).toFixed(
                          1,
                        )}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">
                        {t('mahjong:sim4p_deal_in_rate')}
                      </div>
                      <div
                        className={`text-xl font-black ${isLight ? 'text-rose-700' : 'text-rose-400'}`}
                      >
                        {(
                          (sim4pReport.deal_in_count / (seatN * sim4pReport.rounds_played)) *
                          100
                        ).toFixed(1)}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">{t('mahjong:sim4p_riichi_rate')}</div>
                      <div className="text-xl font-black">
                        {(
                          (sim4pReport.riichi_declarations / (seatN * sim4pReport.rounds_played)) *
                          100
                        ).toFixed(1)}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">{t('mahjong:sim4p_call_rate')}</div>
                      <div className="text-xl font-black">
                        {(
                          (sim4pReport.open_call_seat_rounds /
                            (seatN * sim4pReport.rounds_played)) *
                          100
                        ).toFixed(1)}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">{t('mahjong:metric_avg_score')}</div>
                      <div
                        className={`text-xl font-black ${
                          isLight ? 'text-amber-700' : 'text-amber-300'
                        }`}
                      >
                        {sim4pReport.wins > 0
                          ? Math.round(
                              sim4pReport.total_win_points / sim4pReport.wins,
                            ).toLocaleString()
                          : '—'}{' '}
                        {t('mahjong:unit_pts')}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">{t('mahjong:sim4p_draw_rate')}</div>
                      <div className="text-xl font-black">
                        {(
                          ((sim4pReport.exhaustive_draws + sim4pReport.abortive_draws) /
                            sim4pReport.rounds_played) *
                          100
                        ).toFixed(1)}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">
                        {t('mahjong:sim4p_avg_win_turn')}
                      </div>
                      <div className="text-xl font-black">
                        {sim4pReport.wins > 0
                          ? (sim4pReport.total_win_turns / sim4pReport.wins).toFixed(1)
                          : '—'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[var(--input-bg)] p-3">
                      <div className="text-[11px] opacity-70">
                        {t('mahjong:sim4p_rounds_played')}
                      </div>
                      <div className="text-xl font-black">{sim4pReport.rounds_played}</div>
                    </div>
                  </div>

                  {sim4pSamples.length > 0 && onInspectLog && (
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-xs ${
                        isLight ? 'border-slate-300 bg-slate-100/80' : 'border-white/10 bg-black/20'
                      }`}
                    >
                      <span>
                        {t('mahjong:sim4p_samples_ready', { count: sim4pSamples.length })}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          onInspectLog({
                            format: 'futari_recorded',
                            player_names: ['East Bot', 'South Bot', 'West Bot', 'North Bot'],
                            rules: { ...settings.rules, sanma: seatN === 3, mode: 'normal' },
                            kyokus: sim4pSamples,
                          })
                        }
                        className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        {t('mahjong:sim4p_inspect_in_log_review')}
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}
        </div>
      ) : (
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
      )}
    </div>
  );
};
