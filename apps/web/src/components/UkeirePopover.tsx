import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  kindToMpsz,
  type ThemeId,
  type Tile,
  type TileIndicesMode,
  type TileSetId,
} from '../engine/types';
import { TileView } from './TileView';
import { allocPopoverId, claimActivePopover, subscribeActivePopover } from './popoverState';

export interface UkeirePopoverProps {
  discard: Tile;
  shantenAfter: number;
  ukeireCount: number;
  ukeireTiles: number[];
  isFuriten?: boolean;
  /** Optional 34-length array of remaining unseen counts per tile kind. */
  remainingByKind?: number[];
  maxInline?: number;
  theme: ThemeId;
  tileSet?: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
}

export const UkeirePopover: React.FC<UkeirePopoverProps> = ({
  discard,
  shantenAfter,
  ukeireCount,
  ukeireTiles,
  isFuriten = false,
  remainingByKind,
  maxInline = 6,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
}) => {
  const { t } = useTranslation(['mahjong']);
  const [open, setOpen] = useState(false);
  const [popoverId] = useState(() => allocPopoverId());
  const [coords, setCoords] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const triggerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pinnedRef = useRef<boolean>(false);

  const isLight = theme === 'light';
  const hasPopoverContent = ukeireTiles.length > 0;

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openNow = useCallback(() => {
    if (!hasPopoverContent) return;
    cancelClose();
    claimActivePopover(popoverId);
    setOpen(true);
  }, [cancelClose, hasPopoverContent, popoverId]);

  useEffect(
    () =>
      subscribeActivePopover((activeId) => {
        if (activeId !== popoverId) {
          cancelClose();
          pinnedRef.current = false;
          setOpen(false);
        }
      }),
    [cancelClose, popoverId],
  );

  const scheduleClose = useCallback(() => {
    cancelClose();
    if (pinnedRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 120);
  }, [cancelClose]);

  useEffect(() => cancelClose, [cancelClose]);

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

    // Prefer opening above; fall back below if insufficient room
    let top = rect.top - popRect.height - gap;
    if (top < margin) {
      top = rect.bottom + gap;
    }
    if (top + popRect.height > vh - margin) {
      top = Math.max(margin, vh - popRect.height - margin);
    }

    // Prefer right-aligned to the Ukeire column (since EV table is on the right side), clamped inside viewport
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
  }, [open, reposition, ukeireTiles.length]);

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

  const truncatedCount = Math.max(0, ukeireTiles.length - maxInline);

  return (
    <div
      ref={triggerRef}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') openNow();
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'touch') scheduleClose();
      }}
      className={`inline-flex flex-wrap items-center gap-0.5 rounded-md px-1 py-0.5 -mx-1 -my-0.5 transition ${
        hasPopoverContent ? (isLight ? 'hover:bg-emerald-600/12' : 'hover:bg-white/10') : ''
      }`}
    >
      <span
        className={`me-1 font-bold tabular-nums ${
          isLight ? 'text-emerald-700' : 'text-emerald-300'
        }`}
      >
        {ukeireCount}
      </span>
      {ukeireTiles.slice(0, maxInline).map((ukKind) => (
        <TileView
          key={ukKind}
          tile={{ kind: ukKind, is_red: false }}
          size="xs"
          theme={theme}
          tileSet={tileSet}
        />
      ))}
      {truncatedCount > 0 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (open && pinnedRef.current) {
              pinnedRef.current = false;
              cancelClose();
              setOpen(false);
            } else {
              pinnedRef.current = true;
              openNow();
            }
          }}
          aria-expanded={open}
          title={`Show all ${ukeireTiles.length} tile kinds (${ukeireCount} tiles)`}
          className={`ms-0.5 rounded px-1 py-0.5 text-[10px] font-bold leading-none transition cursor-pointer ${
            isLight
              ? 'bg-emerald-600/15 text-emerald-900 hover:bg-emerald-600/25'
              : 'bg-white/12 text-emerald-200 hover:bg-white/20'
          }`}
        >
          +{truncatedCount}
        </button>
      )}

      {open &&
        hasPopoverContent &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="tooltip"
            dir="ltr"
            onClick={(e) => e.stopPropagation()}
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
            style={{
              position: 'fixed',
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              zIndex: 9999,
              visibility: coords.ready ? 'visible' : 'hidden',
            }}
            className={`w-max max-w-[min(24rem,calc(100vw-20px))] rounded-xl border p-3 text-xs shadow-2xl backdrop-blur ${
              isLight
                ? 'border-slate-300 bg-white/98 text-slate-900'
                : 'border-emerald-400/45 bg-slate-950/96 text-slate-100'
            }`}
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-current/10 pb-2">
              <div className="flex items-center gap-1.5 font-bold">
                <span>
                  {shantenAfter === 0
                    ? t('mahjong:ukeire_after_wait')
                    : t('mahjong:ukeire_after_draw')}
                </span>
                <TileView
                  tile={discard}
                  size="xs"
                  theme={theme}
                  tileSet={tileSet}
                  indicesMode={indicesMode}
                  colorblindMarkers={colorblindMarkers}
                />
                <span className="font-mono">{kindToMpsz(discard.kind, discard.is_red)}</span>
                {isFuriten && (
                  <span className="rounded bg-amber-400 px-1 py-0.5 text-[9px] font-black leading-none text-slate-950">
                    {t('mahjong:furiten_badge')}
                  </span>
                )}
              </div>
              <span
                className={`font-bold tabular-nums ${
                  isLight ? 'text-emerald-700' : 'text-emerald-300'
                }`}
              >
                {t('mahjong:ukeire_tiles_kinds', {
                  count: ukeireCount,
                  kinds: ukeireTiles.length,
                })}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {ukeireTiles.map((ukKind) => {
                const rem = remainingByKind ? remainingByKind[ukKind] : undefined;
                return (
                  <div
                    key={ukKind}
                    className="flex flex-col items-center gap-0.5"
                    title={
                      rem !== undefined
                        ? t('mahjong:ukeire_left_hint', { tile: kindToMpsz(ukKind), rem })
                        : kindToMpsz(ukKind)
                    }
                  >
                    <TileView
                      tile={{ kind: ukKind, is_red: false }}
                      size="sm"
                      theme={theme}
                      tileSet={tileSet}
                      indicesMode={indicesMode}
                      colorblindMarkers={colorblindMarkers}
                    />
                    {rem !== undefined && (
                      <span
                        className={`text-[10px] font-bold leading-none tabular-nums ${
                          rem >= 3
                            ? isLight
                              ? 'text-emerald-700'
                              : 'text-emerald-300'
                            : rem === 2
                              ? isLight
                                ? 'text-sky-700'
                                : 'text-sky-300'
                              : isLight
                                ? 'text-amber-700'
                                : 'text-amber-300'
                        }`}
                      >
                        ×{rem}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
};
