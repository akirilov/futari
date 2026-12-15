/**
 * Non-optimal move divergence pill and floating side-by-side comparison popover for `HandReviewView`.
 *
 * Displays inline signed deltas (`Your Move − Optimal`) for EV, Win %, Tenpai %, Avg Win
 * (and Ukeire count when both moves are discards). Hovering or clicking opens a popover with:
 * - Optimal (Blue) vs. Your Move (Red) metric comparison cards
 * - Side-by-side stacked dual-bar Yaku and Tenpai Wait charts (matching `AvgWinPopover` / `TenpaiWaitPopover`)
 * - Combined Ukeire tile diff with Blue borders for Optimal-only tiles, Red borders for
 *   Your-Move-only tiles, and neutral frames for shared improving draws.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart2, Loader2 } from 'lucide-react';
import {
  kindToMpsz,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type ThemeId,
  type Tile,
  type TileIndicesMode,
  type TileSetId,
  type TurnActionKind,
} from '../engine/types';
import { TileView } from './TileView';
import { FloatingPopoverSurface } from './FloatingPopover';
import { useFloatingPopover } from './useFloatingPopover';
import { getCachedBreakdown, loadBreakdownCached } from './breakdownCache';
import {
  formatSignedCount,
  formatSignedPct,
  formatSignedPts,
  mergeUkeireDiff,
  mergeWaitsComparison,
  mergeYakuComparison,
  type ReviewMoveComparison,
} from './moveComparisonUtils';

export interface MoveComparisonPopoverProps {
  comparison: ReviewMoveComparison;
  loadExplain: (
    action: ExplainActionKind,
    tile: Tile,
    forceDama: boolean | null,
  ) => Promise<DiscardYakuBreakdown>;
  remainingByKind?: number[];
  riichiLabel: string;
  theme: ThemeId;
  tileSet?: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
}

export const MoveComparisonPopover: React.FC<MoveComparisonPopoverProps> = ({
  comparison,
  loadExplain,
  remainingByKind,
  riichiLabel,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
}) => {
  const { t } = useTranslation(['mahjong', 'yaku']);
  const isLight = theme === 'light';

  const optExplain = comparison.optimal.explain;
  const yourExplain = comparison.yours.explain;
  const optKey = optExplain?.cacheKey ?? '';
  const yourKey = yourExplain?.cacheKey ?? '';
  const combinedKey = `${optKey}|${yourKey}`;

  const [optData, setOptData] = useState<DiscardYakuBreakdown | null>(() =>
    optKey ? (getCachedBreakdown(optKey) ?? null) : null,
  );
  const [yourData, setYourData] = useState<DiscardYakuBreakdown | null>(() =>
    yourKey ? (getCachedBreakdown(yourKey) ?? null) : null,
  );
  const [loading, setLoading] = useState(false);

  const activeKeyRef = useRef<string>(combinedKey);
  const loadExplainRef = useRef(loadExplain);
  loadExplainRef.current = loadExplain;
  const optExplainRef = useRef(optExplain);
  optExplainRef.current = optExplain;
  const yourExplainRef = useRef(yourExplain);
  yourExplainRef.current = yourExplain;

  useEffect(() => {
    activeKeyRef.current = combinedKey;
    setOptData(optKey ? (getCachedBreakdown(optKey) ?? null) : null);
    setYourData(yourKey ? (getCachedBreakdown(yourKey) ?? null) : null);
    setLoading(false);
  }, [combinedKey, optKey, yourKey]);

  const isAlreadyCached = useCallback((): boolean => {
    if (!optKey && !yourKey) return true;
    const optOk = !optKey || Boolean(getCachedBreakdown(optKey));
    const yourOk = !yourKey || Boolean(getCachedBreakdown(yourKey));
    return optOk && yourOk;
  }, [optKey, yourKey]);

  const ensureLoaded = useCallback(() => {
    const reqKey = combinedKey;
    const oe = optExplainRef.current;
    const ye = yourExplainRef.current;
    if (!oe && !ye) return;

    const cachedOpt = oe ? (getCachedBreakdown(oe.cacheKey) ?? null) : null;
    const cachedYour = ye ? (getCachedBreakdown(ye.cacheKey) ?? null) : null;
    if ((!oe || cachedOpt) && (!ye || cachedYour)) {
      setOptData(cachedOpt);
      setYourData(cachedYour);
      setLoading(false);
      return;
    }

    setLoading(true);
    const pOpt = oe
      ? loadBreakdownCached(oe.cacheKey, () =>
          loadExplainRef.current(oe.action, oe.tile, oe.forceDama),
        )
      : Promise.resolve(null);
    const pYour = ye
      ? loadBreakdownCached(ye.cacheKey, () =>
          loadExplainRef.current(ye.action, ye.tile, ye.forceDama),
        )
      : Promise.resolve(null);

    void Promise.all([pOpt, pYour])
      .then(([oRes, yRes]) => {
        if (activeKeyRef.current === reqKey) {
          setOptData(oRes);
          setYourData(yRes);
          setLoading(false);
        }
      })
      .catch(() => {
        if (activeKeyRef.current === reqKey) {
          setLoading(false);
        }
      });
  }, [combinedKey]);

  const {
    open,
    coords,
    triggerRef,
    popoverRef,
    openNow,
    togglePin,
    scheduleClose,
    cancelTimers,
    handleTriggerPointerDown,
    handleTriggerFocus,
    handleBlur,
  } = useFloatingPopover<HTMLButtonElement>({
    skipDelay: isAlreadyCached,
    onOpen: ensureLoaded,
    repositionDeps: [optData, yourData, loading, combinedKey],
  });

  useEffect(() => {
    if (!open) return;
    ensureLoaded();
  }, [open, ensureLoaded]);

  const mergedYaku = useMemo(
    () => (optData || yourData ? mergeYakuComparison(optData, yourData, 10) : []),
    [optData, yourData],
  );
  const mergedWaits = useMemo(
    () =>
      optData || yourData
        ? mergeWaitsComparison(optData, yourData, 8)
        : { rows: [], otherOpt: 0, otherYours: 0 },
    [optData, yourData],
  );
  const ukeireDiff = useMemo(() => {
    if (!comparison.hasUkeireDiff) return null;
    return mergeUkeireDiff(
      comparison.optimal.ukeireTiles ?? [],
      comparison.yours.ukeireTiles ?? [],
      remainingByKind,
    );
  }, [
    comparison.hasUkeireDiff,
    comparison.optimal.ukeireTiles,
    comparison.yours.ukeireTiles,
    remainingByKind,
  ]);

  const formatPct = (p: number): string => {
    const pct = p * 100;
    if (pct >= 99.5) return '100%';
    if (pct >= 10) return `${Math.round(pct)}%`;
    return `${pct.toFixed(1)}%`;
  };

  const formatOuts = (outs: number): string => {
    if (Math.abs(outs - Math.round(outs)) < 0.05) {
      return String(Math.round(outs));
    }
    return outs.toFixed(1);
  };

  const actionBadgeText = (action: TurnActionKind): string | null => {
    if (action === 'riichi') return riichiLabel;
    if (action === 'dama') return t('mahjong:ev_dama_badge');
    if (action === 'kita') return t('mahjong:kita_short');
    if (action === 'ankan') return t('mahjong:ankan_badge');
    return null;
  };

  const deltaToneOnTable = (val: number | null, eps = 0.0005): string => {
    if (val === null || Math.abs(val) < eps) return 'text-slate-300';
    return val > 0 ? 'text-emerald-300' : 'text-rose-300';
  };

  const deltaToneInPopover = (val: number | null, eps = 0.0005): string => {
    if (val === null || Math.abs(val) < eps) return 'opacity-60';
    if (val > 0) return isLight ? 'text-emerald-700' : 'text-emerald-300';
    return isLight ? 'text-rose-700' : 'text-rose-300';
  };

  const { deltas, optimal, yours } = comparison;
  const optBadge = actionBadgeText(optimal.action);
  const yourBadge = actionBadgeText(yours.action);
  const bothTenpai = optimal.shantenAfter === 0 && yours.shantenAfter === 0;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onPointerDown={handleTriggerPointerDown}
        onClick={(e) => {
          e.stopPropagation();
          togglePin();
        }}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') openNow(80);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') scheduleClose();
        }}
        onFocus={handleTriggerFocus}
        onBlur={handleBlur}
        aria-expanded={open}
        aria-label={t('mahjong:review_diff_pill_aria')}
        title={t('mahjong:review_diff_pill_tooltip')}
        className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-full border border-sky-400/40 bg-black/40 px-2.5 py-1 text-[11px] font-semibold text-slate-100 tabular-nums transition hover:border-sky-300/75 hover:bg-black/55 cursor-help"
      >
        <span className="inline-flex items-center gap-1 font-bold text-sky-300">
          <BarChart2 className="h-3 w-3 shrink-0" />
          <span>{t('mahjong:review_diff_pill_label')}</span>
        </span>
        {deltas.evDiff !== null && (
          <span className="inline-flex items-center gap-0.5">
            <span className="opacity-70">{t('mahjong:review_diff_short_ev')}</span>
            <span className={`font-bold ${deltaToneOnTable(deltas.evDiff, 0.5)}`}>
              {formatSignedPts(deltas.evDiff)}
            </span>
          </span>
        )}
        {deltas.winProbDiff !== null && (
          <span className="inline-flex items-center gap-0.5">
            <span className="opacity-70">{t('mahjong:review_diff_short_win')}</span>
            <span className={`font-bold ${deltaToneOnTable(deltas.winProbDiff, 0.0005)}`}>
              {formatSignedPct(deltas.winProbDiff)}
            </span>
          </span>
        )}
        {deltas.tenpaiProbDiff !== null && (
          <span className="inline-flex items-center gap-0.5">
            <span className="opacity-70">{t('mahjong:review_diff_short_tenpai')}</span>
            <span className={`font-bold ${deltaToneOnTable(deltas.tenpaiProbDiff, 0.0005)}`}>
              {formatSignedPct(deltas.tenpaiProbDiff)}
            </span>
          </span>
        )}
        {deltas.avgWinDiff !== null && (
          <span className="inline-flex items-center gap-0.5">
            <span className="opacity-70">{t('mahjong:review_diff_short_avg')}</span>
            <span className={`font-bold ${deltaToneOnTable(deltas.avgWinDiff, 0.5)}`}>
              {formatSignedPts(deltas.avgWinDiff)}
            </span>
          </span>
        )}
        {deltas.ukeireDiff !== null && !deltas.shantenMismatch && (
          <span className="inline-flex items-center gap-0.5">
            <span className="opacity-70">{t('mahjong:review_diff_short_ukeire')}</span>
            <span className={`font-bold ${deltaToneOnTable(deltas.ukeireDiff, 0.5)}`}>
              {formatSignedCount(deltas.ukeireDiff)}
            </span>
          </span>
        )}
      </button>

      <FloatingPopoverSurface
        open={open}
        popoverRef={popoverRef}
        coords={coords}
        role="dialog"
        onCancelClose={cancelTimers}
        onScheduleClose={scheduleClose}
        onBlur={handleBlur}
        className={`z-[95] !max-h-[82vh] ${
          comparison.hasBreakdownCharts
            ? 'w-[min(42rem,calc(100vw-20px))]'
            : 'w-[min(28rem,calc(100vw-20px))]'
        } rounded-xl border p-3.5 text-xs shadow-2xl backdrop-blur-md ${
          isLight
            ? 'border-slate-300 bg-white/98 text-slate-900'
            : 'border-sky-400/40 bg-slate-950/96 text-slate-100'
        }`}
      >
        {/* Header: Title + Blue (Optimal) vs. Red (Yours) Move Legend */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
          <div>
            <div className="font-extrabold leading-tight">
              {t('mahjong:review_diff_popover_title')}
            </div>
            <div className="text-[10px] opacity-70">
              {t('mahjong:review_diff_popover_subtitle')}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] tabular-nums">
            <div className="flex items-center gap-1.5 font-bold">
              <span className={`h-2 w-2 rounded-full ${isLight ? 'bg-sky-600' : 'bg-sky-400'}`} />
              <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                {t('mahjong:review_diff_legend_optimal')}
              </span>
              <TileView
                tile={optimal.tile}
                size="xs"
                theme={theme}
                tileSet={tileSet}
                indicesMode={indicesMode}
                colorblindMarkers={colorblindMarkers}
                rotated={optimal.action === 'riichi'}
              />
              <span className="font-mono">
                {kindToMpsz(optimal.tile.kind, optimal.tile.is_red)}
              </span>
              {optBadge && (
                <span
                  className={`rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                    isLight
                      ? 'border-sky-500/45 bg-sky-100 text-sky-900'
                      : 'border-sky-400/45 bg-sky-500/20 text-sky-200'
                  }`}
                >
                  {optBadge}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 font-bold">
              <span className={`h-2 w-2 rounded-full ${isLight ? 'bg-rose-600' : 'bg-rose-400'}`} />
              <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                {t('mahjong:review_diff_legend_yours')}
              </span>
              <TileView
                tile={yours.tile}
                size="xs"
                theme={theme}
                tileSet={tileSet}
                indicesMode={indicesMode}
                colorblindMarkers={colorblindMarkers}
                rotated={yours.action === 'riichi'}
              />
              <span className="font-mono">{kindToMpsz(yours.tile.kind, yours.tile.is_red)}</span>
              {yourBadge && (
                <span
                  className={`rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                    isLight
                      ? 'border-rose-500/45 bg-rose-100 text-rose-900'
                      : 'border-rose-400/45 bg-rose-500/20 text-rose-200'
                  }`}
                >
                  {yourBadge}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 4-Metric Comparison Strip */}
        <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4 tabular-nums">
          {[
            {
              key: 'ev',
              label: t('mahjong:col_ev'),
              delta: deltas.evDiff !== null ? formatSignedPts(deltas.evDiff) : '—',
              tone: deltaToneInPopover(deltas.evDiff, 0.5),
              optVal: optimal.evComputed ? Math.round(optimal.ev).toLocaleString() : '—',
              yourVal: yours.evComputed ? Math.round(yours.ev).toLocaleString() : '—',
            },
            {
              key: 'win',
              label: t('mahjong:col_win_prob'),
              delta: deltas.winProbDiff !== null ? formatSignedPct(deltas.winProbDiff) : '—',
              tone: deltaToneInPopover(deltas.winProbDiff, 0.0005),
              optVal: optimal.winProb !== null ? `${(optimal.winProb * 100).toFixed(1)}%` : '—',
              yourVal: yours.winProb !== null ? `${(yours.winProb * 100).toFixed(1)}%` : '—',
            },
            {
              key: 'tenpai',
              label: t('mahjong:col_tenpai_prob'),
              delta: deltas.tenpaiProbDiff !== null ? formatSignedPct(deltas.tenpaiProbDiff) : '—',
              tone: deltaToneInPopover(deltas.tenpaiProbDiff, 0.0005),
              optVal:
                optimal.tenpaiProb !== null ? `${(optimal.tenpaiProb * 100).toFixed(1)}%` : '—',
              yourVal: yours.tenpaiProb !== null ? `${(yours.tenpaiProb * 100).toFixed(1)}%` : '—',
            },
            {
              key: 'avg',
              label: t('mahjong:col_avg_score'),
              delta: deltas.avgWinDiff !== null ? formatSignedPts(deltas.avgWinDiff) : '—',
              tone: deltaToneInPopover(deltas.avgWinDiff, 0.5),
              optVal:
                optimal.avgWin !== null && optimal.avgWin > 0
                  ? Math.round(optimal.avgWin).toLocaleString()
                  : '—',
              yourVal:
                yours.avgWin !== null && yours.avgWin > 0
                  ? Math.round(yours.avgWin).toLocaleString()
                  : '—',
            },
          ].map((m) => (
            <div
              key={m.key}
              className={`rounded-lg border px-2.5 py-1.5 ${
                isLight ? 'border-slate-200 bg-slate-50/90' : 'border-white/10 bg-white/[0.04]'
              }`}
            >
              <div className="flex items-center justify-between gap-1 text-[10px]">
                <span className="font-semibold opacity-70">{m.label}</span>
                <span className={`font-extrabold ${m.tone}`}>{m.delta}</span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] font-bold">
                <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>{m.optVal}</span>
                <span className="text-[9px] opacity-45">vs</span>
                <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>{m.yourVal}</span>
              </div>
            </div>
          ))}
        </div>

        {/* Side-by-Side Dual-Bar Yaku & Tenpai Waits Charts */}
        {comparison.hasBreakdownCharts && (
          <div className="mt-3">
            {loading && !optData && !yourData ? (
              <div className="flex items-center justify-center gap-1.5 py-6 text-[11px] opacity-75">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{t('mahjong:avg_win_yaku_loading')}</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {/* Left Column: Yaku Breakdown */}
                <div
                  className={`rounded-lg border p-2.5 ${
                    isLight ? 'border-slate-200 bg-slate-50/60' : 'border-white/10 bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 pb-1">
                    <span className="text-[11px] font-bold">{t('mahjong:avg_win_yaku_title')}</span>
                    {optData?.avg_han || yourData?.avg_han ? (
                      <div className="flex items-center gap-2 text-[10px] tabular-nums">
                        <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                          {optData && optData.avg_han > 0
                            ? t('mahjong:avg_win_han_sub', { han: optData.avg_han.toFixed(1) })
                            : '—'}
                        </span>
                        <span className="opacity-40">/</span>
                        <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                          {yourData && yourData.avg_han > 0
                            ? t('mahjong:avg_win_han_sub', { han: yourData.avg_han.toFixed(1) })
                            : '—'}
                        </span>
                      </div>
                    ) : null}
                  </div>

                  {mergedYaku.length === 0 ? (
                    <div className="py-3 text-center text-[11px] opacity-65">
                      {t('mahjong:avg_win_yaku_empty')}
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1 text-[9px] font-bold uppercase tracking-wider opacity-75">
                        <span>{t('mahjong:review_result_yaku_heading')}</span>
                        <div className="flex items-center gap-1.5 tabular-nums">
                          <span
                            className={`w-10 text-right ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
                          >
                            {t('mahjong:review_diff_col_optimal')}
                          </span>
                          <span
                            className={`w-10 text-right ${isLight ? 'text-rose-700' : 'text-rose-300'}`}
                          >
                            {t('mahjong:review_diff_col_yours')}
                          </span>
                        </div>
                      </div>
                      <ul className="mt-1.5 space-y-1.5">
                        {mergedYaku.map((row) => {
                          const oW =
                            row.optProb >= 0.005
                              ? Math.max(2, Math.min(100, row.optProb * 100))
                              : 0;
                          const yW =
                            row.yourProb >= 0.005
                              ? Math.max(2, Math.min(100, row.yourProb * 100))
                              : 0;
                          return (
                            <li key={row.yaku} className="space-y-0.5">
                              <div className="flex items-center justify-between gap-2 text-[11px] leading-tight">
                                <span className="truncate font-medium">
                                  {t(`yaku:${row.yaku}`, { defaultValue: row.yaku })}
                                </span>
                                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-bold tabular-nums">
                                  <span
                                    className={`w-10 text-right ${
                                      row.optProb >= 0.005
                                        ? isLight
                                          ? 'text-sky-700'
                                          : 'text-sky-300'
                                        : 'opacity-30'
                                    }`}
                                  >
                                    {row.optProb >= 0.005 ? formatPct(row.optProb) : '—'}
                                  </span>
                                  <span
                                    className={`w-10 text-right ${
                                      row.yourProb >= 0.005
                                        ? isLight
                                          ? 'text-rose-700'
                                          : 'text-rose-300'
                                        : 'opacity-30'
                                    }`}
                                  >
                                    {row.yourProb >= 0.005 ? formatPct(row.yourProb) : '—'}
                                  </span>
                                </div>
                              </div>
                              <div className="space-y-[2px]">
                                <div
                                  className={`h-1 w-full overflow-hidden rounded-full ${
                                    isLight ? 'bg-slate-200/80' : 'bg-white/8'
                                  }`}
                                >
                                  {oW > 0 && (
                                    <div
                                      style={{ width: `${oW}%` }}
                                      className={`h-full rounded-full ${
                                        isLight ? 'bg-sky-600' : 'bg-sky-400'
                                      }`}
                                    />
                                  )}
                                </div>
                                <div
                                  className={`h-1 w-full overflow-hidden rounded-full ${
                                    isLight ? 'bg-slate-200/80' : 'bg-white/8'
                                  }`}
                                >
                                  {yW > 0 && (
                                    <div
                                      style={{ width: `${yW}%` }}
                                      className={`h-full rounded-full ${
                                        isLight ? 'bg-rose-600' : 'bg-rose-400'
                                      }`}
                                    />
                                  )}
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </div>

                {/* Right Column: Tenpai Wait Shapes Breakdown */}
                <div
                  className={`rounded-lg border p-2.5 ${
                    isLight ? 'border-slate-200 bg-slate-50/60' : 'border-white/10 bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 pb-1">
                    <span className="text-[11px] font-bold">{t('mahjong:tenpai_wait_title')}</span>
                    {optData?.avg_wait_outs || yourData?.avg_wait_outs ? (
                      <div className="flex items-center gap-2 text-[10px] tabular-nums">
                        <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                          {optData && optData.avg_wait_outs > 0
                            ? t('mahjong:tenpai_wait_avg_outs', {
                                outs: optData.avg_wait_outs.toFixed(1),
                              })
                            : '—'}
                        </span>
                        <span className="opacity-40">/</span>
                        <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                          {yourData && yourData.avg_wait_outs > 0
                            ? t('mahjong:tenpai_wait_avg_outs', {
                                outs: yourData.avg_wait_outs.toFixed(1),
                              })
                            : '—'}
                        </span>
                      </div>
                    ) : null}
                  </div>

                  {mergedWaits.rows.length === 0 ? (
                    <div className="py-3 text-center text-[11px] opacity-65">
                      {t('mahjong:tenpai_wait_empty')}
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1 text-[9px] font-bold uppercase tracking-wider opacity-75">
                        <span>{t('mahjong:col_ukeire')}</span>
                        <div className="flex items-center gap-1.5 tabular-nums">
                          <span
                            className={`w-10 text-right ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
                          >
                            {t('mahjong:review_diff_col_optimal')}
                          </span>
                          <span
                            className={`w-10 text-right ${isLight ? 'text-rose-700' : 'text-rose-300'}`}
                          >
                            {t('mahjong:review_diff_col_yours')}
                          </span>
                        </div>
                      </div>
                      <ul className="mt-1.5 space-y-1.5">
                        {mergedWaits.rows.map((row) => {
                          const oW =
                            row.optProb >= 0.005
                              ? Math.max(2, Math.min(100, row.optProb * 100))
                              : 0;
                          const yW =
                            row.yourProb >= 0.005
                              ? Math.max(2, Math.min(100, row.yourProb * 100))
                              : 0;
                          const isOptFuriten = row.optProb >= 0.005 && row.optFuritenProb >= 0.5;
                          const isYourFuriten = row.yourProb >= 0.005 && row.yourFuritenProb >= 0.5;
                          const visibleKinds = row.waits.slice(0, 4);
                          const overflowKinds = row.waits.length - visibleKinds.length;
                          return (
                            <li key={row.key} className="space-y-0.5">
                              <div className="flex items-center justify-between gap-2">
                                <div
                                  className="flex min-w-0 flex-wrap items-center gap-0.5"
                                  dir="ltr"
                                >
                                  {visibleKinds.map((k) => (
                                    <TileView
                                      key={k}
                                      tile={{ kind: k, is_red: false }}
                                      size="xs"
                                      theme={theme}
                                      tileSet={tileSet}
                                      indicesMode={indicesMode}
                                      colorblindMarkers={colorblindMarkers}
                                    />
                                  ))}
                                  {overflowKinds > 0 && (
                                    <span
                                      className={`ms-0.5 rounded px-1 py-0.5 text-[9px] font-bold opacity-80 ${
                                        isLight ? 'bg-slate-200 text-slate-700' : 'bg-white/10'
                                      }`}
                                    >
                                      +{overflowKinds}
                                    </span>
                                  )}
                                  <span className="ms-1 text-[10px] opacity-65 tabular-nums">
                                    {t('mahjong:tenpai_wait_outs_short', {
                                      outs: formatOuts(row.avgRemaining),
                                    })}
                                  </span>
                                  {(isOptFuriten || isYourFuriten) && (
                                    <span
                                      className={`ms-1 rounded border px-1 py-0.5 text-[9px] font-bold leading-none ${
                                        isLight
                                          ? 'border-amber-600/40 bg-amber-50 text-amber-900'
                                          : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                                      }`}
                                    >
                                      {t('mahjong:furiten_badge')}
                                    </span>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-bold tabular-nums">
                                  <span
                                    className={`w-10 text-right ${
                                      row.optProb >= 0.005
                                        ? isLight
                                          ? 'text-sky-700'
                                          : 'text-sky-300'
                                        : 'opacity-30'
                                    }`}
                                  >
                                    {row.optProb >= 0.005 ? formatPct(row.optProb) : '—'}
                                  </span>
                                  <span
                                    className={`w-10 text-right ${
                                      row.yourProb >= 0.005
                                        ? isLight
                                          ? 'text-rose-700'
                                          : 'text-rose-300'
                                        : 'opacity-30'
                                    }`}
                                  >
                                    {row.yourProb >= 0.005 ? formatPct(row.yourProb) : '—'}
                                  </span>
                                </div>
                              </div>
                              <div className="space-y-[2px]">
                                <div
                                  className={`h-1 w-full overflow-hidden rounded-full ${
                                    isLight ? 'bg-slate-200/80' : 'bg-white/8'
                                  }`}
                                >
                                  {oW > 0 && (
                                    <div
                                      style={{ width: `${oW}%` }}
                                      className={`h-full rounded-full ${
                                        isOptFuriten
                                          ? isLight
                                            ? 'bg-amber-600'
                                            : 'bg-amber-400'
                                          : isLight
                                            ? 'bg-sky-600'
                                            : 'bg-sky-400'
                                      }`}
                                    />
                                  )}
                                </div>
                                <div
                                  className={`h-1 w-full overflow-hidden rounded-full ${
                                    isLight ? 'bg-slate-200/80' : 'bg-white/8'
                                  }`}
                                >
                                  {yW > 0 && (
                                    <div
                                      style={{ width: `${yW}%` }}
                                      className={`h-full rounded-full ${
                                        isYourFuriten
                                          ? isLight
                                            ? 'bg-amber-600'
                                            : 'bg-amber-400'
                                          : isLight
                                            ? 'bg-rose-600'
                                            : 'bg-rose-400'
                                      }`}
                                    />
                                  )}
                                </div>
                              </div>
                            </li>
                          );
                        })}
                        {(mergedWaits.otherOpt >= 0.005 || mergedWaits.otherYours >= 0.005) && (
                          <li className="flex items-center justify-between pt-0.5 text-[10px] opacity-65 tabular-nums">
                            <span>{t('mahjong:tenpai_wait_other')}</span>
                            <div className="flex items-center gap-1.5 font-mono font-bold">
                              <span className="w-10 text-right">
                                {mergedWaits.otherOpt >= 0.005
                                  ? formatPct(mergedWaits.otherOpt)
                                  : '—'}
                              </span>
                              <span className="w-10 text-right">
                                {mergedWaits.otherYours >= 0.005
                                  ? formatPct(mergedWaits.otherYours)
                                  : '—'}
                              </span>
                            </div>
                          </li>
                        )}
                      </ul>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Combined Ukeire Tile Diff */}
        {ukeireDiff && ukeireDiff.tiles.length > 0 && (
          <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold">
                  {bothTenpai
                    ? t('mahjong:review_diff_combined_waits')
                    : t('mahjong:review_diff_combined_ukeire')}
                </span>
                {deltas.shantenMismatch &&
                  optimal.shantenAfter !== null &&
                  yours.shantenAfter !== null && (
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                        isLight
                          ? 'border-amber-600/40 bg-amber-50 text-amber-900'
                          : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                      }`}
                    >
                      {t('mahjong:review_diff_shanten_mismatch', {
                        optShanten: optimal.shantenAfter,
                        yourShanten: yours.shantenAfter,
                      })}
                    </span>
                  )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[10px] font-bold tabular-nums">
                <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                  {t('mahjong:review_diff_col_optimal')}: {optimal.ukeireCount ?? 0}
                </span>
                <span className="opacity-40">vs</span>
                <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                  {t('mahjong:review_diff_col_yours')}: {yours.ukeireCount ?? 0}
                </span>
                {deltas.ukeireDiff !== null && !deltas.shantenMismatch && (
                  <span className={deltaToneInPopover(deltas.ukeireDiff, 0.5)}>
                    ({formatSignedCount(deltas.ukeireDiff)})
                  </span>
                )}
              </div>
            </div>

            {/* Ownership Border Legend */}
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] opacity-85 tabular-nums">
              <span className="inline-flex items-center gap-1">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-xs border-2 ${
                    isLight ? 'border-sky-600 bg-sky-500/15' : 'border-sky-400 bg-sky-500/20'
                  }`}
                />
                <span>
                  {t('mahjong:review_diff_ukeire_opt_only', {
                    count: ukeireDiff.optimalOnlyCount,
                  })}
                </span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-xs border-2 ${
                    isLight ? 'border-rose-600 bg-rose-500/15' : 'border-rose-400 bg-rose-500/20'
                  }`}
                />
                <span>
                  {t('mahjong:review_diff_ukeire_your_only', {
                    count: ukeireDiff.yoursOnlyCount,
                  })}
                </span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-xs border ${
                    isLight ? 'border-slate-400 bg-slate-200/60' : 'border-white/30 bg-white/10'
                  }`}
                />
                <span>
                  {t('mahjong:review_diff_ukeire_shared', {
                    count: ukeireDiff.sharedCount,
                  })}
                </span>
              </span>
            </div>

            {/* Combined Ukeire Tile Strip */}
            <div className="mt-2 flex flex-wrap gap-1.5" dir="ltr">
              {ukeireDiff.tiles.map((item) => {
                const tileName = kindToMpsz(item.kind);
                const ownerLabel =
                  item.owner === 'optimal'
                    ? t('mahjong:review_diff_tile_opt_only', {
                        tile: tileName,
                        rem: item.remaining ?? 0,
                      })
                    : item.owner === 'yours'
                      ? t('mahjong:review_diff_tile_your_only', {
                          tile: tileName,
                          rem: item.remaining ?? 0,
                        })
                      : t('mahjong:review_diff_tile_shared', {
                          tile: tileName,
                          rem: item.remaining ?? 0,
                        });
                const frameClass =
                  item.owner === 'optimal'
                    ? isLight
                      ? 'ring-2 ring-sky-600 bg-sky-500/12'
                      : 'ring-2 ring-sky-400 bg-sky-500/15'
                    : item.owner === 'yours'
                      ? isLight
                        ? 'ring-2 ring-rose-600 bg-rose-500/12'
                        : 'ring-2 ring-rose-400 bg-rose-500/15'
                      : isLight
                        ? 'ring-1 ring-slate-300/90 bg-slate-100/70'
                        : 'ring-1 ring-white/15 bg-white/[0.04]';
                const countClass =
                  item.owner === 'optimal'
                    ? isLight
                      ? 'text-sky-700'
                      : 'text-sky-300'
                    : item.owner === 'yours'
                      ? isLight
                        ? 'text-rose-700'
                        : 'text-rose-300'
                      : 'opacity-70';
                return (
                  <div
                    key={item.kind}
                    title={ownerLabel}
                    className={`flex flex-col items-center gap-0.5 rounded-md p-0.5 ${frameClass}`}
                  >
                    <TileView
                      tile={{ kind: item.kind, is_red: false }}
                      size="sm"
                      theme={theme}
                      tileSet={tileSet}
                      indicesMode={indicesMode}
                      colorblindMarkers={colorblindMarkers}
                    />
                    {item.remaining !== undefined && (
                      <span
                        className={`text-[10px] font-bold leading-none tabular-nums ${countClass}`}
                      >
                        ×{item.remaining}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </FloatingPopoverSurface>
    </>
  );
};
