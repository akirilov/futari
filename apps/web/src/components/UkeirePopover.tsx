/**
 * Hover/click popover listing all ukeire (improving draw) tiles and live unseen counts
 * after discarding a candidate tile.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  kindToMpsz,
  type ThemeId,
  type Tile,
  type TileIndicesMode,
  type TileSetId,
} from '../engine/types';
import { TileView } from './TileView';
import { FloatingPopoverSurface } from './FloatingPopover';
import { useFloatingPopover } from './useFloatingPopover';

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
  const isLight = theme === 'light';
  const hasPopoverContent = ukeireTiles.length > 0;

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
    enabled: hasPopoverContent,
    repositionDeps: [ukeireTiles.length],
  });

  const truncatedCount = Math.max(0, ukeireTiles.length - maxInline);

  if (!hasPopoverContent) {
    return (
      <span className="inline-flex items-center gap-0.5">
        <span
          className={`me-1 font-bold tabular-nums ${
            isLight ? 'text-emerald-700' : 'text-emerald-300'
          }`}
        >
          {ukeireCount}
        </span>
      </span>
    );
  }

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
          if (e.pointerType !== 'touch') openNow();
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') scheduleClose();
        }}
        onFocus={handleTriggerFocus}
        onBlur={handleBlur}
        aria-expanded={open}
        title={t('mahjong:ukeire_tiles_kinds', {
          count: ukeireCount,
          kinds: ukeireTiles.length,
        })}
        className={`inline-flex max-w-full cursor-pointer flex-wrap items-center gap-0.5 rounded-md px-1 py-0.5 -ms-1 -my-0.5 text-left transition ${
          isLight ? 'hover:bg-emerald-600/12' : 'hover:bg-white/10'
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
            indicesMode={indicesMode}
            colorblindMarkers={colorblindMarkers}
          />
        ))}
        {truncatedCount > 0 && (
          <span
            className={`ms-0.5 rounded px-1 py-0.5 text-[10px] font-bold leading-none ${
              isLight ? 'bg-emerald-600/15 text-emerald-900' : 'bg-white/12 text-emerald-200'
            }`}
          >
            +{truncatedCount}
          </span>
        )}
      </button>

      <FloatingPopoverSurface
        open={open}
        popoverRef={popoverRef}
        coords={coords}
        role="tooltip"
        dir="ltr"
        style={{ zIndex: 9999 }}
        onCancelClose={cancelTimers}
        onScheduleClose={scheduleClose}
        className={`w-max max-w-[min(24rem,calc(100vw-20px))] rounded-xl border p-3 text-xs shadow-2xl backdrop-blur ${
          isLight
            ? 'border-slate-300 bg-white/98 text-slate-900'
            : 'border-emerald-400/45 bg-slate-950/96 text-slate-100'
        }`}
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-current/10 pb-2">
          <div className="flex items-center gap-1.5 font-bold">
            <span>
              {shantenAfter === 0 ? t('mahjong:ukeire_after_wait') : t('mahjong:ukeire_after_draw')}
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
      </FloatingPopoverSurface>
    </>
  );
};
