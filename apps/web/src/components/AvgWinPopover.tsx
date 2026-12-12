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

const MAX_CACHE_ENTRIES = 128;
const breakdownCache = new Map<string, DiscardYakuBreakdown>();

function getCachedBreakdown(key: string): DiscardYakuBreakdown | undefined {
  return breakdownCache.get(key);
}

function setCachedBreakdown(key: string, val: DiscardYakuBreakdown): void {
  if (breakdownCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = breakdownCache.keys().next().value;
    if (oldest !== undefined) breakdownCache.delete(oldest);
  }
  breakdownCache.set(key, val);
}

export interface AvgWinPopoverProps {
  avgWinScore: number;
  action: ExplainActionKind;
  tile: Tile;
  cacheKey: string;
  loadBreakdown: () => Promise<DiscardYakuBreakdown>;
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
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const activeKeyRef = useRef<string>(cacheKey);
  const pinnedRef = useRef<boolean>(false);
  const pointerDownRef = useRef<boolean>(false);

  const isLight = theme === 'light';

  useEffect(() => {
    activeKeyRef.current = cacheKey;
    setData(getCachedBreakdown(cacheKey) ?? null);
    setLoading(false);
  }, [cacheKey]);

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

  const ensureLoaded = useCallback(() => {
    const cached = getCachedBreakdown(cacheKey);
    if (cached) {
      setData(cached);
      setLoading(false);
      return;
    }
    setLoading(true);
    const reqKey = cacheKey;
    void loadBreakdown()
      .then((res) => {
        setCachedBreakdown(reqKey, res);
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
  }, [cacheKey, loadBreakdown]);

  const openNow = useCallback(
    (delayMs = 0) => {
      cancelTimers();
      if (delayMs > 0 && !getCachedBreakdown(cacheKey)) {
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null;
          setOpen(true);
          ensureLoaded();
        }, delayMs);
      } else {
        setOpen(true);
        ensureLoaded();
      }
    },
    [cacheKey, cancelTimers, ensureLoaded],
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
  }, [open, reposition, data, loading]);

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
            ? 'decoration-slate-500/60 hover:bg-emerald-600/12 hover:text-emerald-900'
            : 'decoration-white/40 hover:bg-white/10 hover:text-emerald-200'
        }`}
        aria-label={t('mahjong:avg_win_yaku_aria', {
          score: Math.round(avgWinScore).toLocaleString(),
        })}
      >
        {Math.round(avgWinScore).toLocaleString()}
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
            className={`z-[90] w-[264px] max-w-[calc(100vw-20px)] rounded-xl border p-3 text-xs shadow-2xl backdrop-blur-md ${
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
            </div>

            {/* Body */}
            {loading && !data ? (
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
