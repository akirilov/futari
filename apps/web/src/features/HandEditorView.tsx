import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, Link2, Play, Share2, Trash2, Upload } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import {
  encodeQuizUrl,
  kindToMpsz,
  sortTiles,
  type CustomScenario,
  type Tile,
  type Wind,
} from '../engine/types';
import { effectiveEvModel, type AppSettings } from '../storage/db';
import { TileView } from '../components/TileView';

interface HandEditorViewProps {
  isActive?: boolean;
  initialScenario?: CustomScenario | null;
  settings: AppSettings;
  onLoadScenario: (scenario: CustomScenario, quizMode: boolean) => void;
  onNotify: (msg: string) => void;
}

type EditTarget = 'hand' | 'dora' | 'discards';

const PALETTE_ROWS: Tile[][] = [
  [0, 1, 2, 3, 4, -1, 5, 6, 7, 8].map((k) =>
    k === -1 ? { kind: 4, is_red: true } : { kind: k, is_red: false },
  ),
  [9, 10, 11, 12, 13, -1, 14, 15, 16, 17].map((k) =>
    k === -1 ? { kind: 13, is_red: true } : { kind: k, is_red: false },
  ),
  [18, 19, 20, 21, 22, -1, 23, 24, 25, 26].map((k) =>
    k === -1 ? { kind: 22, is_red: true } : { kind: k, is_red: false },
  ),
  [27, 28, 29, 30, 31, 32, 33].map((k) => ({ kind: k, is_red: false })),
];

const SANMA_DEFAULT_HAND: Tile[] = [
  { kind: 0, is_red: false },
  { kind: 0, is_red: false },
  { kind: 12, is_red: false },
  { kind: 13, is_red: true },
  { kind: 14, is_red: false },
  { kind: 19, is_red: false },
  { kind: 20, is_red: false },
  { kind: 22, is_red: false },
  { kind: 23, is_red: false },
  { kind: 24, is_red: false },
  { kind: 25, is_red: false },
  { kind: 27, is_red: false },
  { kind: 27, is_red: false },
  { kind: 30, is_red: false },
];

const FOUR_P_DEFAULT_HAND: Tile[] = [
  { kind: 1, is_red: false },
  { kind: 2, is_red: false },
  { kind: 3, is_red: false },
  { kind: 12, is_red: false },
  { kind: 13, is_red: true },
  { kind: 14, is_red: false },
  { kind: 19, is_red: false },
  { kind: 20, is_red: false },
  { kind: 22, is_red: false },
  { kind: 23, is_red: false },
  { kind: 24, is_red: false },
  { kind: 25, is_red: false },
  { kind: 27, is_red: false },
  { kind: 27, is_red: false },
];

const WIND_OPTIONS: { value: Wind; kanji: string }[] = [
  { value: 'east', kanji: '東' },
  { value: 'south', kanji: '南' },
  { value: 'west', kanji: '西' },
  { value: 'north', kanji: '北' },
];

function isDisallowedInSanma(tile: Tile): boolean {
  return tile.kind >= 1 && tile.kind <= 7;
}

export const HandEditorView: React.FC<HandEditorViewProps> = ({
  isActive = true,
  initialScenario = null,
  settings,
  onLoadScenario,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);
  const maxTurns = Math.max(1, Math.min(24, settings.rules.max_turns || 18));
  const maxDiscards = Math.max(0, maxTurns - 1);

  const [isSanma, setIsSanma] = useState<boolean>(
    () => initialScenario?.sanma ?? Boolean(settings.rules.sanma),
  );
  const [roundWind, setRoundWind] = useState<Wind>(
    () => initialScenario?.round_wind ?? settings.rules.round_wind,
  );
  const [seatWind, setSeatWind] = useState<Wind>(() => {
    const startSanma = initialScenario?.sanma ?? Boolean(settings.rules.sanma);
    const raw = initialScenario?.seat_wind ?? settings.rules.seat_wind;
    return startSanma && raw === 'north' ? 'west' : raw;
  });
  const [target, setTarget] = useState<EditTarget>('hand');
  const [hand, setHand] = useState<Tile[]>(() => {
    if (initialScenario && initialScenario.hand.length > 0) {
      return initialScenario.hand.slice(0, 14);
    }
    const startSanma = initialScenario?.sanma ?? Boolean(settings.rules.sanma);
    return startSanma ? SANMA_DEFAULT_HAND : FOUR_P_DEFAULT_HAND;
  });
  const [doraIndicator, setDoraIndicator] = useState<Tile>(() => {
    if (initialScenario && initialScenario.dora_indicators.length > 0) {
      return initialScenario.dora_indicators[0];
    }
    const startSanma = initialScenario?.sanma ?? Boolean(settings.rules.sanma);
    return startSanma ? { kind: 9, is_red: false } : { kind: 3, is_red: false };
  });
  const [discards, setDiscards] = useState<Tile[]>(() =>
    initialScenario ? initialScenario.discards.slice(0, maxDiscards) : [],
  );
  const [kitaCount, setKitaCount] = useState<number>(() => initialScenario?.kita_count ?? 0);
  const [textInput, setTextInput] = useState<string>('');

  // Turn is inferred directly from discard count (no open calls yet: 0 discards = Turn 1)
  const turn = Math.min(maxTurns, discards.length + 1);

  const handleSetSanma = (nextSanma: boolean) => {
    if (nextSanma === isSanma) return;
    if (nextSanma) {
      const removedHand = hand.filter(isDisallowedInSanma).length;
      const removedDiscards = discards.filter(isDisallowedInSanma).length;
      const badDora = isDisallowedInSanma(doraIndicator);
      if (removedHand > 0) {
        setHand((prev) => prev.filter((tile) => !isDisallowedInSanma(tile)));
      }
      if (removedDiscards > 0) {
        setDiscards((prev) => prev.filter((tile) => !isDisallowedInSanma(tile)));
      }
      if (badDora) {
        setDoraIndicator({ kind: 9, is_red: false });
      }
      if (removedHand + removedDiscards > 0 || badDora) {
        onNotify(t('mahjong:editor_sanma_trimmed'));
      }
      if (seatWind === 'north') {
        setSeatWind('west');
      }
    }
    setIsSanma(nextSanma);
  };

  const paletteRows = useMemo(
    () =>
      isSanma
        ? PALETTE_ROWS.map((row) => row.filter((tile) => !isDisallowedInSanma(tile)))
        : PALETTE_ROWS,
    [isSanma],
  );

  // Count all tiles currently used across hand + dora + discards (+ extracted Kita in 3P)
  const effectiveKitaCount = isSanma ? kitaCount : 0;
  const usedCounts = useMemo(() => {
    const counts = new Array<number>(34).fill(0);
    let redUsed = 0;
    for (const tile of [...hand, doraIndicator, ...discards]) {
      counts[tile.kind] += 1;
      if (tile.is_red) {
        if (tile.kind === 4) redUsed |= 1;
        if (tile.kind === 13) redUsed |= 2;
        if (tile.kind === 22) redUsed |= 4;
      }
    }
    counts[30] += effectiveKitaCount;
    return { counts, redUsed };
  }, [discards, doraIndicator, effectiveKitaCount, hand]);

  const maxKitaAllowed = Math.max(0, 4 - (usedCounts.counts[30] - effectiveKitaCount));
  useEffect(() => {
    if (kitaCount > maxKitaAllowed) {
      setKitaCount(maxKitaAllowed);
    }
  }, [kitaCount, maxKitaAllowed]);

  // DEL clears discards (classic HMR parity) when Hand Editor tab is active
  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
      if (e.key === 'Delete') {
        e.preventDefault();
        setDiscards([]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive]);

  const canAddTile = (tile: Tile): boolean => {
    if (usedCounts.counts[tile.kind] >= 4) return false;
    if (tile.is_red) {
      if (tile.kind === 4 && (usedCounts.redUsed & 1) !== 0) return false;
      if (tile.kind === 13 && (usedCounts.redUsed & 2) !== 0) return false;
      if (tile.kind === 22 && (usedCounts.redUsed & 4) !== 0) return false;
    }
    return true;
  };

  const addPaletteTile = (tile: Tile) => {
    if (target === 'dora') {
      setDoraIndicator(tile);
      return;
    }
    if (!canAddTile(tile)) {
      onNotify('All 4 copies (or red 5) of this tile are already placed.');
      return;
    }
    if (target === 'hand') {
      if (hand.length >= 14) {
        onNotify('Hand already has 14 tiles. Click a tile in the hand to remove it.');
        return;
      }
      setHand((prev) =>
        prev.length === 13 ? [...sortTiles(prev), tile] : sortTiles([...prev, tile]),
      );
    } else {
      if (discards.length >= maxDiscards) return;
      setDiscards((prev) => [...prev, tile]);
    }
  };

  const applyScenarioText = async (raw: string, sourceLabel?: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onNotify('Paste an MPSZ hand (e.g. 1111m22334p56788s) or .hmr scenario first.');
      return;
    }
    try {
      const sc = await engine.parseScenario(trimmed);
      const imported = sc.hand.slice(0, 14);
      if (
        isSanma &&
        [...imported, ...sc.dora_indicators, ...sc.discards].some(isDisallowedInSanma)
      ) {
        onNotify(t('mahjong:editor_sanma_invalid_tiles'));
        return;
      }
      setHand(
        imported.length === 14
          ? [...sortTiles(imported.slice(0, 13)), imported[13]]
          : sortTiles(imported),
      );
      if (sc.dora_indicators.length > 0) setDoraIndicator(sc.dora_indicators[0]);
      setDiscards(sc.discards.slice(0, maxDiscards));
      onNotify(sourceLabel ? `Imported ${sourceLabel}` : 'Loaded scenario from MPSZ!');
    } catch (err) {
      onNotify(`Parse error: ${String(err)}`);
    }
  };

  const handleParseText = async () => {
    await applyScenarioText(textInput);
  };

  const handlePasteFromClipboard = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      setTextInput(clip);
      await applyScenarioText(clip);
    } catch {
      onNotify('Clipboard read unavailable; paste directly into the MPSZ box.');
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 32 * 1024) {
      onNotify('Scenario file exceeds 32 KB limit.');
      e.target.value = '';
      return;
    }
    const content = await file.text();
    setTextInput(content);
    await applyScenarioText(content, file.name);
    e.target.value = '';
  };

  const handleLaunch = (quizMode: boolean) => {
    if (hand.length < 13 || hand.length > 14) {
      onNotify('Please place 13 or 14 tiles in the hand.');
      return;
    }
    if (isSanma && [...hand, doraIndicator, ...discards].some(isDisallowedInSanma)) {
      onNotify(t('mahjong:editor_sanma_invalid_tiles'));
      return;
    }
    onLoadScenario(
      {
        hand,
        dora_indicators: [doraIndicator],
        discards,
        turn,
        kita_count: effectiveKitaCount > 0 ? effectiveKitaCount : undefined,
        sanma: isSanma,
        round_wind: roundWind,
        seat_wind: isSanma && seatWind === 'north' ? 'west' : seatWind,
      },
      quizMode,
    );
  };

  const handleCopyShareUrl = async (quizMode: boolean) => {
    if (hand.length !== 14) {
      onNotify('Place 14 tiles to generate a shareable position link.');
      return;
    }
    if (isSanma && [...hand, doraIndicator, ...discards].some(isDisallowedInSanma)) {
      onNotify(t('mahjong:editor_sanma_invalid_tiles'));
      return;
    }
    const handMpsz = `${await engine.formatMpsz(hand.slice(0, 13))}${kindToMpsz(hand[13].kind, hand[13].is_red)}`;
    const doraMpsz = kindToMpsz(doraIndicator.kind, doraIndicator.is_red);
    const discardsMpsz = discards.map((t) => kindToMpsz(t.kind, t.is_red)).join('');
    const url = encodeQuizUrl({
      handMpsz,
      doraMpsz,
      turn,
      preset: settings.rules.preset,
      quiz: quizMode,
      discardsMpsz: discardsMpsz || undefined,
      mode: settings.rules.mode,
      evModel: effectiveEvModel(settings),
      roundWind,
      seatWind: isSanma && seatWind === 'north' ? 'west' : seatWind,
      sanma: isSanma || undefined,
      kitaCount: effectiveKitaCount > 0 ? effectiveKitaCount : undefined,
    });
    try {
      await navigator.clipboard.writeText(url);
      onNotify(quizMode ? t('common:copied_quiz_toast') : t('common:copied_position_toast'));
    } catch {
      onNotify('Clipboard unavailable; copy the URL from the address bar.');
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div className="futari-panel p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-bold">{t('mahjong:editor_title')}</h2>
            {/* 4P | 3P Segmented Toggle right inside Hand Editor */}
            <div
              role="group"
              aria-label={t('mahjong:players_toggle_label')}
              className="inline-flex h-7 items-stretch overflow-hidden rounded-lg border border-white/15 bg-black/25 p-0.5"
            >
              <button
                type="button"
                aria-pressed={!isSanma}
                onClick={() => handleSetSanma(false)}
                title={t('mahjong:players_4p_title')}
                className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
                  !isSanma
                    ? 'bg-emerald-400 text-slate-950 shadow-sm'
                    : 'text-slate-200/80 hover:bg-white/10'
                }`}
              >
                4P
              </button>
              <button
                type="button"
                aria-pressed={isSanma}
                onClick={() => handleSetSanma(true)}
                title={t('mahjong:players_3p_title')}
                className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
                  isSanma
                    ? 'bg-amber-400 text-slate-950 shadow-sm'
                    : 'text-slate-200/80 hover:bg-white/10'
                }`}
              >
                3P
              </button>
            </div>

            {/* Round & Seat Wind Pickers */}
            <div className="inline-flex flex-wrap items-center gap-2 text-xs">
              <label
                className="inline-flex items-center gap-1.5"
                title={t('mahjong:wind_round_hint')}
              >
                <span className="opacity-75">{t('mahjong:wind_round_short')}:</span>
                <select
                  value={roundWind}
                  onChange={(e) => setRoundWind(e.target.value as Wind)}
                  aria-label={t('mahjong:wind_round_short')}
                  className="futari-select h-7 py-0 text-xs font-semibold"
                >
                  {WIND_OPTIONS.map((w) => (
                    <option key={w.value} value={w.value}>
                      {w.kanji} {t(`mahjong:wind_${w.value}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label
                className="inline-flex items-center gap-1.5"
                title={t('mahjong:wind_seat_hint')}
              >
                <span className="opacity-75">{t('mahjong:wind_seat_short')}:</span>
                <select
                  value={isSanma && seatWind === 'north' ? 'west' : seatWind}
                  onChange={(e) => setSeatWind(e.target.value as Wind)}
                  aria-label={t('mahjong:wind_seat_short')}
                  className="futari-select h-7 py-0 text-xs font-semibold"
                >
                  {WIND_OPTIONS.filter((w) => !isSanma || w.value !== 'north').map((w) => (
                    <option key={w.value} value={w.value}>
                      {w.kanji} {t(`mahjong:wind_${w.value}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <label className="futari-btn-secondary inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-xs">
              <Upload className="h-3.5 w-3.5" />
              {t('mahjong:editor_import_file')}
              <input
                type="file"
                accept=".hmr,.txt"
                className="hidden"
                onChange={(e) => void handleFileImport(e)}
              />
            </label>
            <button
              type="button"
              onClick={() => void handleCopyShareUrl(false)}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <Link2 className="h-3.5 w-3.5" />
              {t('common:btn_share_position')}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyShareUrl(true)}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <Share2 className="h-3.5 w-3.5" />
              {t('common:btn_share_quiz')}
            </button>
            <button
              type="button"
              onClick={() => handleLaunch(false)}
              className="futari-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs"
            >
              <Play className="h-3.5 w-3.5" />
              {t('mahjong:editor_load_to_table')}
            </button>
          </div>
        </div>

        {/* MPSZ / .hmr Paste Input */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleParseText();
          }}
          className="mb-5 flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            dir="ltr"
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            placeholder={t('mahjong:editor_mpsz_placeholder')}
            aria-label={t('mahjong:editor_mpsz_placeholder')}
            className="futari-input min-w-[220px] flex-1 font-mono text-sm"
          />
          <button
            type="button"
            onClick={() => void handlePasteFromClipboard()}
            className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
            {t('mahjong:editor_paste_mpsz')}
          </button>
          <button type="submit" className="futari-btn-secondary px-4 py-2 text-xs font-semibold">
            {t('mahjong:editor_load_mpsz')}
          </button>
        </form>

        {/* Target Switcher & Turn Spinner */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5">
            {(['hand', 'dora', 'discards'] as EditTarget[]).map((tg) => (
              <button
                key={tg}
                type="button"
                onClick={() => setTarget(tg)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  target === tg ? 'bg-emerald-500 text-slate-950' : 'bg-white/10 hover:bg-white/20'
                }`}
              >
                {t(`mahjong:editor_target_${tg}`)}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold tabular-nums ${
                settings.theme === 'light'
                  ? 'border-slate-300 bg-slate-100 text-slate-900'
                  : 'border-white/15 bg-black/25'
              }`}
              title={t('mahjong:editor_turn_inferred_hint')}
            >
              <span className="opacity-70">{t('mahjong:editor_turn_label')}:</span>
              <span>
                {turn} / {maxTurns}
              </span>
            </span>
            {isSanma && settings.rules.sanma_kita && (
              <label className="inline-flex items-center gap-2">
                <span className="opacity-75">{t('mahjong:kita_zone_label')}:</span>
                <select
                  value={effectiveKitaCount}
                  onChange={(e) => setKitaCount(Math.min(maxKitaAllowed, Number(e.target.value)))}
                  className="futari-select py-1 text-xs tabular-nums"
                >
                  {[0, 1, 2, 3, 4].map((n) => (
                    <option key={n} value={n} disabled={n > maxKitaAllowed}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              onClick={() => setHand([])}
              disabled={hand.length === 0}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t('mahjong:editor_clear_hand')}
            </button>
            <button
              type="button"
              onClick={() => setDiscards([])}
              disabled={discards.length === 0}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t('mahjong:editor_clear_discards')}
            </button>
          </div>
        </div>

        {/* Current Position Preview */}
        <div
          className="futari-table mb-5 space-y-4 rounded-xl border border-white/10 p-4"
          dir="ltr"
        >
          <div className="w-full">
            <div className="mb-1 flex items-center gap-2 text-xs font-semibold opacity-75">
              <span>{t('mahjong:editor_hand_header', { count: hand.length })}</span>
              {hand.length > 0 && (
                <button
                  type="button"
                  onClick={() => setHand([])}
                  className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold hover:bg-white/20 cursor-pointer"
                >
                  {t('common:btn_clear')}
                </button>
              )}
            </div>
            <div className="min-h-[82px] pt-5">
              <div className="flex w-full flex-nowrap items-end justify-start gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-6">
                {hand.map((tile, idx) => {
                  const isDrawSlot = idx === 13;
                  return (
                    <div
                      key={`h-${idx}-${tile.kind}-${tile.is_red}`}
                      className={[
                        'relative inline-flex flex-1 min-w-0 max-w-[3.2rem]',
                        'max-[460px]:flex-none max-[460px]:w-[calc((100%-20px)/7)]',
                        isDrawSlot ? 'ms-2 sm:ms-3.5 max-[460px]:ms-0' : '',
                      ].join(' ')}
                    >
                      {isDrawSlot && (
                        <span className="pointer-events-none absolute -top-4.5 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded border border-emerald-400/60 bg-emerald-500/30 px-1.5 py-0.5 text-[9px] font-extrabold leading-none uppercase tracking-wider text-emerald-100 shadow">
                          {t('mahjong:editor_draw_badge')}
                        </span>
                      )}
                      <div className="w-full">
                        <TileView
                          tile={tile}
                          size="fill"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                          interactive
                          onClick={() =>
                            setHand((prev) => sortTiles(prev.filter((_, i) => i !== idx)))
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-start gap-6 border-t border-white/10 pt-3">
            <div className="shrink-0">
              <div className="mb-1 text-xs font-semibold opacity-75">
                {t('mahjong:dora_indicator')}
              </div>
              <TileView
                tile={doraIndicator}
                size="sm"
                theme={settings.theme}
                tileSet={settings.tileSet}
                indicesMode={settings.tileIndices}
                colorblindMarkers={settings.colorblindMarkers}
              />
            </div>

            <div className="min-w-0 flex-1">
              <div className="mb-1 text-xs font-semibold opacity-75">
                {t('mahjong:editor_discards_header', { count: discards.length })}
              </div>
              <div className="flex min-h-[48px] flex-wrap items-center gap-1">
                {discards.map((tile, idx) => (
                  <TileView
                    key={`d-${idx}-${tile.kind}-${tile.is_red}`}
                    tile={tile}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                    interactive
                    onClick={() => setDiscards((prev) => prev.filter((_, i) => i !== idx))}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 37-Tile Visual Picker Palette */}
        <div className="space-y-2 rounded-xl bg-black/20 p-3" dir="ltr">
          <div className="text-xs font-semibold opacity-75">
            {t('mahjong:editor_palette_hint', { target: t(`mahjong:editor_target_${target}`) })}
          </div>
          {paletteRows.map((row, rIdx) => (
            <div key={rIdx} className="flex flex-wrap items-center gap-1.5">
              {row.map((tile, cIdx) => {
                const disabled = target !== 'dora' && !canAddTile(tile);
                return (
                  <div
                    key={`${rIdx}-${cIdx}`}
                    className={disabled ? 'opacity-25 pointer-events-none' : ''}
                  >
                    <TileView
                      tile={tile}
                      size="sm"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                      interactive={!disabled}
                      onClick={() => addPaletteTile(tile)}
                    />
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
