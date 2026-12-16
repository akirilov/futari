/**
 * Reusable Mahjong tile renderer supporting 6 CC0 SVG tile sets, 6 independent tile backs,
 * corner index overlays, colorblind red-5 markers, EV grade badges, furiten markers,
 * Riichi rotation, and long-press mobile Riichi gestures.
 */

import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GRADE_SYMBOLS,
  tileAccessibleName,
  tileShortIndex,
  tileSvgFilename,
  type AssistBadgeStyle,
  type AssistGrade,
  type FuritenRisk,
  type ThemeId,
  type Tile,
  type TileBackId,
  type TileIndicesMode,
  type TileSetId,
} from '../engine/types';

export interface TileViewProps {
  tile?: Tile;
  faceDown?: boolean;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'hand' | 'fill';
  theme?: ThemeId;
  tileSet?: TileSetId;
  tileBack?: TileBackId;
  indicesMode?: TileIndicesMode;
  colorblindMarkers?: boolean;
  selected?: boolean;
  isDrawnGap?: boolean;
  rotated?: boolean;
  interactive?: boolean;
  assistGrade?: AssistGrade;
  assistEvLoss?: number;
  assistBadgeStyle?: AssistBadgeStyle;
  furitenRisk?: FuritenRisk;
  furitenProb?: number;
  riichiHighlight?: 'valid' | 'dimmed';
  onClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onLongPress?: () => void;
  shortcutLabel?: string;
  /** Image fetch/decode priority override (defaults to `'high'` for hand/drawn tiles, `'low'` for `xs` icons). */
  priority?: 'high' | 'low' | 'auto';
}

const SIZE_CLASSES: Record<NonNullable<TileViewProps['size']>, string> = {
  xs: 'w-7 h-9',
  sm: 'w-9 h-12',
  md: 'w-11 h-15 sm:w-12 sm:h-16',
  lg: 'w-12 h-16 sm:w-14 sm:h-20',
  hand: 'w-full aspect-[3/4]',
  fill: 'w-full aspect-[3/4]',
};

const GRADE_COLORS: Record<AssistGrade, string> = {
  optimal: 'bg-emerald-500 text-slate-950 border-emerald-300',
  excellent: 'bg-teal-500 text-slate-950 border-teal-300',
  good: 'bg-sky-500 text-slate-950 border-sky-300',
  fair: 'bg-amber-400 text-slate-950 border-amber-200',
  poor: 'bg-orange-500 text-white border-orange-300',
  blunder: 'bg-rose-600 text-white border-rose-300',
};

export const TileView: React.FC<TileViewProps> = ({
  tile,
  faceDown = false,
  size = 'md',
  theme = 'felt',
  tileSet,
  tileBack = 'auto',
  indicesMode = 'off',
  colorblindMarkers = false,
  selected = false,
  isDrawnGap = false,
  rotated = false,
  interactive = false,
  assistGrade,
  assistEvLoss,
  assistBadgeStyle = 'classic',
  furitenRisk,
  furitenProb,
  riichiHighlight,
  onClick,
  onContextMenu,
  onLongPress,
  shortcutLabel,
  priority,
}) => {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastPointerTypeRef = useRef<string>('mouse');

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    pointerStartRef.current = null;
  };

  useEffect(() => clearLongPress, []);
  const effectiveSet: TileSetId = tileSet ?? (theme === 'dark' ? 'black' : 'classic');
  const { t } = useTranslation(['mahjong']);
  const setDir = effectiveSet === 'classic' ? 'regular' : effectiveSet;
  const isDarkFace = effectiveSet === 'black' || effectiveSet === 'midnight_jade';
  const file = faceDown || !tile ? 'Back.svg' : tileSvgFilename(tile);
  const frontFile = 'Front.svg';
  const mainSrc =
    faceDown || !tile
      ? tileBack !== 'auto'
        ? `/tiles/backs/${tileBack}.svg`
        : `/tiles/${setDir}/Back.svg`
      : `/tiles/${setDir}/${file}`;
  const frontSrc = `/tiles/${setDir}/${frontFile}`;

  const showIndex =
    !faceDown &&
    tile &&
    (indicesMode === 'all' ||
      (indicesMode === 'manzu_honors' && (tile.kind < 9 || tile.kind >= 27)));

  const badgeText =
    assistGrade != null
      ? assistBadgeStyle === 'classic'
        ? GRADE_SYMBOLS[assistGrade]
        : assistEvLoss !== undefined && assistEvLoss < 1
          ? '★'
          : `-${Math.round(assistEvLoss ?? 0)}`
      : null;

  const isHand = size === 'hand';
  const isFill = size === 'fill';
  const imgPriority: 'high' | 'low' | 'auto' =
    priority ?? (isHand || isFill || isDrawnGap ? 'high' : size === 'xs' ? 'low' : 'auto');
  const imgDecoding: 'sync' | 'async' = imgPriority === 'high' ? 'sync' : 'async';

  const tileBody = (
    <div
      dir="ltr"
      className={[
        'pointer-events-none relative inline-flex select-none items-center justify-center rounded-md transition-all duration-100',
        SIZE_CLASSES[size],
        rotated ? 'rotate-90 mx-2' : '',
        riichiHighlight === 'valid'
          ? '-translate-y-1.5 ring-2 ring-rose-400 shadow-lg shadow-rose-500/45'
          : riichiHighlight === 'dimmed'
            ? 'opacity-45'
            : selected
              ? '-translate-y-2 ring-2 ring-amber-400 shadow-lg shadow-amber-500/30'
              : '',
        interactive ? 'group-hover:-translate-y-1.5' : '',
        colorblindMarkers && tile?.is_red ? 'ring-2 ring-fuchsia-400' : '',
      ].join(' ')}
    >
      {/* Tile Base */}
      {!faceDown && tile && (
        <img
          src={frontSrc}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding={imgDecoding}
          fetchPriority={imgPriority}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain drop-shadow"
        />
      )}
      <img
        src={mainSrc}
        alt={faceDown || !tile ? t('mahjong:tile_back_alt') : tileAccessibleName(tile)}
        draggable={false}
        decoding={imgDecoding}
        fetchPriority={imgPriority}
        className={`pointer-events-none relative object-contain ${
          faceDown || !tile ? 'h-full w-full drop-shadow' : 'h-[88%] w-[88%]'
        }`}
      />

      {/* Optional Beginner Corner Index */}
      {showIndex && tile && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute top-0.5 left-0.5 rounded px-0.5 text-[9px] font-bold leading-none ${
            isDarkFace ? 'bg-slate-900/90 text-amber-200' : 'bg-white/90 text-slate-800 shadow-xs'
          }`}
        >
          {tileShortIndex(tile.kind)}
        </span>
      )}

      {/* Colorblind Red-Five Geometric Marker */}
      {colorblindMarkers && !faceDown && tile?.is_red && (
        <span
          aria-hidden="true"
          title={t('mahjong:tile_red_five_title')}
          className="pointer-events-none absolute bottom-0.5 right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-fuchsia-600 text-[8px] font-black text-white shadow"
        >
          ◆
        </span>
      )}

      {/* Assist EV Badge + Optional Furiten (F) Marker */}
      {((badgeText && assistGrade) || furitenRisk) && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-2.5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-0.5 whitespace-nowrap"
        >
          {badgeText && assistGrade && (
            <span
              className={`rounded-full border px-1.5 py-0.5 text-[10px] font-extrabold leading-none shadow-md tabular-nums ${GRADE_COLORS[assistGrade]}`}
            >
              {badgeText}
            </span>
          )}
          {furitenRisk && (
            <span
              className={`rounded-full border px-1 py-0.5 text-[9px] font-black leading-none shadow-md ${
                furitenRisk === 'guaranteed'
                  ? 'border-amber-200 bg-amber-400 text-slate-950'
                  : 'border-amber-500 bg-amber-200 text-amber-950'
              }`}
            >
              F
            </span>
          )}
        </span>
      )}

      {/* Keyboard shortcut hint */}
      {shortcutLabel && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-4 left-1/2 hidden -translate-x-1/2 text-[9px] font-mono text-current/45 sm:block"
        >
          {shortcutLabel}
        </span>
      )}
    </div>
  );

  const wrapperClass = isHand
    ? [
        'inline-flex flex-1 min-w-0 max-w-[3.4rem]',
        'max-[460px]:flex-none max-[460px]:w-[calc((100%-20px)/7)]',
        isDrawnGap ? 'ms-1.5 sm:ms-3 max-[460px]:ms-0' : '',
      ].join(' ')
    : isFill
      ? 'inline-flex w-full'
      : isDrawnGap
        ? 'ms-3 sm:ms-4 inline-flex'
        : 'inline-flex';

  if (interactive) {
    return (
      <button
        type="button"
        data-riichi-tile
        style={{ WebkitTouchCallout: 'none' }}
        onPointerDown={(e) => {
          lastPointerTypeRef.current = e.pointerType;
          longPressTriggeredRef.current = false;
          clearLongPress();
          if (onLongPress && (e.pointerType === 'touch' || e.pointerType === 'pen')) {
            pointerStartRef.current = { x: e.clientX, y: e.clientY };
            longPressTimerRef.current = window.setTimeout(() => {
              longPressTimerRef.current = null;
              longPressTriggeredRef.current = true;
              if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
                navigator.vibrate(25);
              }
              onLongPress();
              // Reset guard shortly after so a long-press without a synthetic browser click
              // never swallows a subsequent keyboard Enter/Space activation.
              window.setTimeout(() => {
                longPressTriggeredRef.current = false;
              }, 500);
            }, 450);
          }
        }}
        onPointerMove={(e) => {
          const start = pointerStartRef.current;
          if (!start) return;
          if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) {
            clearLongPress();
          }
        }}
        onPointerUp={clearLongPress}
        onPointerCancel={clearLongPress}
        onPointerLeave={clearLongPress}
        onClick={() => {
          clearLongPress();
          if (longPressTriggeredRef.current) {
            longPressTriggeredRef.current = false;
            return;
          }
          onClick?.();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (lastPointerTypeRef.current === 'touch') {
            return;
          }
          onContextMenu?.(e);
        }}
        aria-label={
          faceDown || !tile
            ? t('mahjong:tile_back_alt')
            : furitenRisk === 'guaranteed'
              ? `${tileAccessibleName(tile)} (${t('mahjong:furiten_badge')})`
              : furitenRisk === 'likely'
                ? `${tileAccessibleName(tile)} (${t('mahjong:tile_likely_furiten_aria', { pct: Math.round((furitenProb ?? 0) * 100) })})`
                : tileAccessibleName(tile)
        }
        title={
          furitenRisk === 'guaranteed'
            ? t('mahjong:tile_furiten_wait_title')
            : furitenRisk === 'likely'
              ? t('mahjong:tile_likely_furiten_title', {
                  pct: Math.round((furitenProb ?? 0) * 100),
                })
              : undefined
        }
        className={`group ${wrapperClass} cursor-pointer select-none touch-manipulation bg-transparent p-0 border-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300`}
      >
        {tileBody}
      </button>
    );
  }

  return <span className={wrapperClass}>{tileBody}</span>;
};
