/**
 * Interactive "What are the odds...?" modal that dispatches guided CRN Monte Carlo
 * target-yaku chasing simulations to the heavy Web Worker and compares chasing EV vs. normal EV.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Dice5, Loader2, Sparkles, X } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import {
  CHASEABLE_YAKU_GROUPS,
  kindToMpsz,
  type Rules,
  type ThemeId,
  type Tile,
  type TileIndicesMode,
  type TileSetId,
  type YakuOddsResult,
} from '../engine/types';
import type { AppSettings } from '../storage/db';
import { buildEvOptions } from '../storage/db';
import { TileView } from './TileView';

interface YakuOddsModalProps {
  hand14: Tile[];
  doraIndicators: Tile[];
  visibleOutside: number[];
  visibleAkadora: number;
  discardedKinds: number[];
  turn: number;
  maxTurns: number;
  kitaDora?: number;
  rules: Rules;
  settings: AppSettings;
  optimalEv: number | null;
  theme: ThemeId;
  tileSet: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
  onClose: () => void;
}

const QUICK_PRESETS: { id: string; yaku: string[] }[] = [
  { id: 'tanyao_pinfu', yaku: ['tanyao', 'pinfu'] },
  { id: 'honitsu', yaku: ['honitsu'] },
  { id: 'chinitsu', yaku: ['chinitsu'] },
  { id: 'chiitoitsu', yaku: ['chiitoitsu'] },
  { id: 'sanshoku_doujun', yaku: ['sanshoku_doujun'] },
  { id: 'kokushi_musou', yaku: ['kokushi_musou'] },
];

export const YakuOddsModal: React.FC<YakuOddsModalProps> = ({
  hand14,
  doraIndicators,
  visibleOutside,
  visibleAkadora,
  discardedKinds,
  turn,
  maxTurns,
  kitaDora = 0,
  rules,
  settings,
  optimalEv,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
  onClose,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = theme === 'light';

  const [selectedYaku, setSelectedYaku] = useState<string[]>([]);
  const [strictTargetOnly, setStrictTargetOnly] = useState<boolean>(false);
  const [simulations, setSimulations] = useState<number>(3000);
  const [loading, setLoading] = useState<boolean>(false);
  const [result, setResult] = useState<YakuOddsResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const reqIdRef = useRef<number>(0);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const inputFingerprint = useMemo(
    () =>
      JSON.stringify({
        hand: hand14.map((t) => `${t.kind}:${t.is_red ? 1 : 0}`),
        dora: doraIndicators.map((d) => d.kind),
        vis: visibleOutside,
        va: visibleAkadora,
        dk: discardedKinds,
        turn,
        maxTurns,
        kita: kitaDora,
        rules,
        ev: settings.evModel,
        mc: settings.maxCacheStates,
        fa: settings.furitenAware,
        fk: settings.furitenK,
        dt: settings.deepTegawari,
        rf: settings.realisticFuriten,
        rr: settings.realisticRon,
        rc: settings.realisticCutoff,
        kr: settings.realisticKRiichi,
        kd: settings.realisticKDama,
        ik: settings.realisticIppatsuKeep,
        ww: settings.realisticWaitWeights,
        sa: settings.realisticSeatAdjustments,
      }),
    [
      discardedKinds,
      doraIndicators,
      hand14,
      kitaDora,
      maxTurns,
      rules,
      settings.deepTegawari,
      settings.evModel,
      settings.furitenAware,
      settings.furitenK,
      settings.maxCacheStates,
      settings.realisticCutoff,
      settings.realisticFuriten,
      settings.realisticIppatsuKeep,
      settings.realisticKDama,
      settings.realisticKRiichi,
      settings.realisticRon,
      settings.realisticSeatAdjustments,
      settings.realisticWaitWeights,
      turn,
      visibleAkadora,
      visibleOutside,
    ],
  );

  const inputsRef = useRef({
    hand14,
    doraIndicators,
    visibleOutside,
    visibleAkadora,
    discardedKinds,
    turn,
    maxTurns,
    kitaDora,
    rules,
    settings,
  });
  inputsRef.current = {
    hand14,
    doraIndicators,
    visibleOutside,
    visibleAkadora,
    discardedKinds,
    turn,
    maxTurns,
    kitaDora,
    rules,
    settings,
  };

  useEffect(() => {
    if (selectedYaku.length === 0 || inputsRef.current.hand14.length !== 14) {
      reqIdRef.current += 1;
      setResult(null);
      setErrorMsg(null);
      setLoading(false);
      return;
    }

    const reqId = ++reqIdRef.current;
    setLoading(true);
    setErrorMsg(null);

    const timer = window.setTimeout(() => {
      const snap = inputsRef.current;
      const effectiveRules: Rules = { ...snap.rules, max_turns: snap.maxTurns };
      const evOptions = buildEvOptions({ ...snap.settings, rules: effectiveRules }, 3);
      void engine
        .estimateYakuOdds({
          hand14: snap.hand14,
          target_yaku: selectedYaku,
          dora_indicators: snap.doraIndicators.map((d) => d.kind),
          visible_outside: snap.visibleOutside,
          visible_akadora: snap.visibleAkadora,
          discarded_kinds: snap.discardedKinds,
          turn: snap.turn,
          kita_dora: snap.kitaDora,
          rules: effectiveRules,
          options: evOptions,
          simulations,
          strict_target_only: strictTargetOnly,
        })
        .then((res) => {
          if (reqIdRef.current !== reqId) return;
          setResult(res);
          setLoading(false);
        })
        .catch((err) => {
          if (reqIdRef.current !== reqId) return;
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, 30);

    return () => window.clearTimeout(timer);
  }, [engine, inputFingerprint, selectedYaku, simulations, strictTargetOnly]);

  const toggleYaku = (key: string) => {
    setSimulations(3000);
    setSelectedYaku((prev) =>
      prev.includes(key) ? prev.filter((y) => y !== key) : [...prev, key],
    );
  };

  const applyPreset = (yakuList: string[]) => {
    setSimulations(3000);
    setSelectedYaku(yakuList);
  };

  const displayedEv = result ? (strictTargetOnly ? result.strict_ev : result.total_ev) : 0;
  const displayedEvSe = result
    ? ((strictTargetOnly ? result.strict_ev_std_err : result.total_ev_std_err) ?? 0)
    : 0;
  const evDelta =
    optimalEv !== null && result && !result.incompatible ? displayedEv - optimalEv : null;

  const formatPct = (p: number) => {
    const pct = p * 100;
    if (pct === 0) return '0.0%';
    if (pct < 0.1) return '<0.1%';
    return `${pct.toFixed(1)}%`;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="yaku-odds-modal-title"
        className="futari-panel flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div
          className={`flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5 ${
            isLight ? 'border-slate-300 bg-slate-100/80' : 'border-white/10 bg-black/20'
          }`}
        >
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${
                isLight ? 'bg-amber-500/15 text-amber-700' : 'bg-amber-400/20 text-amber-300'
              }`}
            >
              <Dice5 className="h-4.5 w-4.5" />
            </span>
            <div>
              <h3 id="yaku-odds-modal-title" className="text-base font-bold leading-tight">
                {t('mahjong:odds_modal_title')}
              </h3>
              <p className="text-[11px] opacity-70">
                {t('mahjong:odds_modal_subtitle', {
                  turn,
                  max: maxTurns,
                  model:
                    settings.evModel === 'realistic_4p' && rules.mode === 'normal'
                      ? rules.sanma
                        ? t('mahjong:mode_realistic_3p')
                        : t('mahjong:mode_realistic_4p')
                      : rules.sanma
                        ? t('mahjong:mode_normal_3p')
                        : t('mahjong:mode_normal'),
                })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:btn_close')}
            className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
          >
            <X className="h-3.5 w-3.5" />
            {t('common:btn_close')}
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
          {/* Current 14-tile Hand Preview + Dora */}
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 ${
              isLight ? 'border-slate-300 bg-slate-100/70' : 'border-white/10 bg-black/25'
            }`}
            dir="ltr"
          >
            <div className="flex flex-wrap items-center gap-0.5 sm:gap-1">
              {hand14.map((tile, idx) => (
                <TileView
                  key={`${idx}-${tile.kind}-${tile.is_red}`}
                  tile={tile}
                  size="sm"
                  theme={theme}
                  tileSet={tileSet}
                  indicesMode={indicesMode}
                  colorblindMarkers={colorblindMarkers}
                  isDrawnGap={idx === 13}
                />
              ))}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] opacity-80">
              <span>{t('mahjong:dora_indicator')}:</span>
              <div className="flex items-center gap-1">
                {doraIndicators.map((ind, idx) => (
                  <TileView
                    key={`${idx}-${ind.kind}-${ind.is_red}`}
                    tile={ind}
                    size="xs"
                    theme={theme}
                    tileSet={tileSet}
                    indicesMode={indicesMode}
                    colorblindMarkers={colorblindMarkers}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Live Results Panel */}
          <div
            className={`rounded-xl border p-3.5 transition ${
              isLight ? 'border-slate-300 bg-white/80' : 'border-white/15 bg-black/30'
            }`}
          >
            {selectedYaku.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-4 text-center">
                <p className="max-w-md text-xs opacity-75">{t('mahjong:odds_empty_prompt')}</p>
                <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                  {QUICK_PRESETS.filter((p) => !(rules.sanma && p.id === 'sanshoku_doujun')).map(
                    (preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset.yaku)}
                        className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                          isLight
                            ? 'border-slate-300 bg-slate-100 text-slate-800 hover:bg-emerald-100 hover:border-emerald-500'
                            : 'border-white/15 bg-white/5 text-slate-200 hover:bg-emerald-500/20 hover:border-emerald-400/50'
                        }`}
                      >
                        {preset.yaku.map((y) => t(`yaku:${y}`, { defaultValue: y })).join(' + ')}
                      </button>
                    ),
                  )}
                </div>
              </div>
            ) : errorMsg ? (
              <div
                className={`flex items-center gap-2 text-xs ${isLight ? 'text-rose-700' : 'text-rose-400'}`}
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : result?.incompatible ? (
              <div
                className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs ${
                  isLight
                    ? 'border-amber-500/50 bg-amber-50 text-amber-950'
                    : 'border-amber-400/45 bg-amber-500/15 text-amber-100'
                }`}
              >
                <AlertTriangle
                  className={`mt-0.5 h-4 w-4 shrink-0 ${isLight ? 'text-amber-700' : 'text-amber-400'}`}
                />
                <div>
                  <div className="font-bold">{t('mahjong:odds_incompatible_title')}</div>
                  <p className="mt-0.5 opacity-90">
                    {t(`mahjong:odds_conflict_${result.incompatible_reason ?? 'generic'}`, {
                      defaultValue: t('mahjong:odds_conflict_generic'),
                    })}
                  </p>
                </div>
              </div>
            ) : (
              <div
                className={`space-y-3 transition-opacity ${loading ? 'opacity-65' : 'opacity-100'}`}
              >
                {/* Selected Yaku Header + Refine */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wider opacity-65">
                      {t('mahjong:odds_target_label')}:
                    </span>
                    {selectedYaku.map((y) => (
                      <span
                        key={y}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-bold ${
                          isLight
                            ? 'bg-emerald-100 text-emerald-900 border border-emerald-500/40'
                            : 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/40'
                        }`}
                      >
                        {t(`yaku:${y}`, { defaultValue: y })}
                        <button
                          type="button"
                          onClick={() => toggleYaku(y)}
                          aria-label={`${t('common:btn_clear')} ${t(`yaku:${y}`, { defaultValue: y })}`}
                          className="opacity-70 hover:opacity-100 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {loading && <Loader2 className="h-3.5 w-3.5 animate-spin opacity-75" />}
                    <button
                      type="button"
                      disabled={loading || simulations >= 10000}
                      onClick={() => setSimulations(10000)}
                      className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] disabled:opacity-45"
                    >
                      <Sparkles className="h-3 w-3" />
                      {simulations >= 10000
                        ? t('mahjong:odds_refined_10k')
                        : t('mahjong:odds_refine_btn')}
                    </button>
                  </div>
                </div>

                {/* 4 KPI Cards */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 tabular-nums">
                  {/* Target Win % */}
                  <div
                    className={`rounded-lg border p-2.5 ${
                      isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wide opacity-65">
                      {t('mahjong:odds_kpi_win_prob')}
                    </div>
                    <div
                      className={`mt-1 text-xl font-black ${
                        isLight ? 'text-emerald-700' : 'text-emerald-300'
                      }`}
                    >
                      {result ? formatPct(result.target_win_prob) : '—'}
                    </div>
                    {result &&
                      !strictTargetOnly &&
                      result.total_win_prob > result.target_win_prob + 0.001 && (
                        <div className="mt-0.5 text-[10px] opacity-70">
                          {t('mahjong:odds_total_win_sub', {
                            pct: formatPct(result.total_win_prob),
                          })}
                        </div>
                      )}
                  </div>

                  {/* Target Tenpai % */}
                  <div
                    className={`rounded-lg border p-2.5 ${
                      isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wide opacity-65">
                      {t('mahjong:odds_kpi_tenpai_prob')}
                    </div>
                    <div
                      className={`mt-1 text-xl font-black ${
                        isLight ? 'text-sky-700' : 'text-sky-300'
                      }`}
                    >
                      {result ? formatPct(result.target_tenpai_prob) : '—'}
                    </div>
                    <div className="mt-0.5 text-[10px] opacity-70">
                      {t('mahjong:odds_tenpai_sub')}
                    </div>
                  </div>

                  {/* Avg Target Value */}
                  <div
                    className={`rounded-lg border p-2.5 ${
                      isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wide opacity-65">
                      {t('mahjong:odds_kpi_avg_value')}
                    </div>
                    <div
                      className={`mt-1 text-xl font-black ${
                        isLight ? 'text-amber-700' : 'text-amber-300'
                      }`}
                    >
                      {result && result.target_avg_score > 0
                        ? Math.round(result.target_avg_score).toLocaleString()
                        : '—'}
                    </div>
                    <div className="mt-0.5 text-[10px] opacity-70">
                      {result && result.target_avg_han > 0
                        ? t('mahjong:odds_avg_han_sub', {
                            han: result.target_avg_han.toFixed(1),
                          })
                        : t('mahjong:odds_no_hits_sub')}
                    </div>
                  </div>

                  {/* Chasing EV + Delta */}
                  <div
                    className={`rounded-lg border p-2.5 ${
                      isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wide opacity-65">
                      {strictTargetOnly
                        ? t('mahjong:odds_kpi_strict_ev')
                        : t('mahjong:odds_kpi_chasing_ev')}
                    </div>
                    <div className="mt-1 flex items-baseline gap-1.5">
                      <span className="text-xl font-black">
                        {result ? Math.round(displayedEv).toLocaleString() : '—'}
                      </span>
                      {result && displayedEvSe >= 5 && (
                        <span
                          className="text-[11px] font-semibold opacity-65 tabular-nums"
                          title={t('mahjong:odds_se_tooltip')}
                        >
                          ±{Math.round(displayedEvSe).toLocaleString()}
                        </span>
                      )}
                    </div>
                    {evDelta !== null ? (
                      <div
                        className={`mt-0.5 text-[10px] font-bold ${
                          evDelta >= -25
                            ? isLight
                              ? 'text-emerald-700'
                              : 'text-emerald-300'
                            : isLight
                              ? 'text-rose-700'
                              : 'text-rose-300'
                        }`}
                        title={evDelta > 0 ? t('mahjong:odds_positive_delta_hint') : undefined}
                      >
                        {evDelta >= 0 ? '+' : ''}
                        {Math.round(evDelta).toLocaleString()} {t('mahjong:odds_vs_normal')}
                      </div>
                    ) : (
                      result &&
                      !strictTargetOnly && (
                        <div className="mt-0.5 text-[10px] opacity-70">
                          {t('mahjong:odds_strict_ev_sub', {
                            ev: Math.round(result.strict_ev).toLocaleString(),
                          })}
                        </div>
                      )
                    )}
                  </div>
                </div>

                {/* Best Chasing Discard + Runner-Ups */}
                {result?.best_discard && (
                  <div
                    className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs ${
                      isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="font-bold opacity-85">
                        {t('mahjong:odds_best_discard')}:
                      </span>
                      <div className="inline-flex items-center gap-1.5" dir="ltr">
                        <TileView
                          tile={result.best_discard}
                          size="xs"
                          theme={theme}
                          tileSet={tileSet}
                          indicesMode={indicesMode}
                          colorblindMarkers={colorblindMarkers}
                        />
                        <span className="font-mono font-bold">
                          {kindToMpsz(result.best_discard.kind, result.best_discard.is_red)}
                        </span>
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold tabular-nums ${
                          isLight
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-emerald-500/20 text-emerald-200'
                        }`}
                      >
                        {formatPct(result.best_discard_target_prob)}
                      </span>
                    </div>

                    {(() => {
                      const others = result.candidate_discards.filter(
                        (cand) =>
                          cand.discard.kind !== result.best_discard!.kind ||
                          cand.discard.is_red !== result.best_discard!.is_red,
                      );
                      if (others.length === 0) return null;
                      return (
                        <div className="flex flex-wrap items-center gap-2 text-[11px] opacity-75 tabular-nums">
                          <span>{t('mahjong:odds_other_lines')}:</span>
                          {others.slice(0, 3).map((cand, i) => (
                            <span
                              key={`${cand.discard.kind}-${cand.discard.is_red}-${i}`}
                              className="inline-flex items-center gap-1 font-mono"
                            >
                              <span>{kindToMpsz(cand.discard.kind, cand.discard.is_red)}</span>
                              <span className="opacity-80">
                                ({formatPct(cand.target_win_prob)})
                              </span>
                            </span>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {result && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] opacity-60 tabular-nums">
                    <span>
                      {t('mahjong:odds_sim_footer', {
                        count: result.simulations.toLocaleString(),
                      })}
                    </span>
                    {optimalEv !== null && (
                      <span>
                        {t('mahjong:odds_normal_ev_ref', {
                          ev: Math.round(optimalEv).toLocaleString(),
                        })}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Backup Win Mode Toggle + Clear */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--input-bg)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setStrictTargetOnly(false)}
                className={`rounded-md px-2.5 py-1 font-semibold transition cursor-pointer ${
                  !strictTargetOnly
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : 'opacity-75 hover:opacity-100'
                }`}
              >
                {t('mahjong:odds_mode_backup')}
              </button>
              <button
                type="button"
                onClick={() => setStrictTargetOnly(true)}
                className={`rounded-md px-2.5 py-1 font-semibold transition cursor-pointer ${
                  strictTargetOnly
                    ? 'bg-amber-400 text-slate-950 shadow'
                    : 'opacity-75 hover:opacity-100'
                }`}
              >
                {t('mahjong:odds_mode_strict')}
              </button>
            </div>
            {selectedYaku.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedYaku([]);
                  setSimulations(3000);
                }}
                className="futari-btn-secondary px-2.5 py-1 text-xs"
              >
                {t('common:btn_clear')}
              </button>
            )}
          </div>

          {/* Grouped Multi-Select Yaku Chips */}
          <div className="space-y-3">
            {CHASEABLE_YAKU_GROUPS.map((group) => (
              <div key={group.id} className="space-y-1.5">
                <div className="text-[11px] font-bold uppercase tracking-wider opacity-65">
                  {t(`mahjong:odds_group_${group.id}`)}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {group.yaku.map((y) => {
                    const active = selectedYaku.includes(y);
                    const isYakumanGroup = group.id === 'yakuman';
                    const isOtherGroup = group.id === 'other';
                    return (
                      <button
                        key={y}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleYaku(y)}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition cursor-pointer ${
                          active
                            ? isYakumanGroup
                              ? 'border-amber-400 bg-amber-400 text-slate-950 shadow'
                              : isOtherGroup
                                ? 'border-sky-400 bg-sky-400 text-slate-950 shadow'
                                : 'border-emerald-400 bg-emerald-500 text-slate-950 shadow'
                            : isLight
                              ? 'border-slate-300 bg-slate-100/80 text-slate-800 hover:bg-slate-200'
                              : 'border-white/15 bg-white/5 text-slate-200 hover:bg-white/15'
                        }`}
                      >
                        {t(`yaku:${y}`, { defaultValue: y })}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
