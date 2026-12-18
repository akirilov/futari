/**
 * Spatial 4-Player & 3-Player (Sanma) Table Position Editor (`TablePositionEditor`), rendered as
 * the `4P / 3P Table Position` tab inside `HandEditorView`.
 *
 * Optimized for both editing an ongoing `vs. COM` / `Log Review` match (preserving previous
 * completed rounds) and manually transcribing a live game screenshot:
 * - Click-to-target spatial green felt table (Dora, Your Hand, per-seat Rivers, Melds, 3P Kita,
 *   and optional opponent hands).
 * - One-click Meld Builder (`Chii`, `Pon`, `Daiminkan`, `Ankan`, `Kakan`) and River modifiers
 *   (`Riichi *`, `Called ~`), plus direct MPSZ quick-entry inputs.
 * - Strict 136/108 physical tile accounting across the entire table (live wall count strictly
 *   derived from entered tiles) and `#t4=...` Position / Quiz URL & text/JSON import-export.
 */

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, Copy, Dices, Link2, Play, RotateCcw, Share2, Trash2 } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import {
  collectCustomTablePhysicalTiles,
  encodeRiverMpsz,
  encodeTableUrl,
  encodeTilesMpsz,
  formatTableTextCard,
  parseRiverMpsz,
  parseTableImportText,
  parseTilesMpsz,
  roundStateToCustomTableSpec,
} from '../engine/tableUrl';
import {
  calledMeldToTiles,
  kindToMpsz,
  RULES_PRESETS,
  sortTiles,
  type CalledMeld,
  type CallFrom,
  type CustomTableSpec4p,
  type RulePreset,
  type RoundState4p,
  type Tile,
  type Wind,
} from '../engine/types';
import type { AppSettings } from '../storage/db';
import { TileView } from '../components/TileView';
import type { BranchedRoundLaunch, LiveTableScenario } from './Table4pView';

export interface TableEditorInitialContext {
  round: RoundState4p;
  humanSeat: number;
  sourceLabel?: string;
  /** Present when opened from an active `vs. COM` match so previous rounds stay attached on resume. */
  liveScenario?: LiveTableScenario | null;
}

interface TablePositionEditorProps {
  settings: AppSettings;
  initialContext?: TableEditorInitialContext | null;
  onLaunchTable: (launch: Omit<BranchedRoundLaunch, 'nonce'>) => void;
  onNotify: (msg: string) => void;
}

type TableEditTarget =
  | { kind: 'dora' }
  | { kind: 'hand'; seat: number }
  | { kind: 'river'; seat: number }
  | { kind: 'melds'; seat: number };

type RiverClickMode = 'remove' | 'riichi' | 'called';
type MeldBuilderKind = 'chi' | 'pon' | 'daiminkan' | 'ankan' | 'kakan';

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

const WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

function seatWindFor(seat: number, dealer: number, playerCount: number): Wind {
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + playerCount - (dealer % playerCount)) % playerCount];
}

function makeDefaultTableSpec(sanma: boolean, basePreset: RulePreset): CustomTableSpec4p {
  const presetRules =
    basePreset !== 'custom' ? RULES_PRESETS[basePreset] : RULES_PRESETS.mahjong_soul;
  const startPts = sanma ? 35_000 : 25_000;
  const hand = sanma
    ? (parseTilesMpsz('11m406p235678s114z') ?? [])
    : (parseTilesMpsz('234m406p235678s11z') ?? []);
  return {
    rules: { ...presetRules, sanma, sanma_kita: sanma, mode: 'normal' },
    round_wind: 'east',
    kyoku: 0,
    honba: 0,
    riichi_sticks: 0,
    active_seat: 0,
    dora_indicators: [{ kind: 14, is_red: false }],
    seats: [
      { hand, melds: [], river: [], kita_count: 0, score: startPts },
      { hand: null, melds: [], river: [], kita_count: 0, score: startPts },
      { hand: null, melds: [], river: [], kita_count: 0, score: startPts },
      { hand: null, melds: [], river: [], kita_count: 0, score: sanma ? 0 : startPts },
    ],
    call_window_discarder: null,
  };
}

function isFiveKind(kind: number): boolean {
  return kind === 4 || kind === 13 || kind === 22;
}

export const TablePositionEditor: React.FC<TablePositionEditorProps> = ({
  settings,
  initialContext = null,
  onLaunchTable,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';

  const [preservedLive, setPreservedLive] = useState<LiveTableScenario | null>(
    () => initialContext?.liveScenario ?? null,
  );
  const [preset, setPreset] = useState<RulePreset>(
    () => initialContext?.round.rules.preset ?? settings.rules.preset,
  );
  const [spec, setSpec] = useState<CustomTableSpec4p>(() =>
    initialContext
      ? roundStateToCustomTableSpec(initialContext.round, initialContext.humanSeat, false)
      : makeDefaultTableSpec(Boolean(settings.rules.sanma), settings.rules.preset),
  );
  const [target, setTarget] = useState<TableEditTarget>(() => ({
    kind: 'hand',
    seat: initialContext
      ? initialContext.humanSeat % (initialContext.round.rules.sanma ? 3 : 4)
      : 0,
  }));
  const [riverClickMode, setRiverClickMode] = useState<RiverClickMode>('remove');
  const [meldKind, setMeldKind] = useState<MeldBuilderKind>('pon');
  const [meldFrom, setMeldFrom] = useState<CallFrom>('kamicha');
  const [meldUseRed, setMeldUseRed] = useState<boolean>(false);
  const [mpszInput, setMpszInput] = useState<string>('');
  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [importText, setImportText] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [rollingScores, setRollingScores] = useState<boolean>(false);

  const isSanma = Boolean(spec.rules.sanma);
  const n = isSanma ? 3 : 4;
  const activeSeat = spec.active_seat % n;
  const startPts = isSanma ? 35_000 : 25_000;
  const expectedTotal = n * startPts;

  const accounting = useMemo(() => collectCustomTablePhysicalTiles(spec), [spec]);

  const activeSum =
    spec.seats.slice(0, n).reduce((acc, st) => acc + st.score, 0) + spec.riichi_sticks * 1_000;
  const scoreDiff = activeSum - expectedTotal;

  const expectedHandLenFor = (seatIdx: number): number => {
    const meldsLen = spec.seats[seatIdx]?.melds.length ?? 0;
    const isTurnSeat = spec.call_window_discarder === null && seatIdx === activeSeat;
    return Math.max(1, (isTurnSeat ? 14 : 13) - 3 * meldsLen);
  };

  const validationError = useMemo(() => {
    if (spec.dora_indicators.length < 1 || spec.dora_indicators.length > 5) {
      return t('mahjong:editor_err_dora_count');
    }
    for (let k = 0; k < 34; k += 1) {
      if (isSanma && k >= 1 && k <= 7 && accounting.counts[k] > 0) {
        return t('mahjong:editor_err_sanma_tile');
      }
      if (accounting.counts[k] > 4) {
        return t('mahjong:editor_err_too_many_copies', { tile: kindToMpsz(k, false) });
      }
    }
    const humanSeatSpec = spec.seats[activeSeat];
    const reqHuman = expectedHandLenFor(activeSeat);
    if (!humanSeatSpec?.hand || humanSeatSpec.hand.length !== reqHuman) {
      return t('mahjong:table_editor_err_hand_size', {
        current: humanSeatSpec?.hand?.length ?? 0,
        expected: reqHuman,
      });
    }
    for (let s = 0; s < n; s += 1) {
      const st = spec.seats[s];
      if (st?.hand) {
        const exp = expectedHandLenFor(s);
        if (st.hand.length !== exp) {
          return t('mahjong:table_editor_err_seat_hand_size', {
            seat: s + 1,
            current: st.hand.length,
            expected: exp,
          });
        }
      }
    }
    if (accounting.liveTilesRemaining < 0) {
      return t('mahjong:table_editor_err_wall_overflow');
    }
    if (spec.call_window_discarder !== null) {
      const disc = spec.call_window_discarder % n;
      const lastRt = spec.seats[disc]?.river[spec.seats[disc].river.length - 1];
      if (!lastRt || lastRt.was_called) {
        return t('mahjong:table_editor_err_call_river');
      }
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `expectedHandLenFor` reads `spec` directly
  }, [accounting.counts, accounting.liveTilesRemaining, activeSeat, isSanma, n, spec, t]);

  const handleToggleSanma = (nextSanma: boolean) => {
    if (nextSanma === isSanma) return;
    setPreservedLive(null);
    setSpec(makeDefaultTableSpec(nextSanma, preset));
    setTarget({ kind: 'hand', seat: 0 });
    if (nextSanma && meldKind === 'chi') {
      setMeldKind('pon');
    }
  };

  const handleSelectPreset = (nextPreset: RulePreset) => {
    setPreset(nextPreset);
    if (nextPreset === 'custom') return;
    setSpec((cur) => ({
      ...cur,
      rules: {
        ...RULES_PRESETS[nextPreset],
        sanma: cur.rules.sanma,
        sanma_kita: cur.rules.sanma,
        mode: 'normal',
      },
    }));
  };

  const handleResetBlank = () => {
    setPreservedLive(null);
    setSpec(makeDefaultTableSpec(isSanma, preset));
    setTarget({ kind: 'hand', seat: 0 });
    onNotify(t('mahjong:table_editor_reset_toast'));
  };

  const handlePaletteClick = (tile: Tile) => {
    if (isSanma && tile.kind >= 1 && tile.kind <= 7) return;

    if (target.kind === 'dora') {
      if (spec.dora_indicators.length >= 5) return;
      if (accounting.counts[tile.kind] >= 4) return;
      setSpec((cur) => ({ ...cur, dora_indicators: [...cur.dora_indicators, tile] }));
      return;
    }

    if (target.kind === 'hand') {
      const s = target.seat % n;
      const maxLen = expectedHandLenFor(s);
      const curHand = spec.seats[s]?.hand ?? [];
      if (curHand.length >= maxLen) return;
      if (accounting.counts[tile.kind] >= 4) return;
      setSpec((cur) => {
        const seats = cur.seats.map((st, idx) =>
          idx === s ? { ...st, hand: [...(st.hand ?? []), tile] } : st,
        );
        return { ...cur, seats };
      });
      return;
    }

    if (target.kind === 'river') {
      const s = target.seat % n;
      if (accounting.counts[tile.kind] >= 4) return;
      setSpec((cur) => {
        const seats = cur.seats.map((st, idx) =>
          idx === s
            ? {
                ...st,
                river: [
                  ...st.river,
                  { tile, is_tedashi: true, is_riichi: false, was_called: false },
                ],
              }
            : st,
        );
        return { ...cur, seats };
      });
      return;
    }

    if (target.kind === 'melds') {
      const s = target.seat % n;
      const st = spec.seats[s];
      if (!st || st.melds.length >= 4) return;
      let newMeld: CalledMeld | null = null;

      if (meldKind === 'chi') {
        if (isSanma || tile.kind >= 27) {
          onNotify(t('mahjong:table_editor_err_chi_suit'));
          return;
        }
        const suitBase = Math.floor(tile.kind / 9) * 9;
        const rank = tile.kind % 9;
        const startRank = Math.min(6, rank);
        const start = suitBase + startRank;
        let redMask = 0;
        for (let i = 0; i < 3; i += 1) {
          const k = start + i;
          if (accounting.counts[k] >= 4) {
            onNotify(t('mahjong:editor_err_too_many_copies', { tile: kindToMpsz(k, false) }));
            return;
          }
          if (isFiveKind(k) && (meldUseRed || tile.is_red)) {
            const bit = k === 4 ? 1 : k === 13 ? 2 : 4;
            if ((accounting.redMask & bit) === 0) {
              redMask |= 1 << i;
            }
          }
        }
        const calledIdx = Math.max(0, Math.min(2, tile.kind - start));
        newMeld = {
          kind: 'chi',
          start,
          called_tile: { kind: start + calledIdx, is_red: (redMask & (1 << calledIdx)) !== 0 },
          red_mask: redMask,
        };
      } else {
        const needed = meldKind === 'pon' ? 3 : 4;
        if (accounting.counts[tile.kind] + needed > 4) {
          onNotify(t('mahjong:editor_err_too_many_copies', { tile: kindToMpsz(tile.kind, false) }));
          return;
        }
        const redBit = tile.kind === 4 ? 1 : tile.kind === 13 ? 2 : tile.kind === 22 ? 4 : 0;
        const canRed =
          isFiveKind(tile.kind) &&
          (meldUseRed || tile.is_red) &&
          (accounting.redMask & redBit) === 0;
        const redCount = canRed ? 1 : 0;
        const from: CallFrom = meldFrom === 'self_seat' ? 'kamicha' : meldFrom;
        if (meldKind === 'pon') {
          newMeld = { kind: 'pon', tile: tile.kind, from, red_count: redCount };
        } else if (meldKind === 'daiminkan') {
          newMeld = { kind: 'daiminkan', tile: tile.kind, from, red_count: redCount };
        } else if (meldKind === 'kakan') {
          newMeld = { kind: 'kakan', tile: tile.kind, from, red_count: redCount };
        } else {
          newMeld = { kind: 'ankan', tile: tile.kind, red_count: redCount };
        }
      }

      if (!newMeld) return;
      setSpec((cur) => {
        const seats = cur.seats.map((seatObj, idx) => {
          if (idx !== s) return seatObj;
          const nextMelds = [...seatObj.melds, newMeld!];
          const maxHand = Math.max(
            1,
            (cur.call_window_discarder === null && s === cur.active_seat % n ? 14 : 13) -
              3 * nextMelds.length,
          );
          const trimmedHand = seatObj.hand ? seatObj.hand.slice(0, maxHand) : null;
          return { ...seatObj, melds: nextMelds, hand: trimmedHand };
        });
        return { ...cur, seats };
      });
    }
  };

  const handleRiverTileClick = (seatIdx: number, tileIdx: number) => {
    setTarget({ kind: 'river', seat: seatIdx });
    setSpec((cur) => {
      const seats = cur.seats.map((st, idx) => {
        if (idx !== seatIdx) return st;
        if (riverClickMode === 'remove') {
          return { ...st, river: st.river.filter((_, ri) => ri !== tileIdx) };
        }
        if (riverClickMode === 'riichi') {
          const already = st.river[tileIdx]?.is_riichi;
          return {
            ...st,
            river: st.river.map((rt, ri) => ({
              ...rt,
              is_riichi: ri === tileIdx ? !already : false,
            })),
          };
        }
        // Toggle called ghost marker
        return {
          ...st,
          river: st.river.map((rt, ri) =>
            ri === tileIdx ? { ...rt, was_called: !rt.was_called } : rt,
          ),
        };
      });
      return { ...cur, seats };
    });
  };

  const handleApplyMpszToTarget = () => {
    const raw = mpszInput.trim();
    if (!raw) return;
    if (target.kind === 'dora') {
      const parsed = parseTilesMpsz(raw);
      if (!parsed || parsed.length < 1 || parsed.length > 5) {
        onNotify(t('mahjong:editor_err_dora_count'));
        return;
      }
      setSpec((cur) => ({ ...cur, dora_indicators: parsed }));
      setMpszInput('');
      return;
    }
    if (target.kind === 'hand') {
      const parsed = parseTilesMpsz(raw);
      if (!parsed) {
        onNotify(t('mahjong:editor_err_invalid_tile'));
        return;
      }
      const s = target.seat % n;
      const maxLen = expectedHandLenFor(s);
      setSpec((cur) => ({
        ...cur,
        seats: cur.seats.map((st, idx) =>
          idx === s ? { ...st, hand: parsed.slice(0, maxLen) } : st,
        ),
      }));
      setMpszInput('');
      return;
    }
    if (target.kind === 'river') {
      const parsed = parseRiverMpsz(raw);
      if (!parsed) {
        onNotify(t('mahjong:editor_err_invalid_tile'));
        return;
      }
      const s = target.seat % n;
      setSpec((cur) => ({
        ...cur,
        seats: cur.seats.map((st, idx) => (idx === s ? { ...st, river: parsed } : st)),
      }));
      setMpszInput('');
    }
  };

  const handleImportTable = () => {
    const parsed = parseTableImportText(importText, spec.rules);
    if (!parsed) {
      onNotify(t('mahjong:table_editor_import_err'));
      return;
    }
    setPreservedLive(null);
    setSpec(parsed.spec);
    if (parsed.preset) setPreset(parsed.preset);
    setTarget({ kind: 'hand', seat: parsed.spec.active_seat });
    setImportOpen(false);
    setImportText('');
    onNotify(t('mahjong:table_editor_import_ok'));
  };

  const handleShareUrl = async (quiz: boolean) => {
    if (validationError) {
      onNotify(validationError);
      return;
    }
    const url = encodeTableUrl({ spec, preset, quiz });
    try {
      await navigator.clipboard.writeText(url);
      onNotify(quiz ? t('common:copied_quiz_toast') : t('common:copied_position_toast'));
    } catch {
      onNotify(url);
    }
  };

  const handleCopyTextCard = async () => {
    const card = formatTableTextCard(spec);
    try {
      await navigator.clipboard.writeText(card);
      onNotify(t('mahjong:table_editor_card_copied'));
    } catch {
      onNotify(card);
    }
  };

  const handleRollPlausibleScores = async () => {
    setRollingScores(true);
    try {
      const targetWind: Wind = spec.round_wind;
      const targetKyoku =
        spec.round_wind === 'east' && spec.kyoku === 0 ? Math.min(n - 1, 1) : spec.kyoku % n;
      const sim = await engine.simulatePrecedingRounds({
        round_wind: targetWind,
        kyoku: targetKyoku,
        rules: spec.rules,
        seed: Math.floor(Math.random() * 1_000_000_000) + 1,
      });
      setSpec((cur) => ({
        ...cur,
        honba: sim.honba,
        riichi_sticks: sim.riichi_sticks,
        seats: cur.seats.map((st, idx) => ({ ...st, score: sim.scores[idx] ?? st.score })),
      }));
    } finally {
      setRollingScores(false);
    }
  };

  const handleLaunch = async (quizMode: boolean) => {
    if (validationError) {
      onNotify(validationError);
      return;
    }
    setSubmitting(true);
    try {
      const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
      const builtRound = await engine.buildCustomTableRound({ spec, seed });
      const canPreserve =
        !quizMode &&
        preservedLive &&
        Boolean(preservedLive.matchState.rules.sanma) === Boolean(spec.rules.sanma);
      onLaunchTable({
        round: builtRound,
        humanSeat: activeSeat,
        label: quizMode
          ? t('mahjong:table_editor_quiz_badge')
          : canPreserve
            ? t('mahjong:table_editor_resumed_badge')
            : t('mahjong:table_editor_custom_badge'),
        quizMode,
        ...(canPreserve && preservedLive
          ? {
              preserveMatchState: preservedLive.matchState,
              preserveCompletedKyokus: preservedLive.completedKyokus,
              preserveGameId: preservedLive.gameId,
              preserveCreatedAt: preservedLive.createdAt,
            }
          : {}),
      });
    } catch (err) {
      onNotify(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const seatOrder = useMemo(() => {
    const shimo = (activeSeat + 1) % n;
    const toimen = isSanma ? null : (activeSeat + 2) % 4;
    const kami = isSanma ? (activeSeat + 2) % 3 : (activeSeat + 3) % 4;
    return { shimo, toimen, kami };
  }, [activeSeat, isSanma, n]);

  const isTarget = (check: TableEditTarget): boolean => {
    if (target.kind !== check.kind) return false;
    if (target.kind === 'dora') return true;
    return 'seat' in check && target.seat === check.seat;
  };

  const renderSeatPocket = (seatIdx: number, posLabel: string, isHumanSeat: boolean) => {
    const st = spec.seats[seatIdx];
    const sw = seatWindFor(seatIdx, spec.kyoku, n);
    const riverActive = isTarget({ kind: 'river', seat: seatIdx });
    const meldsActive = isTarget({ kind: 'melds', seat: seatIdx });
    const handActive = isTarget({ kind: 'hand', seat: seatIdx });
    const expHand = expectedHandLenFor(seatIdx);

    return (
      <div
        className={`space-y-2 rounded-xl border p-2.5 transition ${
          isHumanSeat ? 'border-emerald-400/50 bg-black/30' : 'border-white/15 bg-black/25'
        }`}
      >
        {/* Seat Header: Wind + Role + Score + Balance Shortcut */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
          <div className="flex items-center gap-1.5">
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                seatIdx === spec.kyoku % n
                  ? 'bg-rose-500/80 text-white'
                  : 'bg-white/12 text-slate-100'
              }`}
            >
              {t(WIND_KEYS[sw])}
            </span>
            <span className="font-bold text-white">{posLabel}</span>
            {isSanma && (
              <span className="inline-flex items-center gap-1 rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-bold text-cyan-100">
                <span>{t('mahjong:action_kita')}:</span>
                <button
                  type="button"
                  onClick={() =>
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === seatIdx ? { ...s, kita_count: Math.max(0, s.kita_count - 1) } : s,
                      ),
                    }))
                  }
                  className="cursor-pointer rounded bg-black/30 px-1 hover:bg-black/50"
                >
                  -
                </button>
                <span className="tabular-nums">{st.kita_count}</span>
                <button
                  type="button"
                  onClick={() =>
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === seatIdx ? { ...s, kita_count: Math.min(4, s.kita_count + 1) } : s,
                      ),
                    }))
                  }
                  className="cursor-pointer rounded bg-black/30 px-1 hover:bg-black/50"
                >
                  +
                </button>
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <input
              type="number"
              step={100}
              aria-label={`${posLabel} score`}
              value={st.score}
              onChange={(e) => {
                const v = Math.trunc(Number(e.target.value) || 0);
                setSpec((cur) => ({
                  ...cur,
                  seats: cur.seats.map((s, i) => (i === seatIdx ? { ...s, score: v } : s)),
                }));
              }}
              className="w-20 rounded border border-white/20 bg-black/40 px-1.5 py-0.5 text-right font-mono text-xs font-bold text-white tabular-nums outline-none focus:border-emerald-400"
            />
            {scoreDiff !== 0 && (
              <button
                type="button"
                title={t('mahjong:table_editor_fill_diff_tip')}
                onClick={() =>
                  setSpec((cur) => ({
                    ...cur,
                    seats: cur.seats.map((s, i) =>
                      i === seatIdx ? { ...s, score: s.score - scoreDiff } : s,
                    ),
                  }))
                }
                className="cursor-pointer rounded border border-amber-300/45 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-100 hover:bg-amber-500/35"
              >
                {t('mahjong:table_editor_fill_diff')}
              </button>
            )}
          </div>
        </div>

        {/* Clickable Melds Zone */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setTarget({ kind: 'melds', seat: seatIdx })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setTarget({ kind: 'melds', seat: seatIdx });
            }
          }}
          className={`cursor-pointer rounded-lg border px-2 py-1.5 transition ${
            meldsActive
              ? 'border-amber-300 bg-amber-500/15 ring-1 ring-amber-300/70'
              : 'border-white/10 bg-black/20 hover:border-white/25'
          }`}
        >
          <div className="mb-1 flex items-center justify-between text-[10px]">
            <span className="font-semibold text-slate-200/80">
              {t('mahjong:table_editor_melds_zone', { count: st.melds.length })}
            </span>
            {st.melds.length > 0 && (
              <span className="opacity-65">{t('mahjong:table_editor_click_remove')}</span>
            )}
          </div>
          {st.melds.length === 0 ? (
            <div className="text-[11px] opacity-50">{t('mahjong:table_editor_no_melds')}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5" dir="ltr">
              {st.melds.map((m, mi) => (
                <button
                  key={mi}
                  type="button"
                  title={t('mahjong:table_editor_click_remove')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setTarget({ kind: 'melds', seat: seatIdx });
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === seatIdx ? { ...s, melds: s.melds.filter((_, j) => j !== mi) } : s,
                      ),
                    }));
                  }}
                  className="inline-flex cursor-pointer items-center gap-0.5 rounded border border-white/15 bg-black/35 p-0.5 hover:border-rose-400/70"
                >
                  {calledMeldToTiles(m).map((mt, ti) => (
                    <TileView
                      key={ti}
                      tile={mt}
                      size="sm"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  ))}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Clickable River Zone */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setTarget({ kind: 'river', seat: seatIdx })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setTarget({ kind: 'river', seat: seatIdx });
            }
          }}
          className={`cursor-pointer rounded-lg border px-2 py-1.5 transition ${
            riverActive
              ? 'border-amber-300 bg-amber-500/15 ring-1 ring-amber-300/70'
              : 'border-white/10 bg-black/20 hover:border-white/25'
          }`}
        >
          <div className="mb-1 flex items-center justify-between text-[10px]">
            <span className="font-semibold text-slate-200/80">
              {t('mahjong:table_editor_river_zone', { count: st.river.length })}
            </span>
            {st.river.length > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSpec((cur) => ({
                    ...cur,
                    seats: cur.seats.map((s, i) => (i === seatIdx ? { ...s, river: [] } : s)),
                  }));
                }}
                className="cursor-pointer text-rose-200/80 hover:text-rose-100"
              >
                {t('common:btn_clear')}
              </button>
            )}
          </div>
          {st.river.length === 0 ? (
            <div className="text-[11px] opacity-50">{t('mahjong:table_editor_empty_river')}</div>
          ) : (
            <div className="flex flex-wrap gap-0.5" dir="ltr">
              {st.river.map((rt, ri) => (
                <button
                  key={ri}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRiverTileClick(seatIdx, ri);
                  }}
                  className={`relative cursor-pointer rounded transition hover:scale-105 ${
                    rt.is_riichi ? 'ring-2 ring-rose-400' : ''
                  } ${rt.was_called ? 'opacity-45' : ''}`}
                >
                  <TileView
                    tile={rt.tile}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                  {rt.is_riichi && (
                    <span className="absolute -top-1.5 right-0 rounded bg-rose-500 px-0.5 text-[8px] font-black text-white">
                      R
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Optional Explicit Opponent Hand Toggle */}
        {!isHumanSeat && (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="opacity-75">
              {st.hand
                ? t('mahjong:table_editor_opp_hand_pinned', {
                    count: st.hand.length,
                    expected: expHand,
                  })
                : t('mahjong:table_editor_opp_hand_auto')}
            </span>
            <button
              type="button"
              onClick={() => {
                if (st.hand) {
                  setSpec((cur) => ({
                    ...cur,
                    seats: cur.seats.map((s, i) => (i === seatIdx ? { ...s, hand: null } : s)),
                  }));
                  if (handActive) setTarget({ kind: 'hand', seat: activeSeat });
                } else {
                  setSpec((cur) => ({
                    ...cur,
                    seats: cur.seats.map((s, i) => (i === seatIdx ? { ...s, hand: [] } : s)),
                  }));
                  setTarget({ kind: 'hand', seat: seatIdx });
                }
              }}
              className="cursor-pointer rounded border border-white/15 bg-white/8 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-white/15"
            >
              {st.hand
                ? t('mahjong:table_editor_use_auto_hand')
                : t('mahjong:table_editor_pin_opp_hand')}
            </button>
          </div>
        )}

        {!isHumanSeat && st.hand && (
          <div
            role="button"
            tabIndex={0}
            onClick={() => setTarget({ kind: 'hand', seat: seatIdx })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setTarget({ kind: 'hand', seat: seatIdx });
              }
            }}
            className={`cursor-pointer rounded-lg border px-2 py-1.5 ${
              handActive
                ? 'border-amber-300 bg-amber-500/15 ring-1 ring-amber-300/70'
                : 'border-white/10 bg-black/20'
            }`}
          >
            <div className="flex flex-wrap gap-0.5" dir="ltr">
              {st.hand.map((ht, hi) => (
                <button
                  key={hi}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setTarget({ kind: 'hand', seat: seatIdx });
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === seatIdx
                          ? { ...s, hand: (s.hand ?? []).filter((_, j) => j !== hi) }
                          : s,
                      ),
                    }));
                  }}
                  className="cursor-pointer"
                >
                  <TileView
                    tile={ht}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  const humanSeatObj = spec.seats[activeSeat];
  const humanHand = humanSeatObj?.hand ?? [];
  const expectedHumanHand = expectedHandLenFor(activeSeat);

  const activeTargetLabel = useMemo(() => {
    if (target.kind === 'dora') {
      return `${t('mahjong:dora_indicator')} (${spec.dora_indicators.length}/5)`;
    }
    const s = target.seat % n;
    const sw = t(WIND_KEYS[seatWindFor(s, spec.kyoku, n)]);
    const seatTag =
      s === activeSeat ? `${t('mahjong:table4p_you')} (${sw})` : `${sw} (Seat ${s + 1})`;
    if (target.kind === 'hand') {
      const len = spec.seats[s]?.hand?.length ?? 0;
      return `${seatTag} — ${t('mahjong:editor_target_hand')} (${len}/${expectedHandLenFor(s)})`;
    }
    if (target.kind === 'river') {
      return `${seatTag} — ${t('mahjong:table_editor_river_short')}`;
    }
    return `${seatTag} — ${t('mahjong:table_editor_melds_short')}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `expectedHandLenFor` reads `spec` directly
  }, [activeSeat, n, spec, t, target]);

  return (
    <div className="space-y-4">
      {/* Top Toolbar: 4P/3P, Preset, Decision Mode, Import/Export, Share URL / Quiz URL */}
      <div className="futari-panel flex flex-wrap items-center justify-between gap-2 p-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div
            className={`inline-flex h-7 items-stretch overflow-hidden rounded-lg border p-0.5 ${
              isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
            }`}
          >
            <button
              type="button"
              aria-pressed={!isSanma}
              onClick={() => handleToggleSanma(false)}
              className={`inline-flex cursor-pointer items-center rounded-md px-2 text-xs font-extrabold leading-none ${
                !isSanma
                  ? 'bg-emerald-400 text-slate-950 shadow-sm'
                  : isLight
                    ? 'text-slate-700 hover:bg-slate-900/10'
                    : 'text-slate-200/80 hover:bg-white/10'
              }`}
            >
              {t('mahjong:mode_4p_short')}
            </button>
            <button
              type="button"
              aria-pressed={isSanma}
              onClick={() => handleToggleSanma(true)}
              className={`inline-flex cursor-pointer items-center rounded-md px-2 text-xs font-extrabold leading-none ${
                isSanma
                  ? 'bg-amber-400 text-slate-950 shadow-sm'
                  : isLight
                    ? 'text-slate-700 hover:bg-slate-900/10'
                    : 'text-slate-200/80 hover:bg-white/10'
              }`}
            >
              {t('mahjong:mode_3p_short')}
            </button>
          </div>

          <select
            aria-label={t('mahjong:settings_preset_label')}
            value={preset}
            onChange={(e) => handleSelectPreset(e.target.value as RulePreset)}
            className="futari-select h-7 py-0 text-xs"
          >
            <option value="mahjong_soul">{t('mahjong:preset_mahjong_soul')}</option>
            <option value="tenhou">{t('mahjong:preset_tenhou')}</option>
          </select>

          <select
            aria-label={t('mahjong:table_editor_decision_mode')}
            value={
              spec.call_window_discarder === null ? 'turn' : String(spec.call_window_discarder)
            }
            onChange={(e) => {
              const val = e.target.value;
              setSpec((cur) => {
                const nextDisc = val === 'turn' ? null : Number(val) % n;
                const nextMax = Math.max(
                  1,
                  (nextDisc === null ? 14 : 13) - 3 * (cur.seats[activeSeat]?.melds.length ?? 0),
                );
                return {
                  ...cur,
                  call_window_discarder: nextDisc,
                  seats: cur.seats.map((s, i) =>
                    i === activeSeat && s.hand ? { ...s, hand: s.hand.slice(0, nextMax) } : s,
                  ),
                };
              });
            }}
            className="futari-select h-7 py-0 text-xs"
          >
            <option value="turn">{t('mahjong:table_editor_mode_turn')}</option>
            {Array.from({ length: n }, (_, s) =>
              s !== activeSeat ? (
                <option key={s} value={String(s)}>
                  {t('mahjong:table_editor_mode_call', {
                    wind: t(WIND_KEYS[seatWindFor(s, spec.kyoku, n)]),
                  })}
                </option>
              ) : null,
            )}
          </select>

          {preservedLive && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                isLight
                  ? 'border-emerald-600/40 bg-emerald-100 text-emerald-900'
                  : 'border-emerald-400/45 bg-emerald-500/20 text-emerald-200'
              }`}
            >
              {t('mahjong:table_editor_preserving_match', {
                rounds: preservedLive.completedKyokus.length,
              })}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setImportOpen((v) => !v)}
            className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
            <span>{t('mahjong:table_editor_import_btn')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyTextCard()}
            className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs"
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{t('mahjong:table_editor_copy_card')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleShareUrl(false)}
            className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs"
          >
            <Link2 className="h-3.5 w-3.5" />
            <span>{t('common:btn_share_position')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleShareUrl(true)}
            className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs"
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>{t('common:btn_share_quiz')}</span>
          </button>
          <button
            type="button"
            onClick={handleResetBlank}
            className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t('mahjong:table_editor_reset')}</span>
          </button>
        </div>
      </div>

      {/* Collapsible Bulk Import Box (#t4=... URL, JSON, or Table Text Card) */}
      {importOpen && (
        <div className="futari-panel space-y-2 p-3">
          <div className="text-xs font-semibold opacity-80">
            {t('mahjong:table_editor_import_help')}
          </div>
          <textarea
            rows={4}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={t('mahjong:table_editor_import_placeholder')}
            className="futari-input w-full font-mono text-xs"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setImportOpen(false)}
              className="futari-btn-secondary px-2.5 py-1 text-xs"
            >
              {t('common:btn_cancel')}
            </button>
            <button
              type="button"
              onClick={handleImportTable}
              className="futari-btn-primary px-3 py-1 text-xs font-bold"
            >
              {t('mahjong:table_editor_import_apply')}
            </button>
          </div>
        </div>
      )}

      {/* Main Spatial 7/5 Grid: Left = Spatial Felt Table, Right = Focused Input Dock */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12 xl:items-start">
        <div className="futari-table space-y-3 rounded-2xl border border-white/15 p-3 sm:p-4 shadow-2xl xl:col-span-7">
          {/* Round Wind, Kyoku, Honba, Sticks, Your Seat, Live Wall Count, Dora */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <select
                aria-label={t('mahjong:rule_round_wind')}
                value={spec.round_wind}
                onChange={(e) => setSpec((cur) => ({ ...cur, round_wind: e.target.value as Wind }))}
                className="rounded-lg border border-white/20 bg-black/35 px-2 py-1 text-xs font-bold text-white"
              >
                <option value="east" className="text-slate-900">
                  {t('mahjong:wind_east')}
                </option>
                <option value="south" className="text-slate-900">
                  {t('mahjong:wind_south')}
                </option>
              </select>
              <select
                aria-label={t('mahjong:table4p_kyoku_label')}
                value={spec.kyoku % n}
                onChange={(e) => setSpec((cur) => ({ ...cur, kyoku: Number(e.target.value) }))}
                className="rounded-lg border border-white/20 bg-black/35 px-2 py-1 text-xs font-bold text-white"
              >
                {Array.from({ length: n }, (_, i) => (
                  <option key={i} value={i} className="text-slate-900">
                    {t('mahjong:table4p_kyoku_n', { n: i + 1 })}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/30 px-2 py-1 text-[11px]">
                <span className="opacity-75">{t('mahjong:table4p_honba_label')}:</span>
                <input
                  type="number"
                  min={0}
                  max={15}
                  value={spec.honba}
                  onChange={(e) =>
                    setSpec((cur) => ({
                      ...cur,
                      honba: Math.max(0, Math.min(15, Number(e.target.value) || 0)),
                    }))
                  }
                  className="w-9 bg-transparent text-center font-mono font-bold text-white outline-none"
                />
              </label>
              <label className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/30 px-2 py-1 text-[11px]">
                <span className="opacity-75">{t('mahjong:table4p_sticks_label')}:</span>
                <input
                  type="number"
                  min={0}
                  max={15}
                  value={spec.riichi_sticks}
                  onChange={(e) =>
                    setSpec((cur) => ({
                      ...cur,
                      riichi_sticks: Math.max(0, Math.min(15, Number(e.target.value) || 0)),
                    }))
                  }
                  className="w-9 bg-transparent text-center font-mono font-bold text-white outline-none"
                />
              </label>
              <select
                aria-label={t('mahjong:rule_seat_wind')}
                value={activeSeat}
                onChange={(e) => {
                  const nextSeat = Number(e.target.value) % n;
                  setSpec((cur) => {
                    const prevSeat = cur.active_seat % n;
                    const prevHand = cur.seats[prevSeat]?.hand ?? [];
                    const seats = cur.seats.map((s, idx) => {
                      if (idx === nextSeat) return { ...s, hand: s.hand ?? prevHand };
                      if (idx === prevSeat) return { ...s, hand: null };
                      return s;
                    });
                    return {
                      ...cur,
                      active_seat: nextSeat,
                      call_window_discarder:
                        cur.call_window_discarder === nextSeat ? null : cur.call_window_discarder,
                      seats,
                    };
                  });
                  setTarget({ kind: 'hand', seat: nextSeat });
                }}
                className="rounded-lg border border-white/20 bg-black/35 px-2 py-1 text-xs font-bold text-white"
              >
                {Array.from({ length: n }, (_, s) => (
                  <option key={s} value={s} className="text-slate-900">
                    {t('mahjong:table_editor_you_wind', {
                      wind: t(WIND_KEYS[seatWindFor(s, spec.kyoku, n)]),
                    })}
                  </option>
                ))}
              </select>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-bold tabular-nums ${
                  accounting.liveTilesRemaining >= 0
                    ? 'border-white/15 bg-black/25 text-slate-100'
                    : 'border-rose-400/70 bg-rose-500/30 text-rose-100'
                }`}
              >
                {t('mahjong:table4p_live_left', { count: accounting.liveTilesRemaining })}
              </span>
            </div>

            {/* Clickable Dora Indicator Pocket */}
            <div
              role="button"
              tabIndex={0}
              onClick={() => setTarget({ kind: 'dora' })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setTarget({ kind: 'dora' });
                }
              }}
              className={`flex cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1 transition ${
                isTarget({ kind: 'dora' })
                  ? 'border-amber-300 bg-amber-500/20 ring-1 ring-amber-300/70'
                  : 'border-white/15 bg-black/30 hover:border-white/30'
              }`}
              dir="ltr"
            >
              <span className="text-[11px] font-semibold opacity-80">
                {t('mahjong:dora_indicator')}:
              </span>
              <div className="flex items-center gap-0.5">
                {spec.dora_indicators.map((dt, di) => (
                  <button
                    key={di}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setTarget({ kind: 'dora' });
                      if (spec.dora_indicators.length <= 1) return;
                      setSpec((cur) => ({
                        ...cur,
                        dora_indicators: cur.dora_indicators.filter((_, j) => j !== di),
                      }));
                    }}
                    className="cursor-pointer"
                  >
                    <TileView
                      tile={dt}
                      size="sm"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Opponent Pockets: Toimen centered above Kamicha | Shimocha */}
          {seatOrder.toimen !== null && (
            <div className="mx-auto max-w-xl">
              {renderSeatPocket(seatOrder.toimen, t('mahjong:seat_toimen'), false)}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {renderSeatPocket(seatOrder.kami, t('mahjong:seat_kamicha'), false)}
            {renderSeatPocket(seatOrder.shimo, t('mahjong:seat_shimocha'), false)}
          </div>

          {/* Your Pocket (River, Melds, Score) */}
          {renderSeatPocket(activeSeat, t('mahjong:table4p_you'), true)}

          {/* Your Standing Hand Zone */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setTarget({ kind: 'hand', seat: activeSeat })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setTarget({ kind: 'hand', seat: activeSeat });
              }
            }}
            className={`cursor-pointer space-y-2 rounded-xl border p-3 transition ${
              isTarget({ kind: 'hand', seat: activeSeat })
                ? 'border-amber-300 bg-amber-500/15 ring-1 ring-amber-300/70'
                : 'border-white/15 bg-black/25 hover:border-white/30'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-white">
                {t('mahjong:editor_target_hand')} ({humanHand.length}/{expectedHumanHand})
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === activeSeat ? { ...s, hand: sortTiles(s.hand ?? []) } : s,
                      ),
                    }));
                  }}
                  className="cursor-pointer rounded bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-white/20"
                >
                  {t('mahjong:btn_sort')}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) => (i === activeSeat ? { ...s, hand: [] } : s)),
                    }));
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded bg-rose-500/25 px-2 py-0.5 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/40"
                >
                  <Trash2 className="h-3 w-3" />
                  {t('common:btn_clear')}
                </button>
              </div>
            </div>

            <div className="flex min-h-[3.5rem] flex-wrap items-end gap-1" dir="ltr">
              {humanHand.length === 0 ? (
                <span className="text-xs opacity-60">{t('mahjong:table_editor_empty_hand')}</span>
              ) : (
                humanHand.map((ht, hi) => (
                  <button
                    key={hi}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setTarget({ kind: 'hand', seat: activeSeat });
                      setSpec((cur) => ({
                        ...cur,
                        seats: cur.seats.map((s, i) =>
                          i === activeSeat
                            ? { ...s, hand: (s.hand ?? []).filter((_, j) => j !== hi) }
                            : s,
                        ),
                      }));
                    }}
                    className={`cursor-pointer transition hover:-translate-y-1 ${
                      hi === humanHand.length - 1 &&
                      spec.call_window_discarder === null &&
                      humanHand.length === expectedHumanHand
                        ? 'ms-2'
                        : ''
                    }`}
                  >
                    <TileView
                      tile={ht}
                      size="md"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  </button>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Right 5 Columns: Focused Tile Palette, Meld/River Modifiers, MPSZ Input & Launch */}
        <div className="futari-panel space-y-3 p-4 xl:col-span-5 xl:sticky xl:top-16">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide opacity-65">
                {t('mahjong:table_editor_active_target')}
              </div>
              <div className="text-sm font-bold text-amber-400">{activeTargetLabel}</div>
            </div>
            <button
              type="button"
              disabled={rollingScores}
              onClick={() => void handleRollPlausibleScores()}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            >
              <Dices className={`h-3.5 w-3.5 ${rollingScores ? 'animate-spin' : ''}`} />
              {t('mahjong:table4p_roll_plausible')}
            </button>
          </div>

          {/* Context-Specific Controls for River / Melds / MPSZ */}
          {target.kind === 'river' && (
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold opacity-75">
                  {t('mahjong:table_editor_river_click')}:
                </span>
                {(
                  [
                    { id: 'remove', label: t('mahjong:table_editor_click_remove_short') },
                    { id: 'riichi', label: t('mahjong:table_editor_click_riichi') },
                    { id: 'called', label: t('mahjong:table_editor_click_called') },
                  ] as { id: RiverClickMode; label: string }[]
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={riverClickMode === m.id}
                    onClick={() => setRiverClickMode(m.id)}
                    className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-bold transition ${
                      riverClickMode === m.id
                        ? 'bg-emerald-500 text-slate-950'
                        : isLight
                          ? 'bg-slate-200 text-slate-800 hover:bg-slate-300'
                          : 'bg-white/10 text-slate-200 hover:bg-white/15'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={mpszInput}
                  onChange={(e) => setMpszInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleApplyMpszToTarget();
                  }}
                  placeholder={
                    encodeRiverMpsz(spec.seats[target.seat % n]?.river ?? []) || '9m1s4z*2p'
                  }
                  className="futari-input flex-1 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={handleApplyMpszToTarget}
                  className="futari-btn-secondary px-2.5 py-1 text-xs font-semibold"
                >
                  {t('mahjong:btn_apply')}
                </button>
              </div>
            </div>
          )}

          {target.kind === 'melds' && (
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    ...(!isSanma ? [{ id: 'chi' as const, label: t('mahjong:action_chi') }] : []),
                    { id: 'pon' as const, label: t('mahjong:action_pon') },
                    { id: 'daiminkan' as const, label: t('mahjong:action_daiminkan') },
                    { id: 'ankan' as const, label: t('mahjong:ankan_badge') },
                    { id: 'kakan' as const, label: t('mahjong:action_kakan') },
                  ] as { id: MeldBuilderKind; label: string }[]
                ).map((mk) => (
                  <button
                    key={mk.id}
                    type="button"
                    aria-pressed={meldKind === mk.id}
                    onClick={() => setMeldKind(mk.id)}
                    className={`cursor-pointer rounded-md px-2 py-1 text-[11px] font-bold transition ${
                      meldKind === mk.id
                        ? 'bg-emerald-500 text-slate-950'
                        : isLight
                          ? 'bg-slate-200 text-slate-800 hover:bg-slate-300'
                          : 'bg-white/10 text-slate-200 hover:bg-white/15'
                    }`}
                  >
                    {mk.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px]">
                {meldKind !== 'ankan' && meldKind !== 'chi' && (
                  <label className="inline-flex items-center gap-1.5">
                    <span className="opacity-75">{t('mahjong:table_editor_meld_from')}:</span>
                    <select
                      value={meldFrom}
                      onChange={(e) => setMeldFrom(e.target.value as CallFrom)}
                      className="futari-select py-0 text-[11px]"
                    >
                      <option value="kamicha">{t('mahjong:seat_kamicha')}</option>
                      {!isSanma && <option value="toimen">{t('mahjong:seat_toimen')}</option>}
                      <option value="shimocha">{t('mahjong:seat_shimocha')}</option>
                    </select>
                  </label>
                )}
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={meldUseRed}
                    onChange={(e) => setMeldUseRed(e.target.checked)}
                    className="rounded accent-rose-500"
                  />
                  <span>{t('mahjong:table_editor_meld_red5')}</span>
                </label>
              </div>
              <p className="text-[11px] opacity-70">{t('mahjong:table_editor_meld_hint')}</p>
            </div>
          )}

          {(target.kind === 'hand' || target.kind === 'dora') && (
            <div className="flex gap-1.5">
              <input
                type="text"
                value={mpszInput}
                onChange={(e) => setMpszInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleApplyMpszToTarget();
                }}
                placeholder={
                  target.kind === 'dora'
                    ? encodeTilesMpsz(spec.dora_indicators) || '5p'
                    : encodeTilesMpsz(spec.seats[target.seat % n]?.hand ?? []) ||
                      '123m406p789s11227z'
                }
                className="futari-input flex-1 font-mono text-xs"
              />
              <button
                type="button"
                onClick={handleApplyMpszToTarget}
                className="futari-btn-secondary px-2.5 py-1 text-xs font-semibold"
              >
                {t('mahjong:btn_apply')}
              </button>
            </div>
          )}

          {/* 37-Tile Palette with Live Remaining Copy Counters across the entire table */}
          <div className="space-y-1.5" dir="ltr">
            {PALETTE_ROWS.map((row, ri) => (
              <div key={ri} className="flex flex-wrap gap-1">
                {row.map((tile, ti) => {
                  const disallowed = isSanma && tile.kind >= 1 && tile.kind <= 7;
                  const used = accounting.counts[tile.kind] ?? 0;
                  const remaining = disallowed ? 0 : Math.max(0, 4 - used);
                  const redBit =
                    tile.kind === 4 ? 1 : tile.kind === 13 ? 2 : tile.kind === 22 ? 4 : 0;
                  const redTaken = tile.is_red && (accounting.redMask & redBit) !== 0;
                  const disabled = disallowed || remaining <= 0 || redTaken;

                  return (
                    <button
                      key={`${tile.kind}-${tile.is_red ? 'r' : 'n'}-${ti}`}
                      type="button"
                      disabled={disabled}
                      onClick={() => handlePaletteClick(tile)}
                      className="relative cursor-pointer rounded transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <TileView
                        tile={tile}
                        size="sm"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                      {!disallowed && (
                        <span
                          className={`absolute -bottom-1 -right-1 rounded px-1 text-[9px] font-black leading-tight tabular-nums ${
                            remaining === 0
                              ? 'bg-rose-600 text-white'
                              : isLight
                                ? 'bg-slate-800 text-white'
                                : 'bg-slate-950/90 text-emerald-300'
                          }`}
                        >
                          {redTaken ? '0' : remaining}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          {/* Points Conservation & Validation Feedback */}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span
                className={
                  scoreDiff === 0
                    ? isLight
                      ? 'font-semibold text-emerald-700'
                      : 'font-semibold text-emerald-300'
                    : isLight
                      ? 'font-semibold text-amber-700'
                      : 'font-semibold text-amber-300'
                }
              >
                {scoreDiff === 0
                  ? t('mahjong:table4p_points_balanced', {
                      total: expectedTotal.toLocaleString(),
                    })
                  : t('mahjong:table4p_points_unbalanced', {
                      diff: `${scoreDiff > 0 ? '+' : ''}${scoreDiff.toLocaleString()}`,
                      expected: expectedTotal.toLocaleString(),
                    })}
              </span>
              {scoreDiff !== 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const adjSeat = (activeSeat + 1) % n;
                    setSpec((cur) => ({
                      ...cur,
                      seats: cur.seats.map((s, i) =>
                        i === adjSeat ? { ...s, score: s.score - scoreDiff } : s,
                      ),
                    }));
                  }}
                  className="futari-btn-secondary px-2 py-0.5 text-[11px]"
                >
                  {t('mahjong:table4p_auto_balance')}
                </button>
              )}
            </div>

            {validationError && (
              <div
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                  isLight
                    ? 'border-rose-400 bg-rose-50 text-rose-800'
                    : 'border-rose-400/50 bg-rose-500/20 text-rose-200'
                }`}
              >
                {validationError}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={Boolean(validationError) || submitting}
                onClick={() => void handleLaunch(false)}
                className="futari-btn-primary inline-flex flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold disabled:opacity-45"
              >
                <Play className="h-3.5 w-3.5" />
                {preservedLive
                  ? t('mahjong:table_editor_resume_btn')
                  : t('mahjong:table_editor_play_btn')}
              </button>
              <button
                type="button"
                disabled={Boolean(validationError) || submitting}
                onClick={() => void handleLaunch(true)}
                className="futari-btn-secondary inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold disabled:opacity-45"
              >
                <Share2 className="h-3.5 w-3.5" />
                {t('mahjong:editor_play_quiz')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
