import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getTileFaceUrl,
  getTileSetUrls,
  preloadPriorityTiles,
  preloadTileSet,
  resetTilePreloadCache,
  resolveTileSetDir,
} from '../components/tilePreload';

describe('tilePreload', () => {
  const originalWindow = globalThis.window;
  const originalImage = globalThis.Image;

  beforeEach(() => {
    resetTilePreloadCache();
  });

  afterEach(() => {
    resetTilePreloadCache();
    globalThis.window = originalWindow;
    globalThis.Image = originalImage;
  });

  it('resolves tile set directories and builds all 39 base URLs (+ custom back when configured)', () => {
    expect(resolveTileSetDir('classic', 'felt')).toBe('regular');
    expect(resolveTileSetDir(undefined, 'dark')).toBe('black');
    expect(resolveTileSetDir('sakura', 'light')).toBe('sakura');

    const defaultUrls = getTileSetUrls('classic', 'felt', 'auto');
    expect(defaultUrls).toHaveLength(39);
    expect(defaultUrls[0]).toBe('/tiles/regular/Front.svg');
    expect(defaultUrls[1]).toBe('/tiles/regular/Back.svg');
    expect(defaultUrls).toContain('/tiles/regular/Man5-Dora.svg');
    expect(defaultUrls).toContain('/tiles/regular/Pin5-Dora.svg');
    expect(defaultUrls).toContain('/tiles/regular/Sou5-Dora.svg');
    expect(defaultUrls).toContain('/tiles/regular/Chun.svg');

    const customBackUrls = getTileSetUrls('midnight_jade', 'dark', 'gold');
    expect(customBackUrls).toHaveLength(40);
    expect(customBackUrls).toContain('/tiles/backs/gold.svg');
  });

  it('preloads active tile set once per set/back pair and pre-warms priority tiles at high priority', () => {
    const created: Array<{ src: string; decoding: string; fetchPriority?: string }> = [];
    class FakeImage {
      src = '';
      decoding = '';
      fetchPriority?: string = '';
      decode = vi.fn(async () => {});
      constructor() {
        created.push(this);
      }
    }

    globalThis.window = {} as Window & typeof globalThis;
    globalThis.Image = FakeImage as unknown as typeof Image;

    preloadTileSet('classic', 'felt', 'auto');
    expect(created).toHaveLength(39);
    expect(created[0].src).toBe('/tiles/regular/Front.svg');
    expect(created[0].fetchPriority).toBe('high');
    expect(created[0].decoding).toBe('sync');
    expect(created[2].fetchPriority).toBe('low');
    expect(created[2].decoding).toBe('async');

    // Calling again with same set is a no-op
    preloadTileSet('classic', 'felt', 'auto');
    expect(created).toHaveLength(39);

    // Pre-warming upcoming drawn tile uses high priority + sync decode and deduplicates
    const tile = { kind: 4, is_red: true };
    preloadPriorityTiles([tile, tile, null], 'classic', 'felt');
    expect(created).toHaveLength(40);
    expect(created[39].src).toBe(getTileFaceUrl(tile, 'classic', 'felt'));
    expect(created[39].fetchPriority).toBe('high');
    expect(created[39].decoding).toBe('sync');
  });
});
