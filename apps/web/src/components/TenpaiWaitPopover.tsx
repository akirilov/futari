/**
 * Hover/click popover displaying the expected tenpai wait shapes and winning-tile distributions.
 * Supports single-stance breakdown or stacked Riichi vs. Dama / Pure Dama comparison.
 */

import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import {
  kindToMpsz,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type ThemeId,
  type Tile,
  type TileIndicesMode,
  type TileSetId,
} from '../engine/types';
import { TileView } from './TileView';
import { FloatingPopoverSurface } from './FloatingPopover';
import {
  useBreakdownLoader,
  useFloatingPopover,
  type StanceComparisonConfig,
} from './useFloatingPopover';

export interface TenpaiWaitPopoverProps {
  tenpaiProb: number;
  action: ExplainActionKind;
  tile: Tile;
  cacheKey: string;
  loadBreakdown: () => Promise<DiscardYakuBreakdown>;
  stanceComparison?: StanceComparisonConfig;
  theme: ThemeId;
  tileSet?: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
}

export const TenpaiWaitPopover: React.FC<TenpaiWaitPopoverProps> = ({
  tenpaiProb,
  action,
  tile,
  cacheKey,
  loadBreakdown,
  stanceComparison,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
}) => {
  const { t } = useTranslation(['mahjong']);
  const isLight = theme === 'light';

  const {
    data,
    riichiData,
    damaData,
    pureDamaData,
    loading,
    loadingPure,
    damaMode,
    setDamaMode,
    hasPureDamaOption,
    isAlreadyCached,
    ensureLoaded,
    ensurePureDamaLoaded,
  } = useBreakdownLoader(cacheKey, loadBreakdown, stanceComparison);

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
    onOpen: () => {
      ensureLoaded();
      if (damaMode === 'pure' && hasPureDamaOption) {
        ensurePureDamaLoaded();
      }
    },
    repositionDeps: [data, riichiData, damaData, pureDamaData, damaMode, loading, loadingPure],
  });

  // Reload automatically if cache keys or dama mode change while already open/pinned
  useEffect(() => {
    if (!open) return;
    ensureLoaded();
    if (damaMode === 'pure' && hasPureDamaOption) {
      ensurePureDamaLoaded();
    }
  }, [open, damaMode, hasPureDamaOption, ensureLoaded, ensurePureDamaLoaded]);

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

  const tenpaiPctText = `${(tenpaiProb * 100).toFixed(1)}%`;

  const actionLabel =
    action === 'kita'
      ? t('mahjong:kita_short')
      : action === 'ankan'
        ? `${t('mahjong:ankan_badge')} ${kindToMpsz(tile.kind, false)}`
        : t('mahjong:avg_win_after_discard', { tile: kindToMpsz(tile.kind, tile.is_red) });

  const topWaits = data?.waits.slice(0, 8) ?? [];
  const coveredProb = topWaits.reduce((sum, w) => sum + w.prob, 0);
  const otherProb = Math.max(0, 1 - coveredProb);

  const activeDamaData = damaMode === 'pure' && hasPureDamaOption ? pureDamaData : damaData;
  const activeDamaLegendLabel =
    damaMode === 'pure' && hasPureDamaOption
      ? t('mahjong:pure_dama_label')
      : t('mahjong:ev_dama_badge');
  const activeDamaColLabel =
    damaMode === 'pure' && hasPureDamaOption
      ? t('mahjong:pure_dama_col_short')
      : t('mahjong:ev_dama_badge');

  // Merge Riichi + Dama wait rows for stacked comparison mode
  const mergedWaits = React.useMemo(() => {
    if (!stanceComparison || !riichiData || !activeDamaData) return [];
    const map = new Map<
      string,
      {
        waits: number[];
        rProb: number;
        dProb: number;
        avgRemaining: number;
        rFuritenProb: number;
        dFuritenProb: number;
      }
    >();
    for (const item of riichiData.waits) {
      const k = item.waits.join('-');
      map.set(k, {
        waits: item.waits,
        rProb: item.prob,
        dProb: 0,
        avgRemaining: item.avg_remaining,
        rFuritenProb: item.furiten_prob,
        dFuritenProb: 0,
      });
    }
    for (const item of activeDamaData.waits) {
      const k = item.waits.join('-');
      const existing = map.get(k);
      if (existing) {
        existing.dProb = item.prob;
        existing.dFuritenProb = item.furiten_prob;
        if (item.prob > existing.rProb) {
          existing.avgRemaining = item.avg_remaining;
        }
      } else {
        map.set(k, {
          waits: item.waits,
          rProb: 0,
          dProb: item.prob,
          avgRemaining: item.avg_remaining,
          rFuritenProb: 0,
          dFuritenProb: item.furiten_prob,
        });
      }
    }
    return [...map.values()]
      .sort((a, b) => Math.max(b.rProb, b.dProb) - Math.max(a.rProb, a.dProb))
      .slice(0, 8);
  }, [activeDamaData, riichiData, stanceComparison]);

  const mergedOtherR = Math.max(0, 1 - mergedWaits.reduce((sum, w) => sum + w.rProb, 0));
  const mergedOtherD = Math.max(0, 1 - mergedWaits.reduce((sum, w) => sum + w.dProb, 0));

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
        className={`inline-flex items-center justify-end rounded px-1 py-0.5 -mx-1 -my-0.5 tabular-nums underline decoration-dotted underline-offset-2 transition cursor-help ${
          isLight
            ? 'decoration-slate-500/60 hover:bg-sky-600/12 hover:text-sky-900'
            : 'decoration-white/40 hover:bg-white/10 hover:text-sky-200'
        }`}
        aria-label={t('mahjong:tenpai_wait_aria', { pct: tenpaiPctText })}
      >
        {tenpaiPctText}
      </button>

      <FloatingPopoverSurface
        open={open}
        popoverRef={popoverRef}
        coords={coords}
        role={hasPureDamaOption ? 'dialog' : 'tooltip'}
        onCancelClose={cancelTimers}
        onScheduleClose={scheduleClose}
        onBlur={handleBlur}
        className={`z-[90] ${
          stanceComparison ? 'w-[312px]' : 'w-[288px]'
        } max-w-[calc(100vw-20px)] rounded-xl border p-3 text-xs shadow-2xl backdrop-blur-md ${
          isLight
            ? 'border-slate-300 bg-white/98 text-slate-900'
            : 'border-sky-400/35 bg-slate-950/96 text-slate-100'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <TileView
              tile={tile}
              size="xs"
              theme={theme}
              tileSet={tileSet}
              indicesMode={indicesMode}
              colorblindMarkers={colorblindMarkers}
            />
            <div className="min-w-0">
              <div className="truncate font-bold leading-tight">{actionLabel}</div>
              <div className="text-[10px] opacity-70 tabular-nums">
                {stanceComparison
                  ? t('mahjong:tenpai_wait_dama_title')
                  : t('mahjong:tenpai_wait_title')}
              </div>
            </div>
          </div>
          {stanceComparison ? (
            <div className="shrink-0 space-y-0.5 text-right text-[10px] tabular-nums">
              <div className="flex items-center justify-end gap-1.5 font-bold">
                <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                  {stanceComparison.riichiLabel}:{' '}
                  {riichiData
                    ? t('mahjong:tenpai_wait_avg_outs', {
                        outs: riichiData.avg_wait_outs.toFixed(1),
                      })
                    : '…'}
                </span>
              </div>
              <div className="flex items-center justify-end gap-1.5 font-bold">
                <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                  {activeDamaLegendLabel}:{' '}
                  {activeDamaData
                    ? t('mahjong:tenpai_wait_avg_outs', {
                        outs: activeDamaData.avg_wait_outs.toFixed(1),
                      })
                    : '…'}
                </span>
              </div>
            </div>
          ) : (
            <div className="text-right shrink-0 tabular-nums">
              <div
                className={`font-extrabold leading-tight ${
                  isLight ? 'text-sky-800' : 'text-sky-300'
                }`}
              >
                {tenpaiPctText}
              </div>
              {data && data.avg_wait_outs > 0 && (
                <div className="text-[10px] opacity-75">
                  {t('mahjong:tenpai_wait_avg_outs', { outs: data.avg_wait_outs.toFixed(1) })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Optional Optimal Dama vs Pure Dama toggle pill */}
        {stanceComparison && hasPureDamaOption && (
          <div className="mt-2 flex items-center justify-between gap-2 text-[10px]">
            <span className="flex items-center gap-1 opacity-70">
              <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
              <span>{t('mahjong:ev_dama_badge')}</span>
            </span>
            <div
              className={`inline-flex rounded-md border p-0.5 ${
                isLight ? 'border-slate-300 bg-slate-100' : 'border-white/15 bg-white/5'
              }`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  cancelTimers();
                  setDamaMode('optimal');
                }}
                className={`rounded px-1.5 py-0.5 text-[10px] font-bold transition ${
                  damaMode === 'optimal'
                    ? isLight
                      ? 'bg-sky-600 text-white'
                      : 'bg-sky-500/35 text-sky-100'
                    : 'opacity-70 hover:opacity-100'
                }`}
              >
                {t('mahjong:dama_mode_optimal')}
              </button>
              <button
                type="button"
                title={t('mahjong:pure_dama_tooltip')}
                onClick={(e) => {
                  e.stopPropagation();
                  cancelTimers();
                  setDamaMode('pure');
                  ensurePureDamaLoaded();
                }}
                className={`rounded px-1.5 py-0.5 text-[10px] font-bold transition ${
                  damaMode === 'pure'
                    ? isLight
                      ? 'bg-sky-600 text-white'
                      : 'bg-sky-500/35 text-sky-100'
                    : 'opacity-70 hover:opacity-100'
                }`}
              >
                {t('mahjong:dama_mode_pure')}
              </button>
            </div>
          </div>
        )}

        {/* Body */}
        {stanceComparison ? (
          (loading && (!riichiData || !damaData)) ||
          (damaMode === 'pure' && loadingPure && !pureDamaData) ? (
            <div className="flex items-center justify-center gap-1.5 py-4 text-[11px] opacity-75">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t('mahjong:tenpai_wait_loading')}</span>
            </div>
          ) : !riichiData || !activeDamaData || mergedWaits.length === 0 ? (
            <div className="py-3 text-center text-[11px] opacity-70">
              {t('mahjong:tenpai_wait_empty')}
            </div>
          ) : (
            <div className="mt-2 space-y-1.5">
              {/* Column Header Legend */}
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1 text-[9px] font-bold uppercase tracking-wider opacity-75">
                <span>{t('mahjong:col_ukeire')}</span>
                <div className="flex items-center gap-1.5 tabular-nums">
                  <span
                    className={`w-10 text-right ${isLight ? 'text-rose-700' : 'text-rose-300'}`}
                  >
                    {stanceComparison.riichiLabel}
                  </span>
                  <span className={`w-10 text-right ${isLight ? 'text-sky-700' : 'text-sky-300'}`}>
                    {activeDamaColLabel}
                  </span>
                </div>
              </div>

              {/* Stacked Red (Riichi) + Blue (Dama) Bars per Wait Shape */}
              <ul className="space-y-1.5">
                {mergedWaits.map((row) => {
                  const rW = row.rProb >= 0.005 ? Math.max(2, Math.min(100, row.rProb * 100)) : 0;
                  const dW = row.dProb >= 0.005 ? Math.max(2, Math.min(100, row.dProb * 100)) : 0;
                  const isRiichiFuriten = row.rProb >= 0.005 && row.rFuritenProb >= 0.5;
                  const isDamaFuriten = row.dProb >= 0.005 && row.dFuritenProb >= 0.5;
                  const isMostlyFuriten = isRiichiFuriten || isDamaFuriten;
                  const visibleKinds = row.waits.slice(0, 4);
                  const overflowKinds = row.waits.length - visibleKinds.length;
                  return (
                    <li key={row.waits.join('-')} className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-0.5 min-w-0 flex-wrap">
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
                          {isMostlyFuriten && (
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
                              row.rProb >= 0.005
                                ? isLight
                                  ? 'text-rose-700'
                                  : 'text-rose-300'
                                : 'opacity-30'
                            }`}
                          >
                            {row.rProb >= 0.005 ? formatPct(row.rProb) : '—'}
                          </span>
                          <span
                            className={`w-10 text-right ${
                              row.dProb >= 0.005
                                ? isLight
                                  ? 'text-sky-700'
                                  : 'text-sky-300'
                                : 'opacity-30'
                            }`}
                          >
                            {row.dProb >= 0.005 ? formatPct(row.dProb) : '—'}
                          </span>
                        </div>
                      </div>
                      <div className="space-y-[2px]">
                        <div
                          className={`h-1 w-full overflow-hidden rounded-full ${
                            isLight ? 'bg-slate-200/80' : 'bg-white/8'
                          }`}
                        >
                          {rW > 0 && (
                            <div
                              style={{ width: `${rW}%` }}
                              className={`h-full rounded-full ${
                                isRiichiFuriten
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
                        <div
                          className={`h-1 w-full overflow-hidden rounded-full ${
                            isLight ? 'bg-slate-200/80' : 'bg-white/8'
                          }`}
                        >
                          {dW > 0 && (
                            <div
                              style={{ width: `${dW}%` }}
                              className={`h-full rounded-full ${
                                isDamaFuriten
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
                      </div>
                    </li>
                  );
                })}
              </ul>
              {(mergedOtherR >= 0.01 || mergedOtherD >= 0.01) && (
                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5 text-[10px] opacity-75 tabular-nums">
                  <span>{t('mahjong:tenpai_wait_other')}</span>
                  <div className="flex items-center gap-1.5 font-mono font-semibold">
                    <span
                      className={`w-10 text-right ${
                        mergedOtherR >= 0.01
                          ? isLight
                            ? 'text-rose-700'
                            : 'text-rose-300'
                          : 'opacity-30'
                      }`}
                    >
                      {mergedOtherR >= 0.01 ? formatPct(mergedOtherR) : '—'}
                    </span>
                    <span
                      className={`w-10 text-right ${
                        mergedOtherD >= 0.01
                          ? isLight
                            ? 'text-sky-700'
                            : 'text-sky-300'
                          : 'opacity-30'
                      }`}
                    >
                      {mergedOtherD >= 0.01 ? formatPct(mergedOtherD) : '—'}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )
        ) : loading && !data ? (
          <div className="flex items-center justify-center gap-1.5 py-4 text-[11px] opacity-75">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t('mahjong:tenpai_wait_loading')}</span>
          </div>
        ) : !data || topWaits.length === 0 ? (
          <div className="py-3 text-center text-[11px] opacity-70">
            {t('mahjong:tenpai_wait_empty')}
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            <ul className="space-y-1.5">
              {topWaits.map((item) => {
                const pctWidth = Math.max(2, Math.min(100, item.prob * 100));
                const isMostlyFuriten = item.furiten_prob >= 0.5;
                const visibleKinds = item.waits.slice(0, 5);
                const overflowKinds = item.waits.length - visibleKinds.length;
                return (
                  <li key={item.waits.join('-')} className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-0.5 min-w-0 flex-wrap">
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
                        {isMostlyFuriten && (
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
                      <div className="flex items-baseline gap-1.5 shrink-0 tabular-nums">
                        <span className="text-[10px] opacity-70">
                          {t('mahjong:tenpai_wait_outs_short', {
                            outs: formatOuts(item.avg_remaining),
                          })}
                        </span>
                        <span className="font-mono text-[11px] font-bold opacity-95">
                          {formatPct(item.prob)}
                        </span>
                      </div>
                    </div>
                    <div
                      className={`h-1 w-full overflow-hidden rounded-full ${
                        isLight ? 'bg-slate-200' : 'bg-white/10'
                      }`}
                    >
                      <div
                        style={{ width: `${pctWidth}%` }}
                        className={`h-full rounded-full ${
                          isMostlyFuriten
                            ? isLight
                              ? 'bg-amber-600'
                              : 'bg-amber-400'
                            : isLight
                              ? 'bg-sky-600'
                              : 'bg-sky-400'
                        }`}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
            {otherProb >= 0.01 && (
              <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5 text-[10px] opacity-70 tabular-nums">
                <span>{t('mahjong:tenpai_wait_other')}</span>
                <span className="font-mono font-semibold">{formatPct(otherProb)}</span>
              </div>
            )}
          </div>
        )}
      </FloatingPopoverSurface>
    </>
  );
};
