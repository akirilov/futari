import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, Link2, Play, Share2, Trash2, Upload } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import { buildAnkanQuad, encodeAnkansMpsz } from '../engine/handUtils';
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

type EditTarget = 'hand' | 'ankan' | 'dora' | 'discards';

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
  const [ankans, setAnkans] = useState<Tile[][]>(() =>
    initialScenario?.ankans ? initialScenario.ankans.slice(0, 4).map((q) => [...q]) : [],
  );
  const [hand, setHand] = useState<Tile[]>(() => {
    const startAnkans = initialScenario?.ankans?.slice(0, 4) ?? [];
    const startMaxHand = Math.max(2, 14 - 3 * startAnkans.length);
    if (initialScenario && initialScenario.hand.length > 0) {
      return initialScenario.hand.slice(0, startMaxHand);
    }
    const startSanma = initialScenario?.sanma ?? Boolean(settings.rules.sanma);
    return startSanma ? SANMA_DEFAULT_HAND : FOUR_P_DEFAULT_HAND;
  });
  const [doraIndicators, setDoraIndicators] = useState<Tile[]>(() => {
    if (initialScenario && initialScenario.dora_indicators.length > 0) {
      return initialScenario.dora_indicators.slice(0, 5);
    }
    const startSanma = initialScenario?.sanma ?? Boolean(settings.rules.sanma);
    return [startSanma ? { kind: 9, is_red: false } : { kind: 3, is_red: false }];
  });
  const [discards, setDiscards] = useState<Tile[]>(() =>
    initialScenario ? initialScenario.discards.slice(0, maxDiscards) : [],
  );
  const [kitaCount, setKitaCount] = useState<number>(() => initialScenario?.kita_count ?? 0);
  const [textInput, setTextInput] = useState<string>('');

  const maxHandTiles = Math.max(2, 14 - 3 * ankans.length);
  const minHandTiles = Math.max(1, maxHandTiles - 1);
  const drawSlotIdx = maxHandTiles - 1;
  const excessHandTiles = Math.max(0, hand.length - maxHandTiles);
  const minDoraIndicators = Math.min(5, 1 + ankans.length);
  const missingDoraCount = Math.max(0, minDoraIndicators - doraIndicators.length);

  // Turn is inferred directly from discard count (no open calls yet: 0 discards = Turn 1)
  const turn = Math.min(maxTurns, discards.length + 1);

  const handleSetSanma = (nextSanma: boolean) => {
    if (nextSanma === isSanma) return;
    if (nextSanma) {
      const removedHand = hand.filter(isDisallowedInSanma).length;
      const removedDiscards = discards.filter(isDisallowedInSanma).length;
      const removedAnkans = ankans.filter((q) => q.some(isDisallowedInSanma)).length;
      const badDoraCount = doraIndicators.filter(isDisallowedInSanma).length;
      if (removedHand > 0) {
        setHand((prev) => prev.filter((tile) => !isDisallowedInSanma(tile)));
      }
      if (removedDiscards > 0) {
        setDiscards((prev) => prev.filter((tile) => !isDisallowedInSanma(tile)));
      }
      if (removedAnkans > 0) {
        setAnkans((prev) => prev.filter((q) => !q.some(isDisallowedInSanma)));
      }
      if (badDoraCount > 0) {
        setDoraIndicators((prev) => {
          const kept = prev.filter((tile) => !isDisallowedInSanma(tile));
          return kept.length > 0 ? kept : [{ kind: 9, is_red: false }];
        });
      }
      if (removedHand + removedDiscards + removedAnkans + badDoraCount > 0) {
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

  // Count all tiles currently used across hand + ankans + dora indicators + discards (+ extracted Kita in 3P)
  const effectiveKitaCount = isSanma ? kitaCount : 0;
  const usedCounts = useMemo(() => {
    const counts = new Array<number>(34).fill(0);
    const handCounts = new Array<number>(34).fill(0);
    let redUsed = 0;
    for (const tile of hand) {
      handCounts[tile.kind] += 1;
    }
    for (const tile of [...hand, ...ankans.flat(), ...doraIndicators, ...discards]) {
      counts[tile.kind] += 1;
      if (tile.is_red) {
        if (tile.kind === 4) redUsed |= 1;
        if (tile.kind === 13) redUsed |= 2;
        if (tile.kind === 22) redUsed |= 4;
      }
    }
    counts[30] += effectiveKitaCount;
    return { counts, handCounts, redUsed };
  }, [ankans, discards, doraIndicators, effectiveKitaCount, hand]);

  // 4-of-a-kind groups currently in standing hand that can be promoted directly into a locked Ankan
  const promotableHandQuads = useMemo(() => {
    if (ankans.length >= 4) return [] as number[];
    const counts = new Array<number>(34).fill(0);
    for (const tile of hand) counts[tile.kind] += 1;
    const lockedKinds = new Set(ankans.map((q) => q[0].kind));
    const quads: number[] = [];
    for (let k = 0; k < 34; k++) {
      if (counts[k] === 4 && !lockedKinds.has(k)) {
        quads.push(k);
      }
    }
    return quads;
  }, [ankans, hand]);

  const promoteHandQuadToAnkan = (kind: number) => {
    if (ankans.length >= 4) return;
    const matching = hand.filter((tile) => tile.kind === kind);
    if (matching.length !== 4) return;
    const hasRed = matching.some((tile) => tile.is_red);
    setHand((prev) => sortTiles(prev.filter((tile) => tile.kind !== kind)));
    setAnkans((prev) => [...prev, buildAnkanQuad({ kind, is_red: hasRed })]);
  };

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

  const canAddAnkanTile = (tile: Tile): boolean => {
    if (ankans.length >= 4) return false;
    return usedCounts.counts[tile.kind] - usedCounts.handCounts[tile.kind] === 0;
  };

  const addPaletteTile = (tile: Tile) => {
    if (target === 'ankan') {
      if (ankans.length >= 4) {
        onNotify(t('mahjong:editor_ankan_max_error'));
        return;
      }
      const outsideCount = usedCounts.counts[tile.kind] - usedCounts.handCounts[tile.kind];
      if (outsideCount > 0) {
        onNotify(t('mahjong:editor_ankan_used_error'));
        return;
      }
      const matching = hand.filter((t) => t.kind === tile.kind);
      const hasRed = tile.is_red || matching.some((t) => t.is_red);
      if (matching.length > 0) {
        setHand((prev) => sortTiles(prev.filter((t) => t.kind !== tile.kind)));
      }
      setAnkans((prev) => [...prev, buildAnkanQuad({ kind: tile.kind, is_red: hasRed })]);
      return;
    }
    if (target === 'dora') {
      if (doraIndicators.length >= 5) {
        onNotify(t('mahjong:editor_dora_max_error'));
        return;
      }
      if (!canAddTile(tile)) {
        onNotify('All 4 copies (or red 5) of this tile are already placed.');
        return;
      }
      setDoraIndicators((prev) => [...prev, tile]);
      return;
    }
    if (!canAddTile(tile)) {
      onNotify('All 4 copies (or red 5) of this tile are already placed.');
      return;
    }
    if (target === 'hand') {
      if (hand.length >= maxHandTiles) {
        onNotify(`Hand already has ${maxHandTiles} tiles. Click a tile in the hand to remove it.`);
        return;
      }
      setHand((prev) =>
        prev.length === maxHandTiles - 1 ? [...sortTiles(prev), tile] : sortTiles([...prev, tile]),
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
      setAnkans([]);
      setHand(
        imported.length === 14
          ? [...sortTiles(imported.slice(0, 13)), imported[13]]
          : sortTiles(imported),
      );
      if (sc.dora_indicators.length > 0) setDoraIndicators(sc.dora_indicators.slice(0, 5));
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
    if (hand.length < minHandTiles || hand.length > maxHandTiles) {
      setTarget('hand');
      onNotify(
        hand.length > maxHandTiles
          ? t('mahjong:editor_hand_excess_error', {
              excess: hand.length - maxHandTiles,
              max: maxHandTiles,
            })
          : `Please place ${minHandTiles} or ${maxHandTiles} tiles in the hand.`,
      );
      return;
    }
    if (doraIndicators.length < minDoraIndicators) {
      setTarget('dora');
      onNotify(
        ankans.length === 0
          ? t('mahjong:editor_dora_required_error')
          : t('mahjong:editor_dora_missing_error', {
              ankans: ankans.length,
              min: minDoraIndicators,
              missing: missingDoraCount,
            }),
      );
      return;
    }
    if (
      isSanma &&
      [...hand, ...ankans.flat(), ...doraIndicators, ...discards].some(isDisallowedInSanma)
    ) {
      onNotify(t('mahjong:editor_sanma_invalid_tiles'));
      return;
    }
    onLoadScenario(
      {
        hand,
        dora_indicators: doraIndicators,
        discards,
        turn,
        kita_count: effectiveKitaCount > 0 ? effectiveKitaCount : undefined,
        ankans: ankans.length > 0 ? ankans : undefined,
        sanma: isSanma,
        round_wind: roundWind,
        seat_wind: isSanma && seatWind === 'north' ? 'west' : seatWind,
      },
      quizMode,
    );
  };

  const handleCopyShareUrl = async (quizMode: boolean) => {
    if (hand.length !== maxHandTiles) {
      setTarget('hand');
      onNotify(
        hand.length > maxHandTiles
          ? t('mahjong:editor_hand_excess_error', {
              excess: hand.length - maxHandTiles,
              max: maxHandTiles,
            })
          : `Place ${maxHandTiles} tiles in hand to generate a shareable position link.`,
      );
      return;
    }
    if (doraIndicators.length < minDoraIndicators) {
      setTarget('dora');
      onNotify(
        ankans.length === 0
          ? t('mahjong:editor_dora_required_error')
          : t('mahjong:editor_dora_missing_error', {
              ankans: ankans.length,
              min: minDoraIndicators,
              missing: missingDoraCount,
            }),
      );
      return;
    }
    if (
      isSanma &&
      [...hand, ...ankans.flat(), ...doraIndicators, ...discards].some(isDisallowedInSanma)
    ) {
      onNotify(t('mahjong:editor_sanma_invalid_tiles'));
      return;
    }
    const standing = hand.slice(0, maxHandTiles - 1);
    const drawnTile = hand[maxHandTiles - 1];
    const handMpsz = `${standing.length > 0 ? await engine.formatMpsz(standing) : ''}${kindToMpsz(drawnTile.kind, drawnTile.is_red)}`;
    const doraMpsz = doraIndicators.map((d) => kindToMpsz(d.kind, d.is_red)).join('');
    const discardsMpsz = discards.map((t) => kindToMpsz(t.kind, t.is_red)).join('');
    const ankansMpsz = encodeAnkansMpsz(ankans);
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
      ankansMpsz: ankansMpsz || undefined,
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
            {(['hand', 'ankan', 'dora', 'discards'] as EditTarget[]).map((tg) => (
              <button
                key={tg}
                type="button"
                onClick={() => setTarget(tg)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer inline-flex items-center gap-1.5 ${
                  target === tg
                    ? tg === 'ankan'
                      ? 'bg-violet-400 text-slate-950'
                      : 'bg-emerald-500 text-slate-950'
                    : (tg === 'dora' && missingDoraCount > 0) ||
                        (tg === 'hand' && excessHandTiles > 0)
                      ? settings.theme === 'light'
                        ? 'border border-amber-600/70 bg-amber-500/20 text-amber-950 hover:bg-amber-500/30'
                        : 'border border-amber-400/70 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                      : 'bg-white/10 hover:bg-white/20'
                }`}
              >
                {tg === 'hand'
                  ? t('mahjong:editor_target_hand_dynamic', { max: maxHandTiles })
                  : t(`mahjong:editor_target_${tg}`)}
                {tg === 'hand' && excessHandTiles > 0 && (
                  <span
                    className={`rounded px-1 py-0.5 text-[10px] font-bold leading-none ${
                      target === 'hand'
                        ? 'bg-slate-950/20 text-slate-950'
                        : settings.theme === 'light'
                          ? 'bg-amber-600/20 text-amber-950'
                          : 'bg-amber-400/30 text-amber-100'
                    }`}
                  >
                    -{excessHandTiles}
                  </span>
                )}
                {tg === 'dora' && missingDoraCount > 0 && (
                  <span
                    className={`rounded px-1 py-0.5 text-[10px] font-bold leading-none ${
                      target === 'dora'
                        ? 'bg-slate-950/20 text-slate-950'
                        : settings.theme === 'light'
                          ? 'bg-amber-600/20 text-amber-950'
                          : 'bg-amber-400/30 text-amber-100'
                    }`}
                  >
                    +{missingDoraCount}
                  </span>
                )}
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
              onClick={() => {
                setHand([]);
                setAnkans([]);
              }}
              disabled={hand.length === 0 && ankans.length === 0}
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
            <div className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
              <span className="opacity-75">
                {t('mahjong:editor_hand_header_dynamic', {
                  count: hand.length,
                  max: maxHandTiles,
                })}
              </span>
              {excessHandTiles > 0 && (
                <span
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${
                    settings.theme === 'light'
                      ? 'border-amber-600/60 bg-amber-500/20 text-amber-950'
                      : 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                  }`}
                >
                  {t('mahjong:editor_hand_excess_badge', { excess: excessHandTiles })}
                </span>
              )}
              {promotableHandQuads.map((qk) => (
                <button
                  key={`promote-${qk}`}
                  type="button"
                  onClick={() => promoteHandQuadToAnkan(qk)}
                  className="rounded border border-violet-400/50 bg-violet-500/25 px-1.5 py-0.5 text-[10px] font-bold text-violet-100 hover:bg-violet-400 hover:text-slate-950 cursor-pointer"
                >
                  + {t('mahjong:ankan_badge')} ({kindToMpsz(qk, false)})
                </button>
              ))}
              {(hand.length > 0 || ankans.length > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setHand([]);
                    setAnkans([]);
                  }}
                  className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold hover:bg-white/20 cursor-pointer"
                >
                  {t('common:btn_clear')}
                </button>
              )}
            </div>
            <div className="min-h-[82px] pt-5">
              <div className="flex w-full flex-nowrap items-end justify-start gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-6">
                {hand.map((tile, idx) => {
                  const isDrawSlot = hand.length === maxHandTiles && idx === drawSlotIdx;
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
            {ankans.length > 0 && (
              <div className="mt-3 border-t border-white/10 pt-2.5">
                <div className="mb-1.5 text-xs font-semibold opacity-75">
                  {t('mahjong:editor_ankans_header', { count: ankans.length })}
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {ankans.map((quad, qIdx) => (
                    <button
                      key={`ed-ankan-${qIdx}-${quad[0].kind}`}
                      type="button"
                      onClick={() => setAnkans((prev) => prev.filter((_, i) => i !== qIdx))}
                      title={t('mahjong:editor_ankan_remove_hint', {
                        tile: kindToMpsz(quad[0].kind, false),
                      })}
                      className="inline-flex items-center gap-0.5 rounded-lg border border-violet-400/40 bg-black/30 px-2 py-1 transition hover:border-rose-400/70 hover:bg-rose-500/15 cursor-pointer"
                    >
                      {quad.map((qt, tIdx) => (
                        <TileView
                          key={`ed-ak-${qIdx}-${tIdx}-${qt.is_red}`}
                          tile={qt}
                          faceDown={tIdx === 0 || tIdx === 3}
                          size="sm"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          tileBack={settings.tileBack}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                        />
                      ))}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-start gap-6 border-t border-white/10 pt-3">
            <div className="max-w-full shrink-0">
              <div className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
                <span className="opacity-75">
                  {minDoraIndicators > 1 && minDoraIndicators < 5
                    ? t('mahjong:editor_dora_header_range', {
                        count: doraIndicators.length,
                        min: minDoraIndicators,
                      })
                    : t('mahjong:editor_dora_header', { count: doraIndicators.length })}
                </span>
                {missingDoraCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setTarget('dora')}
                    className={`rounded border px-1.5 py-0.5 text-[10px] font-bold cursor-pointer ${
                      settings.theme === 'light'
                        ? 'border-amber-600/60 bg-amber-500/20 text-amber-950 hover:bg-amber-500/30'
                        : 'border-amber-400/60 bg-amber-500/20 text-amber-200 hover:bg-amber-400/30'
                    }`}
                  >
                    {ankans.length === 0
                      ? t('mahjong:editor_dora_required_badge')
                      : t('mahjong:editor_dora_missing_badge', { missing: missingDoraCount })}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {doraIndicators.map((ind, idx) => (
                  <TileView
                    key={`ed-dora-${idx}-${ind.kind}-${ind.is_red}`}
                    tile={ind}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                    interactive
                    onClick={() => {
                      const nextLen = doraIndicators.length - 1;
                      setDoraIndicators((prev) => prev.filter((_, i) => i !== idx));
                      if (nextLen < minDoraIndicators) {
                        setTarget('dora');
                      }
                    }}
                  />
                ))}
                {Array.from({ length: missingDoraCount }).map((_, idx) => {
                  const slotHint =
                    ankans.length === 0
                      ? t('mahjong:editor_dora_required_slot_hint')
                      : t('mahjong:editor_dora_slot_hint');
                  return (
                    <button
                      key={`ed-dora-missing-${idx}`}
                      type="button"
                      onClick={() => setTarget('dora')}
                      title={slotHint}
                      aria-label={slotHint}
                      className={`flex h-12 w-9 items-center justify-center rounded-md border-2 border-dashed text-sm font-bold transition cursor-pointer ${
                        settings.theme === 'light'
                          ? 'border-amber-600/80 bg-amber-500/15 text-amber-950 hover:border-amber-700 hover:bg-amber-500/25'
                          : 'border-amber-400/80 bg-amber-500/15 text-amber-200 hover:border-amber-300 hover:bg-amber-400/30'
                      }`}
                    >
                      +
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="min-w-[200px] flex-1">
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
            {t('mahjong:editor_palette_hint', {
              target:
                target === 'hand'
                  ? t('mahjong:editor_target_hand_dynamic', { max: maxHandTiles })
                  : t(`mahjong:editor_target_${target}`),
            })}
          </div>
          {paletteRows.map((row, rIdx) => (
            <div key={rIdx} className="flex flex-wrap items-center gap-1.5">
              {row.map((tile, cIdx) => {
                const disabled =
                  target === 'ankan'
                    ? !canAddAnkanTile(tile)
                    : target === 'dora'
                      ? doraIndicators.length >= 5 || !canAddTile(tile)
                      : !canAddTile(tile);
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
