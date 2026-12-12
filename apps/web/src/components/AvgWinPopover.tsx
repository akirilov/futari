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

export interface StanceComparisonConfig {
  riichiLabel: string;
  riichiValue: number;
  damaValue: number;
  riichiCacheKey: string;
  damaCacheKey: string;
  loadRiichi: () => Promise<DiscardYakuBreakdown>;
  loadDama: () => Promise<DiscardYakuBreakdown>;
  pureDamaValue?: number;
  pureDamaCacheKey?: string;
  loadPureDama?: () => Promise<DiscardYakuBreakdown>;
}

export interface AvgWinPopoverProps {
  avgWinScore: number;
  action: ExplainActionKind;
  tile: Tile;
  cacheKey: string;
  loadBreakdown: () => Promise<DiscardYakuBreakdown>;
  stanceComparison?: StanceComparisonConfig;
  triggerText?: string;
  triggerClassName?: string;
  theme: ThemeId;
  tileSet?: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
}

export const AvgWinPopover: React.FC<AvgWinPopoverProps> = ({
  avgWinScore,
  action,
  tile,
  cacheKey,
  loadBreakdown,
  stanceComparison,
  triggerText,
  triggerClassName,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
}) => {
  const { t } = useTranslation(['mahjong', 'yaku']);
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
  const activeKeyRef = useRef<string>(
    stanceComparison
      ? `${stanceComparison.riichiCacheKey}|${stanceComparison.damaCacheKey}`
      : cacheKey,
  );
  const pinnedRef = useRef<boolean>(false);
  const pointerDownRef = useRef<boolean>(false);

  const isLight = theme === 'light';
  const combinedKey = stanceComparison
    ? `${stanceComparison.riichiCacheKey}|${stanceComparison.damaCacheKey}`
    : cacheKey;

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

  const actionLabel =
    action === 'kita'
      ? t('mahjong:kita_short')
      : action === 'ankan'
        ? `${t('mahjong:ankan_badge')} ${kindToMpsz(tile.kind, false)}`
        : t('mahjong:avg_win_after_discard', { tile: kindToMpsz(tile.kind, tile.is_red) });

  const displayTrigger = triggerText ?? Math.round(avgWinScore).toLocaleString();

  const activeDamaData = damaMode === 'pure' && hasPureDamaOption ? pureDamaData : damaData;
  const activeDamaValue =
    damaMode === 'pure' && hasPureDamaOption && typeof stanceComparison?.pureDamaValue === 'number'
      ? stanceComparison.pureDamaValue
      : (stanceComparison?.damaValue ?? 0);
  const activeDamaLegendLabel =
    damaMode === 'pure' && hasPureDamaOption
      ? t('mahjong:pure_dama_label')
      : t('mahjong:ev_dama_badge');
  const activeDamaColLabel =
    damaMode === 'pure' && hasPureDamaOption
      ? t('mahjong:pure_dama_col_short')
      : t('mahjong:ev_dama_badge');

  // Merge Riichi + Dama yaku rows for stacked comparison mode
  const mergedYaku = React.useMemo(() => {
    if (!stanceComparison || !riichiData || !activeDamaData) return [];
    const map = new Map<string, { yaku: string; rProb: number; dProb: number }>();
    for (const item of riichiData.yaku) {
      map.set(item.yaku, { yaku: item.yaku, rProb: item.prob, dProb: 0 });
    }
    for (const item of activeDamaData.yaku) {
      const existing = map.get(item.yaku);
      if (existing) {
        existing.dProb = item.prob;
      } else {
        map.set(item.yaku, { yaku: item.yaku, rProb: 0, dProb: item.prob });
      }
    }
    return [...map.values()]
      .sort((a, b) => Math.max(b.rProb, b.dProb) - Math.max(a.rProb, a.dProb))
      .slice(0, 10);
  }, [activeDamaData, riichiData, stanceComparison]);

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
        className={
          triggerClassName ??
          `inline-flex items-center justify-end rounded px-1 py-0.5 -mx-1 -my-0.5 tabular-nums underline decoration-dotted underline-offset-2 transition cursor-help ${
            isLight
              ? 'decoration-slate-500/60 hover:bg-emerald-600/12 hover:text-emerald-900'
              : 'decoration-white/40 hover:bg-white/10 hover:text-emerald-200'
          }`
        }
        aria-label={t('mahjong:avg_win_yaku_aria', {
          score: Math.round(avgWinScore).toLocaleString(),
        })}
      >
        {displayTrigger}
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
              stanceComparison ? 'w-[292px]' : 'w-[264px]'
            } max-w-[calc(100vw-20px)] rounded-xl border p-3 text-xs shadow-2xl backdrop-blur-md ${
              isLight
                ? 'border-slate-300 bg-white/98 text-slate-900'
                : 'border-emerald-400/35 bg-slate-950/96 text-slate-100'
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
                    {t('mahjong:avg_win_yaku_title')}
                  </div>
                </div>
              </div>
              {stanceComparison ? (
                <div className="shrink-0 space-y-0.5 text-right text-[10px] tabular-nums">
                  <div className="flex items-center justify-end gap-1.5 font-bold">
                    <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                    <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                      {stanceComparison.riichiLabel}:{' '}
                      {Math.round(stanceComparison.riichiValue).toLocaleString()}
                    </span>
                  </div>
                  <div className="flex items-center justify-end gap-1.5 font-bold">
                    <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                    <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                      {activeDamaLegendLabel}:{' '}
                      {activeDamaValue > 0 ? Math.round(activeDamaValue).toLocaleString() : '—'}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="text-right shrink-0 tabular-nums">
                  <div
                    className={`font-extrabold leading-tight ${
                      isLight ? 'text-emerald-800' : 'text-emerald-300'
                    }`}
                  >
                    {Math.round(avgWinScore).toLocaleString()}
                  </div>
                  {data && data.avg_han > 0 && (
                    <div className="text-[10px] opacity-75">
                      {t('mahjong:avg_win_han_sub', { han: data.avg_han.toFixed(1) })}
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
                  <span>{t('mahjong:avg_win_yaku_loading')}</span>
                </div>
              ) : !riichiData || !activeDamaData || mergedYaku.length === 0 ? (
                <div className="py-3 text-center text-[11px] opacity-70">
                  {t('mahjong:avg_win_yaku_empty')}
                </div>
              ) : (
                <div className="mt-2 space-y-2">
                  {/* Compact Dora / Han summary strip */}
                  {(riichiData.avg_han > 0 || activeDamaData.avg_han > 0) && (
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] tabular-nums opacity-85">
                      <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                        {stanceComparison.riichiLabel}: {riichiData.avg_han.toFixed(1)} Han
                        {riichiData.avg_uradora >= 0.05 &&
                          ` · ${t('yaku:uradora')} ${riichiData.avg_uradora.toFixed(1)}`}
                      </span>
                      <span className={isLight ? 'text-sky-700' : 'text-sky-300'}>
                        {activeDamaLegendLabel}:{' '}
                        {activeDamaData.avg_han > 0
                          ? `${activeDamaData.avg_han.toFixed(1)} Han`
                          : '—'}
                        {activeDamaData.avg_uradora >= 0.05 &&
                          ` · ${t('yaku:uradora')} ${activeDamaData.avg_uradora.toFixed(1)}`}
                      </span>
                    </div>
                  )}

                  {/* Column Header Legend */}
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1 text-[9px] font-bold uppercase tracking-wider opacity-75">
                    <span>{t('mahjong:review_result_yaku_heading')}</span>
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

                  {/* Stacked Red (Riichi) + Blue (Dama) Bars per Yaku */}
                  <ul className="space-y-1.5">
                    {mergedYaku.map((row) => {
                      const rW =
                        row.rProb >= 0.005 ? Math.max(2, Math.min(100, row.rProb * 100)) : 0;
                      const dW =
                        row.dProb >= 0.005 ? Math.max(2, Math.min(100, row.dProb * 100)) : 0;
                      return (
                        <li key={row.yaku} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] leading-tight">
                            <span className="truncate font-medium">
                              {t(`yaku:${row.yaku}`, { defaultValue: row.yaku })}
                            </span>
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
                                    isLight ? 'bg-sky-600' : 'bg-sky-400'
                                  }`}
                                />
                              )}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )
            ) : loading && !data ? (
              <div className="flex items-center justify-center gap-1.5 py-4 text-[11px] opacity-75">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{t('mahjong:avg_win_yaku_loading')}</span>
              </div>
            ) : !data || data.yaku.length === 0 ? (
              <div className="py-3 text-center text-[11px] opacity-70">
                {t('mahjong:avg_win_yaku_empty')}
              </div>
            ) : (
              <div className="mt-2 space-y-2">
                {/* Average Dora / Akadora / Uradora / Kita strip */}
                {(data.avg_dora >= 0.05 ||
                  data.avg_akadora >= 0.05 ||
                  data.avg_uradora >= 0.05 ||
                  data.avg_kita_dora >= 0.05) && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px] tabular-nums">
                    {data.avg_dora >= 0.05 && (
                      <span
                        className={`rounded-md border px-1.5 py-0.5 font-semibold ${
                          isLight
                            ? 'border-amber-600/30 bg-amber-50 text-amber-900'
                            : 'border-amber-400/30 bg-amber-500/15 text-amber-200'
                        }`}
                      >
                        {t('yaku:dora')} {data.avg_dora.toFixed(1)}
                      </span>
                    )}
                    {data.avg_akadora >= 0.05 && (
                      <span
                        className={`rounded-md border px-1.5 py-0.5 font-semibold ${
                          isLight
                            ? 'border-rose-600/30 bg-rose-50 text-rose-900'
                            : 'border-rose-400/30 bg-rose-500/15 text-rose-200'
                        }`}
                      >
                        {t('yaku:akadora')} {data.avg_akadora.toFixed(1)}
                      </span>
                    )}
                    {data.avg_uradora >= 0.05 && (
                      <span
                        className={`rounded-md border px-1.5 py-0.5 font-semibold ${
                          isLight
                            ? 'border-violet-600/30 bg-violet-50 text-violet-900'
                            : 'border-violet-400/30 bg-violet-500/15 text-violet-200'
                        }`}
                      >
                        {t('yaku:uradora')} {data.avg_uradora.toFixed(1)}
                      </span>
                    )}
                    {data.avg_kita_dora >= 0.05 && (
                      <span
                        className={`rounded-md border px-1.5 py-0.5 font-semibold ${
                          isLight
                            ? 'border-sky-600/30 bg-sky-50 text-sky-900'
                            : 'border-sky-400/30 bg-sky-500/15 text-sky-200'
                        }`}
                      >
                        {t('mahjong:kita_short')} {data.avg_kita_dora.toFixed(1)}
                      </span>
                    )}
                  </div>
                )}

                {/* Top Winning Yaku ordered by conditional P(yaku | win) */}
                <ul className="space-y-1">
                  {data.yaku.slice(0, 10).map((item) => {
                    const pctWidth = Math.max(2, Math.min(100, item.prob * 100));
                    return (
                      <li key={item.yaku} className="space-y-0.5">
                        <div className="flex items-center justify-between gap-2 text-[11px] leading-tight">
                          <span className="truncate font-medium">
                            {t(`yaku:${item.yaku}`, { defaultValue: item.yaku })}
                          </span>
                          <span className="shrink-0 font-mono font-bold tabular-nums opacity-90">
                            {formatPct(item.prob)}
                          </span>
                        </div>
                        <div
                          className={`h-1 w-full overflow-hidden rounded-full ${
                            isLight ? 'bg-slate-200' : 'bg-white/10'
                          }`}
                        >
                          <div
                            style={{ width: `${pctWidth}%` }}
                            className={`h-full rounded-full ${
                              isLight ? 'bg-emerald-600' : 'bg-emerald-400'
                            }`}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
};
