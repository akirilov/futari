/**
 * Active tile-set SVG preloader and in-memory decoded image pin.
 *
 * Preloads all 39 SVG assets (Front, Back, 34 standard kinds, and 3 red fives) for the
 * currently selected tile set so newly drawn hand tiles render on the first paint frame
 * without waiting on a cache/network fetch or competing with dozens of tiny EV-table icons.
 */

import {
  tileSvgFilename,
  type ThemeId,
  type Tile,
  type TileBackId,
  type TileSetId,
} from '../engine/types';

const RED_FIVE_KINDS = [4, 13, 22] as const;

let activeSetKey = '';
const pinnedSetImages = new Map<string, HTMLImageElement>();
const pinnedPriorityImages = new Map<string, HTMLImageElement>();

/** Resolves the public `/tiles/<dir>` directory name for a tile set and theme. */
export function resolveTileSetDir(tileSet?: TileSetId, theme: ThemeId = 'felt'): string {
  const effectiveSet: TileSetId = tileSet ?? (theme === 'dark' ? 'black' : 'classic');
  return effectiveSet === 'classic' ? 'regular' : effectiveSet;
}

/** Returns the SVG URL for a single tile face under the active tile set. */
export function getTileFaceUrl(tile: Tile, tileSet?: TileSetId, theme: ThemeId = 'felt'): string {
  const setDir = resolveTileSetDir(tileSet, theme);
  return `/tiles/${setDir}/${tileSvgFilename(tile)}`;
}

/**
 * Returns every SVG asset URL needed to render all tiles in the active tile set
 * (base front/back, optional custom tile back, all 34 kinds, and all 3 red fives).
 */
export function getTileSetUrls(
  tileSet?: TileSetId,
  theme: ThemeId = 'felt',
  tileBack: TileBackId = 'auto',
): string[] {
  const setDir = resolveTileSetDir(tileSet, theme);
  const urls: string[] = [`/tiles/${setDir}/Front.svg`, `/tiles/${setDir}/Back.svg`];
  if (tileBack !== 'auto') {
    urls.push(`/tiles/backs/${tileBack}.svg`);
  }
  for (let kind = 0; kind < 34; kind++) {
    urls.push(`/tiles/${setDir}/${tileSvgFilename({ kind, is_red: false })}`);
  }
  for (const kind of RED_FIVE_KINDS) {
    urls.push(`/tiles/${setDir}/${tileSvgFilename({ kind, is_red: true })}`);
  }
  return urls;
}

function createPreloadedImage(
  url: string,
  priority: 'high' | 'low' | 'auto',
): HTMLImageElement | null {
  if (typeof Image === 'undefined') return null;
  const img = new Image();
  img.decoding = priority === 'high' ? 'sync' : 'async';
  if ('fetchPriority' in img) {
    (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = priority;
  }
  img.src = url;
  if (typeof img.decode === 'function') {
    void img.decode().catch(() => {});
  }
  return img;
}

/**
 * Preloads and pins all SVG faces for the active tile set so the browser retains
 * decoded bitmaps in memory across turns. Swapping tile sets releases the prior set.
 */
export function preloadTileSet(
  tileSet?: TileSetId,
  theme: ThemeId = 'felt',
  tileBack: TileBackId = 'auto',
): void {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;
  const setDir = resolveTileSetDir(tileSet, theme);
  const key = `${setDir}|${tileBack}`;
  if (activeSetKey === key) return;
  activeSetKey = key;
  pinnedSetImages.clear();
  pinnedPriorityImages.clear();

  const urls = getTileSetUrls(tileSet, theme, tileBack);
  for (let i = 0; i < urls.length; i++) {
    // Keep Front/Back at high priority and warm the remaining 37 faces at low priority
    // so initial page render is never blocked while still pre-decoding the whole set.
    const url = urls[i];
    const img = createPreloadedImage(url, i < 2 ? 'high' : 'low');
    if (img) pinnedSetImages.set(url, img);
  }
}

/**
 * Eagerly preloads and decodes specific high-priority tile faces (e.g., the upcoming draw
 * in `PlayView`) so the tile face is guaranteed ready before the user clicks discard.
 */
export function preloadPriorityTiles(
  tiles: readonly (Tile | null | undefined)[],
  tileSet?: TileSetId,
  theme: ThemeId = 'felt',
): void {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;
  for (const tile of tiles) {
    if (!tile) continue;
    const url = getTileFaceUrl(tile, tileSet, theme);
    if (pinnedPriorityImages.has(url)) continue;
    const img = createPreloadedImage(url, 'high');
    if (img) {
      if (pinnedPriorityImages.size >= 40) {
        const oldest = pinnedPriorityImages.keys().next().value;
        if (oldest !== undefined) pinnedPriorityImages.delete(oldest);
      }
      pinnedPriorityImages.set(url, img);
    }
  }
}

/** Resets internal preload caches (used in unit tests). */
export function resetTilePreloadCache(): void {
  activeSetKey = '';
  pinnedSetImages.clear();
  pinnedPriorityImages.clear();
}
