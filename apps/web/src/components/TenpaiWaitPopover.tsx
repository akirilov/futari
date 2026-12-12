import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
import { getCachedBreakdown, setCachedBreakdown } from './breakdownCache';
import {
  allocPopoverId,
  claimActivePopover,
  subscribeActivePopover,
  useDamaComparisonMode,
} from './popoverState';
import type { StanceComparisonConfig } from './AvgWinPopover';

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
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  const [data, setData] = useState<DiscardYakuBreakdown | null>(
    () => getCachedBreakdown(cacheKey) ?? null,
  );
  const [riichiData, setRiichiData] = useState<DiscardYakuBreakdown | null>(() =>
    stanceComparison ? (getCachedBreakdown(stanceComparison.riichiCacheKey) ?? null) : null,
  );
  const [damaData, setDamaData] = useState<DiscardYakuBreakdown | null>(() =>
    stanceComparison ? (getCachedBreakdown(stanceComparison.damaCacheKey) ?? null) : null,
  );
  const [pureDamaData, setPureDamaData] = useState<DiscardYakuBreakdown | null>(() =>
    stanceComparison?.pureDamaCacheKey
      ? (getCachedBreakdown(stanceComparison.pureDamaCacheKey) ?? null)
      : null,
  );
  const [damaMode, setDamaMode] = useDamaComparisonMode();
  const [loadingPure, setLoadingPure] = useState(false);
  const [popoverId] = useState(() => allocPopoverId());

  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const combinedKey = stanceComparison
    ? `${stanceComparison.riichiCacheKey}|${stanceComparison.damaCacheKey}`
    : cacheKey;
  const activeKeyRef = useRef<string>(combinedKey);
  const pinnedRef = useRef<boolean>(false);
  const pointerDownRef = useRef<boolean>(false);

  const isLight = theme === 'light';

  const hasPureDamaOption = Boolean(
    stanceComparison?.pureDamaCacheKey && stanceComparison?.loadPureDama,
  );

  useEffect(() => {
    activeKeyRef.current = combinedKey;
    setLoadingPure(false);
    if (stanceComparison) {
      setRiichiData(getCachedBreakdown(stanceComparison.riichiCacheKey) ?? null);
      setDamaData(getCachedBreakdown(stanceComparison.damaCacheKey) ?? null);
      setPureDamaData(
        stanceComparison.pureDamaCacheKey
          ? (getCachedBreakdown(stanceComparison.pureDamaCacheKey) ?? null)
          : null,
      );
    } else {
      setData(getCachedBreakdown(cacheKey) ?? null);
    }
    setLoading(false);
  }, [cacheKey, combinedKey, stanceComparison]);

  const cancelTimers = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const isAlreadyCached = useCallback((): boolean => {
    if (stanceComparison) {
      const baseCached = Boolean(
        getCachedBreakdown(stanceComparison.riichiCacheKey) &&
        getCachedBreakdown(stanceComparison.damaCacheKey),
      );
      if (damaMode === 'pure' && stanceComparison.pureDamaCacheKey) {
        return baseCached && Boolean(getCachedBreakdown(stanceComparison.pureDamaCacheKey));
      }
      return baseCached;
    }
    return Boolean(getCachedBreakdown(cacheKey));
  }, [cacheKey, damaMode, stanceComparison]);

  const ensureLoaded = useCallback(() => {
    const reqKey = combinedKey;
    if (stanceComparison) {
      const cR = getCachedBreakdown(stanceComparison.riichiCacheKey);
      const cD = getCachedBreakdown(stanceComparison.damaCacheKey);
      if (cR && cD) {
        setRiichiData(cR);
        setDamaData(cD);
        setLoading(false);
        return;
      }
      setLoading(true);
      const pR = cR
        ? Promise.resolve(cR)
        : stanceComparison.loadRiichi().then((res) => {
            setCachedBreakdown(stanceComparison.riichiCacheKey, res);
            return res;
          });
      const pD = cD
        ? Promise.resolve(cD)
        : stanceComparison.loadDama().then((res) => {
            setCachedBreakdown(stanceComparison.damaCacheKey, res);
            return res;
          });
      void Promise.all([pR, pD])
        .then(([rRes, dRes]) => {
          if (activeKeyRef.current === reqKey) {
            setRiichiData(rRes);
            setDamaData(dRes);
            setLoading(false);
          }
        })
        .catch(() => {
          if (activeKeyRef.current === reqKey) {
            setLoading(false);
          }
        });
      return;
    }

    const cached = getCachedBreakdown(cacheKey);
    if (cached) {
      setData(cached);
      setLoading(false);
      return;
    }
    setLoading(true);
    void loadBreakdown()
      .then((res) => {
        setCachedBreakdown(cacheKey, res);
        if (activeKeyRef.current === reqKey) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (activeKeyRef.current === reqKey) {
          setLoading(false);
        }
      });
  }, [cacheKey, combinedKey, loadBreakdown, stanceComparison]);

  const ensurePureDamaLoaded = useCallback(() => {
    if (!stanceComparison?.pureDamaCacheKey || !stanceComparison.loadPureDama) return;
    const reqKey = combinedKey;
    const pdKey = stanceComparison.pureDamaCacheKey;
    const cached = getCachedBreakdown(pdKey);
    if (cached) {
      setPureDamaData(cached);
      setLoadingPure(false);
      return;
    }
    setLoadingPure(true);
    void stanceComparison
      .loadPureDama()
      .then((res) => {
        setCachedBreakdown(pdKey, res);
        if (activeKeyRef.current === reqKey) {
          setPureDamaData(res);
          setLoadingPure(false);
        }
      })
      .catch(() => {
        if (activeKeyRef.current === reqKey) {
          setLoadingPure(false);
        }
      });
  }, [combinedKey, stanceComparison]);

  const openNow = useCallback(
    (delayMs = 0) => {
      cancelTimers();
      if (delayMs > 0 && !isAlreadyCached()) {
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null;
          claimActivePopover(popoverId);
          setOpen(true);
          ensureLoaded();
          if (damaMode === 'pure' && hasPureDamaOption) {
            ensurePureDamaLoaded();
          }
        }, delayMs);
      } else {
        claimActivePopover(popoverId);
        setOpen(true);
        ensureLoaded();
        if (damaMode === 'pure' && hasPureDamaOption) {
          ensurePureDamaLoaded();
        }
      }
    },
    [
      cancelTimers,
      damaMode,
      ensureLoaded,
      ensurePureDamaLoaded,
      hasPureDamaOption,
      isAlreadyCached,
      popoverId,
    ],
  );

  useEffect(
    () =>
      subscribeActivePopover((activeId) => {
        if (activeId !== popoverId) {
          cancelTimers();
          pinnedRef.current = false;
          setOpen(false);
        }
      }),
    [cancelTimers, popoverId],
  );

  const scheduleClose = useCallback(() => {
    cancelTimers();
    if (pinnedRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 120);
  }, [cancelTimers]);

  useEffect(() => cancelTimers, [cancelTimers]);

  const reposition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const popEl = popoverRef.current;
    if (!triggerEl || !popEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const popRect = popEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const gap = 8;

    let top = rect.top - popRect.height - gap;
    if (top < margin) {
      top = rect.bottom + gap;
    }
    if (top + popRect.height > vh - margin) {
      top = Math.max(margin, vh - popRect.height - margin);
    }

    let left = rect.right - popRect.width;
    if (left < margin) {
      left = rect.left;
    }
    if (left + popRect.width > vw - margin) {
      left = Math.max(margin, vw - popRect.width - margin);
    }

    setCoords({ top, left, ready: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    reposition();
  }, [open, reposition, data, riichiData, damaData, pureDamaData, damaMode, loading, loadingPure]);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => reposition();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      pinnedRef.current = false;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        pinnedRef.current = false;
        setOpen(false);
      }
    };
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, reposition]);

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
        furitenProb: number;
      }
    >();
    for (const item of riichiData.waits) {
      const k = item.waits.join('-');
      map.set(k, {
        waits: item.waits,
        rProb: item.prob,
        dProb: 0,
        avgRemaining: item.avg_remaining,
        furitenProb: item.furiten_prob,
      });
    }
    for (const item of activeDamaData.waits) {
      const k = item.waits.join('-');
      const existing = map.get(k);
      if (existing) {
        existing.dProb = item.prob;
        existing.furitenProb = Math.max(existing.furitenProb, item.furiten_prob);
      } else {
        map.set(k, {
          waits: item.waits,
          rProb: 0,
          dProb: item.prob,
          avgRemaining: item.avg_remaining,
          furitenProb: item.furiten_prob,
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
        onPointerDown={() => {
          pointerDownRef.current = true;
        }}
        onClick={(e) => {
          e.stopPropagation();
          pointerDownRef.current = false;
          if (open && pinnedRef.current) {
            pinnedRef.current = false;
            cancelTimers();
            setOpen(false);
          } else {
            pinnedRef.current = true;
            openNow(0);
          }
        }}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') openNow(80);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') scheduleClose();
        }}
        onFocus={() => {
          if (pointerDownRef.current) {
            pointerDownRef.current = false;
            return;
          }
          openNow(0);
        }}
        onBlur={scheduleClose}
        className={`inline-flex items-center justify-end rounded px-1 py-0.5 -mx-1 -my-0.5 tabular-nums underline decoration-dotted underline-offset-2 transition cursor-help ${
          isLight
            ? 'decoration-slate-500/60 hover:bg-sky-600/12 hover:text-sky-900'
            : 'decoration-white/40 hover:bg-white/10 hover:text-sky-200'
        }`}
        aria-label={t('mahjong:tenpai_wait_aria', { pct: tenpaiPctText })}
      >
        {tenpaiPctText}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="tooltip"
            onClick={(e) => e.stopPropagation()}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'touch') cancelTimers();
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'touch') scheduleClose();
            }}
            style={{
              position: 'fixed',
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              visibility: coords.ready ? 'visible' : 'hidden',
            }}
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
                      <span
                        className={`w-10 text-right ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
                      >
                        {activeDamaColLabel}
                      </span>
                    </div>
                  </div>

                  {/* Stacked Red (Riichi) + Blue (Dama) Bars per Wait Shape */}
                  <ul className="space-y-1.5">
                    {mergedWaits.map((row) => {
                      const rW =
                        row.rProb >= 0.005 ? Math.max(2, Math.min(100, row.rProb * 100)) : 0;
                      const dW =
                        row.dProb >= 0.005 ? Math.max(2, Math.min(100, row.dProb * 100)) : 0;
                      const isMostlyFuriten = row.furitenProb >= 0.5;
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
                                <span className="ms-0.5 rounded bg-white/10 px-1 py-0.5 text-[9px] font-bold opacity-80">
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
                                    isLight ? 'bg-rose-600' : 'bg-rose-400'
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
                                    isMostlyFuriten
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
                              <span className="ms-0.5 rounded bg-white/10 px-1 py-0.5 text-[9px] font-bold opacity-80">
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
          </div>,
          document.body,
        )}
    </>
  );
};
