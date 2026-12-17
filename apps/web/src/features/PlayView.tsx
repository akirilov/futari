/**
 * Primary interactive solo Riichi Mahjong table view.
 * Manages hand dealing, custom/quiz scenario loading, discard/Riichi/Kita/Ankan actions,
 * undo/redo history, background Auto-Analyze DP requests, keyboard shortcuts, and DB persistence.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Dice5, Flame, HelpCircle, Sparkles, X } from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import {
  classifyFuritenRisk,
  effectiveRealisticK,
  effectiveRealisticKRiichi,
  encodeQuizUrl,
  getWindSequence,
  GRADE_SYMBOLS,
  gradeFromEvRatio,
  kindToMpsz,
  pickRandomWinds,
  sortTiles,
  tileAkadoraBit,
  tileKey,
  type CustomScenario,
  type DealtHand,
  type DiscardAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type HandRecord,
  type PracticeMode,
  type RiichiAnkanDecisionResult,
  type RiichiDecisionResult,
  type ScoreResult,
  type Tile,
  type TurnActionKind,
  type TurnLogEntry,
} from '../engine/types';
import {
  ankanAkadoraMask,
  buildVisibleStats,
  encodeAnkansMpsz,
  isRiichiAnkanDecisionTurn,
} from '../engine/handUtils';
import { effectiveMaxTurnsForRules, getModeCapabilities } from '../engine/modeCapabilities';
import { claimActivePopover } from '../components/popoverState';
import { preloadPriorityTiles } from '../components/tilePreload';
import {
  computeRemainingCounts,
  enrichAnalysisWithRiichi,
  type EnrichedDiscardCandidate,
  type EnrichedHandAnalysis,
} from '../engine/riichiAnalysis';
import type { AppSettings } from '../storage/db';
import { buildEvOptions, effectiveEvModel, saveHandRecord, updateHandRecord } from '../storage/db';
import { TileView } from '../components/TileView';
import { TableWindBadge, TableWindModal } from '../components/TableWindBadge';
import { YakuOddsModal } from '../components/YakuOddsModal';
import { playRiichiSound, playTileDiscardSound, playTsumoWinSound } from '../components/sound';
import { Term } from '../i18n/Term';
import { PlayToolbar, type ModeHelpId } from './play/PlayToolbar';
import { HandCompletionBanner, type MatchKyokuSummary } from './play/HandCompletionBanner';
import { DiscardTablePanel } from './play/DiscardTablePanel';
import { RiichiJudgmentModal } from './play/RiichiJudgmentModal';

interface DiscardEntry {
  tile: Tile;
  isRiichi: boolean;
  turn: number;
}

interface GameSnapshot {
  dealId: number;
  hand13: Tile[];
  drawn: Tile | null;
  turn: number;
  discards: DiscardEntry[];
  kitaTiles: Tile[];
  ankans: Tile[][];
  kanIdx: number;
  rinshanIdx: number;
  lastDrawWasRinshan: boolean;
  ippatsuCanceled: boolean;
  riichi: boolean;
  riichiIsDouble: boolean;
  riichiFuriten: boolean;
  riichiTurn: number | null;
  tenpaiTurn: number | null;
  shantenByTurn: number[];
  turnLog: TurnLogEntry[];
  totalEvLoss: number;
  finished: 'playing' | 'win' | 'draw';
  scoreResult: ScoreResult | null;
}

const TILE_NORTH = 30;

type QuizPick =
  | { kind: 'discard'; tile: Tile; declaredRiichi: boolean }
  | { kind: 'kita' }
  | { kind: 'ankan'; tile: Tile };

interface PlayViewProps {
  isActive?: boolean;
  resetNonce?: number;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  externalScenario: { scenario: CustomScenario; quizMode: boolean; nonce: number } | null;
  onNotify: (msg: string) => void;
  onHandSaved: (saved: HandRecord) => void;
  onReviewRecord: (record: HandRecord) => void;
  onLiveStateChange?: (snapshot: CustomScenario | null) => void;
  lastSavedRecord: HandRecord | null;
}

function clearUrlHashIfPresent(): void {
  if (typeof window !== 'undefined' && window.location.hash) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
}

function buildHandStateFingerprint(
  hand13: Tile[],
  drawn: Tile | null,
  discards: DiscardEntry[],
  doraIndicators: Tile[],
  ankans: Tile[][],
  kitaCount: number,
  turn: number,
): string {
  const h = hand13.map(tileKey).join(',');
  const dr = drawn ? tileKey(drawn) : '-';
  const r = discards.map((d) => `${tileKey(d.tile)}${d.isRiichi ? 'R' : ''}`).join(',');
  const di = doraIndicators.map(tileKey).join(',');
  const ak = ankans.map((q) => q.map(tileKey).join('')).join('|');
  return `${turn};${kitaCount};${h};${dr};${r};${di};${ak}`;
}

const SHORTCUT_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', '⌫', '↵'];

export const PlayView: React.FC<PlayViewProps> = ({
  isActive = true,
  resetNonce = 0,
  settings,
  onUpdateSettings,
  externalScenario,
  onNotify,
  onHandSaved,
  onReviewRecord,
  onLiveStateChange,
  lastSavedRecord,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);

  const [dealt, setDealt] = useState<DealtHand | null>(null);
  const [startingShanten, setStartingShanten] = useState<number>(3);
  const [initialMpsz, setInitialMpsz] = useState<string>('');
  const [game, setGame] = useState<GameSnapshot | null>(null);
  const [undoStack, setUndoStack] = useState<GameSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<GameSnapshot[]>([]);
  const [cursorIdx, setCursorIdx] = useState<number>(13);

  const [analysis, setAnalysis] = useState<EnrichedHandAnalysis | null>(null);
  const [analysisFingerprint, setAnalysisFingerprint] = useState<string>('');
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [manualEvTurn, setManualEvTurn] = useState<number | null>(null);
  const [riichiArmed, setRiichiArmed] = useState<boolean>(false);
  const [riichiModal, setRiichiModal] = useState<RiichiDecisionResult | null>(null);
  const [ankanPickerOpen, setAnkanPickerOpen] = useState<boolean>(false);
  const [riichiAnkanPrompt, setRiichiAnkanPrompt] = useState<{
    tile: Tile;
    turn: number;
    kanIdx: number;
    decision: RiichiAnkanDecisionResult;
  } | null>(null);
  const dismissedRiichiAnkanKeyRef = useRef<string | null>(null);
  const [windModalOpen, setWindModalOpen] = useState<boolean>(false);
  const [oddsModalOpen, setOddsModalOpen] = useState<boolean>(false);
  const [openModeHelp, setOpenModeHelp] = useState<ModeHelpId | null>(null);
  const [quizLocked, setQuizLocked] = useState<boolean>(false);
  const [isQuizDeal, setIsQuizDeal] = useState<boolean>(false);
  const [quizPick, setQuizPick] = useState<QuizPick | null>(null);
  const [currentShanten, setCurrentShanten] = useState<number>(3);
  const [finishedRecord, setFinishedRecord] = useState<HandRecord | null>(null);
  const [matchResults, setMatchResults] = useState<Record<number, MatchKyokuSummary>>({});

  const analysisReqId = useRef<number>(0);
  const quizRevealAnalysisRef = useRef<{
    dealId: number;
    fp: string;
    settingsSig: string;
  } | null>(null);
  const dealReqId = useRef<number>(0);
  const shantenSeqRef = useRef<number>(0);
  const actionBusyRef = useRef<boolean>(false);
  const autoTimerRef = useRef<number | null>(null);
  const modeHelpTimerRef = useRef<number | null>(null);
  const modeHelpHoverOpenedAtRef = useRef<{ id: ModeHelpId; at: number } | null>(null);
  const savedDealIdRef = useRef<number | null>(null);
  const savedRecordIdByDealRef = useRef<{
    dealId: number;
    profileId: string;
    id: number;
  } | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const matchEndNotifiedDealRef = useRef<number>(-1);
  const initialMountRef = useRef<boolean>(true);
  const lastScenarioNonceRef = useRef<number | null>(null);

  const clearAutoTimer = () => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
  };

  const cancelCloseModeHelp = useCallback(() => {
    if (modeHelpTimerRef.current !== null) {
      window.clearTimeout(modeHelpTimerRef.current);
      modeHelpTimerRef.current = null;
    }
  }, []);

  const openModeHelpNow = useCallback(
    (id: ModeHelpId) => {
      cancelCloseModeHelp();
      setOpenModeHelp((cur) => {
        if (cur !== id) {
          modeHelpHoverOpenedAtRef.current = { id, at: Date.now() };
        }
        return id;
      });
    },
    [cancelCloseModeHelp],
  );

  const scheduleCloseModeHelp = useCallback(() => {
    cancelCloseModeHelp();
    modeHelpTimerRef.current = window.setTimeout(() => {
      setOpenModeHelp(null);
      modeHelpTimerRef.current = null;
    }, 140);
  }, [cancelCloseModeHelp]);

  useEffect(() => {
    return cancelCloseModeHelp;
  }, [cancelCloseModeHelp]);

  useEffect(() => {
    if (!openModeHelp) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-mode-help]')) return;
      setOpenModeHelp(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [openModeHelp]);

  useEffect(() => {
    setMatchResults({});
  }, [settings.windMode, settings.rules.sanma]);

  const startNewHand = useCallback(
    async (
      custom?: { scenario: CustomScenario; quizMode: boolean },
      clearHash = false,
      advanceWind = false,
    ) => {
      const reqId = ++dealReqId.current;
      clearAutoTimer();
      if (!custom && clearHash) {
        clearUrlHashIfPresent();
      }
      setAnalysis(null);
      setAnalysisFingerprint('');
      setManualEvTurn(null);
      setRiichiArmed(false);
      setRiichiModal(null);
      setOddsModalOpen(false);
      setUndoStack([]);
      setRedoStack([]);
      setIsQuizDeal(Boolean(custom?.quizMode));
      setQuizPick(null);
      setFinishedRecord(null);
      savedDealIdRef.current = null;
      savedRecordIdByDealRef.current = null;
      actionBusyRef.current = false;

      let effectiveRules = settings.rules;
      if (!custom && advanceWind) {
        const isSanma = Boolean(settings.rules.sanma);
        if (settings.windMode === 'random') {
          const rolled = pickRandomWinds(isSanma);
          effectiveRules = { ...settings.rules, ...rolled };
          onUpdateSettings({ rules: effectiveRules });
        } else {
          const seq = getWindSequence(settings.windMode, isSanma);
          if (seq) {
            const isWrapping = settings.windKyokuIndex >= seq.length - 1;
            const nextIdx = isWrapping ? 0 : settings.windKyokuIndex + 1;
            const nextSlot = seq[nextIdx];
            effectiveRules = {
              ...settings.rules,
              round_wind: nextSlot.roundWind,
              seat_wind: nextSlot.seatWind,
            };
            if (isWrapping) {
              setMatchResults({});
              onNotify(
                settings.windMode === 'tonpuu'
                  ? t('mahjong:toast_new_tonpuu')
                  : t('mahjong:toast_new_hanchan'),
              );
            }
            onUpdateSettings({
              windKyokuIndex: nextIdx,
              rules: effectiveRules,
            });
          }
        }
      }

      const seed = Math.floor(Math.random() * 2_000_000_000) + 1;

      if (custom) {
        const sc = custom.scenario;
        const effectiveMaxTurns = effectiveMaxTurnsForRules(effectiveRules);
        const startTurn = Math.max(1, Math.min(effectiveMaxTurns, sc.turn));
        const initialAnkans = (sc.ankans ?? []).slice(0, 4);
        const lockedMeldCount = initialAnkans.length;
        const maxActiveTiles = Math.max(2, 14 - 3 * lockedMeldCount);
        const standingCount = maxActiveTiles - 1;
        const handTiles = sc.hand.slice(0, maxActiveTiles);
        const h13 = sortTiles(handTiles.slice(0, standingCount));
        const hasExplicitDrawn = handTiles.length >= maxActiveTiles;
        const explicitDrawn = hasExplicitDrawn ? handTiles[standingCount] : null;
        const hasExplicitDora = sc.dora_indicators.length > 0;
        const presetKandora = sc.dora_indicators.slice(1, 5);
        const customKitaEnabled =
          Boolean(effectiveRules.sanma) &&
          effectiveRules.sanma_kita !== false &&
          effectiveRules.mode !== 'chinitsu';
        const initialKitaCount = customKitaEnabled
          ? Math.max(0, Math.min(4, sc.kita_count ?? 0))
          : 0;
        const initialKitaTiles: Tile[] = Array.from({ length: initialKitaCount }, () => ({
          kind: TILE_NORTH,
          is_red: false,
        }));
        const placedTiles: Tile[] = [
          ...h13,
          ...(explicitDrawn ? [explicitDrawn] : []),
          ...sc.dora_indicators.slice(0, 5),
          ...sc.discards,
          ...initialKitaTiles,
          ...initialAnkans.flat(),
        ];
        // Request enough remaining wall tiles to supply optional missing dora/drawn plus all future turns.
        const remainingFutureNeeded = Math.max(0, effectiveMaxTurns - startTurn);
        const extraSlots = (hasExplicitDora ? 0 : 1) + (hasExplicitDrawn ? 0 : 1);
        const wall = await engine.dealContinuationWall({
          rules: effectiveRules,
          placed_tiles: placedTiles,
          future_count: remainingFutureNeeded + extraSlots,
          seed,
        });
        if (dealReqId.current !== reqId) return;

        let cursor = 0;
        const doraInd = hasExplicitDora
          ? sc.dora_indicators[0]
          : (wall.draws[cursor++] ?? { kind: 0, is_red: false });
        const drawn: Tile | null = hasExplicitDrawn
          ? explicitDrawn
          : (wall.draws[cursor++] ?? null);
        const futureDraws = wall.draws.slice(cursor, cursor + remainingFutureNeeded);

        // Build a full-length draws array aligned to 1-based turns so `draws[turn - 1]` and
        // `draws.length === effectiveMaxTurns` stay consistent (prevents "Turn 17 / 15" bugs).
        const priorPlaceholders: Tile[] = Array.from(
          { length: Math.max(0, startTurn - 1) },
          (_, idx) => sc.discards[idx] ?? drawn ?? doraInd,
        );
        const alignedDraws: Tile[] = drawn
          ? [...priorPlaceholders, drawn, ...futureDraws]
          : [...priorPlaceholders, ...futureDraws];
        const safeKandora: Tile[] = [
          ...presetKandora,
          ...wall.kandora_indicators.slice(0, Math.max(0, 4 - presetKandora.length)),
        ];
        const initialKanIdx = Math.min(
          safeKandora.length,
          Math.max(lockedMeldCount, presetKandora.length),
        );
        const customDealt: DealtHand = {
          hand13: h13,
          dora_indicator: doraInd,
          uradora_indicator: wall.uradora_indicator,
          draws: alignedDraws,
          rinshan_draws: wall.rinshan_draws,
          kandora_indicators: safeKandora,
          kan_uradora_indicators: wall.kan_uradora_indicators,
          seed: wall.seed,
        };
        const all14 = drawn ? [...h13, drawn] : h13;
        const sh = await engine.computeShanten(all14, lockedMeldCount);
        const mpsz = await engine.formatMpsz(h13);
        if (dealReqId.current !== reqId) return;

        let customScoreResult: ScoreResult | null = null;
        if (sh === -1 && drawn) {
          const doraKinds = [doraInd, ...safeKandora.slice(0, initialKanIdx)].map((x) => x.kind);
          const uraKinds = [
            wall.uradora_indicator,
            ...wall.kan_uradora_indicators.slice(0, initialKanIdx),
          ].map((x) => x.kind);
          customScoreResult = await engine.scoreHand({
            hand14: all14,
            win_tile: drawn.kind,
            dora_indicators: doraKinds,
            uradora_indicators: uraKinds,
            is_riichi: false,
            is_double_riichi: false,
            is_ippatsu: false,
            is_haitei: startTurn >= alignedDraws.length,
            is_rinshan: false,
            is_tenhou:
              startTurn === 1 &&
              sc.discards.length === 0 &&
              initialAnkans.length === 0 &&
              initialKitaCount === 0,
            kita_dora: initialKitaCount,
            ankans: initialAnkans.map((q) => q[0].kind),
            ankan_akadora: ankanAkadoraMask(initialAnkans),
            rules: effectiveRules,
          });
          if (dealReqId.current !== reqId) return;
        }

        shantenSeqRef.current += 1;
        setDealt(customDealt);
        setStartingShanten(sh);
        setCurrentShanten(sh);
        setInitialMpsz(mpsz);
        setQuizLocked(custom.quizMode && sh !== -1);
        setFinishedRecord(null);
        setAnkanPickerOpen(false);
        setRiichiAnkanPrompt(null);
        dismissedRiichiAnkanKeyRef.current = null;
        setCursorIdx(drawn ? h13.length : 0);
        setGame({
          dealId: reqId,
          hand13: h13,
          drawn,
          turn: startTurn,
          discards: sc.discards.map((tile, idx) => ({ tile, isRiichi: false, turn: idx + 1 })),
          kitaTiles: initialKitaTiles,
          ankans: initialAnkans,
          kanIdx: initialKanIdx,
          rinshanIdx: 0,
          lastDrawWasRinshan: false,
          ippatsuCanceled: false,
          riichi: false,
          riichiIsDouble: false,
          riichiFuriten: false,
          riichiTurn: null,
          tenpaiTurn: sh <= 0 ? startTurn : null,
          shantenByTurn: [],
          turnLog: [],
          totalEvLoss: 0,
          finished: sh === -1 ? 'win' : 'playing',
          scoreResult: customScoreResult,
        });
        return;
      }

      const d = await engine.dealHand(effectiveRules, seed);
      if (dealReqId.current !== reqId) return;

      const h13 = sortTiles(d.hand13);
      const firstDraw = d.draws[0] ?? null;
      const all14 = firstDraw ? [...h13, firstDraw] : h13;
      const sh = await engine.computeShanten(all14);
      const mpsz = await engine.formatMpsz(h13);
      if (dealReqId.current !== reqId) return;

      let scoreResult: ScoreResult | null = null;
      let finished: 'playing' | 'win' | 'draw' = 'playing';
      if (sh === -1 && firstDraw) {
        scoreResult = await engine.scoreHand({
          hand14: all14,
          win_tile: firstDraw.kind,
          dora_indicators: [d.dora_indicator.kind],
          uradora_indicators: [d.uradora_indicator.kind],
          is_riichi: false,
          is_double_riichi: false,
          is_ippatsu: false,
          is_haitei: false,
          is_tenhou: true,
          rules: effectiveRules,
        });
        if (dealReqId.current !== reqId) return;
        finished = 'win';
        playTsumoWinSound(settings.soundEnabled);
      }

      setDealt(d);
      setStartingShanten(sh);
      setCurrentShanten(sh);
      setInitialMpsz(mpsz);
      setQuizLocked(false);
      setFinishedRecord(null);
      setAnkanPickerOpen(false);
      setRiichiAnkanPrompt(null);
      dismissedRiichiAnkanKeyRef.current = null;
      setCursorIdx(13);
      setGame({
        dealId: reqId,
        hand13: h13,
        drawn: firstDraw,
        turn: 1,
        discards: [],
        kitaTiles: [],
        ankans: [],
        kanIdx: 0,
        rinshanIdx: 0,
        lastDrawWasRinshan: false,
        ippatsuCanceled: false,
        riichi: false,
        riichiIsDouble: false,
        riichiFuriten: false,
        riichiTurn: null,
        tenpaiTurn: sh <= 0 ? 1 : null,
        shantenByTurn: [],
        turnLog: [],
        totalEvLoss: 0,
        finished,
        scoreResult,
      });
    },
    [
      engine,
      onNotify,
      onUpdateSettings,
      settings.rules,
      settings.soundEnabled,
      settings.windKyokuIndex,
      settings.windMode,
      t,
    ],
  );

  // Boot first hand or reload when tile-deck rules (practice mode / akadora) change.
  // Scoring-only preset or rule changes keep the current hand so EV updates live!
  useEffect(() => {
    if (initialMountRef.current) {
      initialMountRef.current = false;
      if (externalScenario) return clearAutoTimer;
      void startNewHand(undefined, false, settings.windMode === 'random');
      return clearAutoTimer;
    }
    if (externalScenario && externalScenario.nonce !== lastScenarioNonceRef.current) {
      return clearAutoTimer;
    }
    void startNewHand(undefined, true, false);
    return clearAutoTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    settings.rules.mode,
    settings.rules.akadora,
    settings.rules.sanma,
    settings.rules.sanma_kita,
  ]);

  const caps = useMemo(() => getModeCapabilities(settings), [settings]);
  const ankanEnabled = caps.ankanEnabled;
  const kitaEnabled = caps.kitaEnabled;

  // Close Play-owned modals when navigating away or when a global modal opens
  // so hidden modal Escape handlers (e.g. TableWindModal) never hijack active dialogs.
  useEffect(() => {
    if (!isActive) {
      setWindModalOpen(false);
      setOddsModalOpen(false);
      setRiichiModal(null);
      setAnkanPickerOpen(false);
      setOpenModeHelp(null);
    }
  }, [isActive]);

  // Classic Solo & reduced-deck modes forbid Ankan: deal fresh if locked Ankans become invalid mid-hand
  useEffect(() => {
    if (!ankanEnabled && game && game.ankans.length > 0) {
      onNotify(t('mahjong:toast_ankan_disabled_redealt'));
      void startNewHand(undefined, true, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ankanEnabled, game?.ankans.length]);

  // Report current live table state so Hand Editor opens with the active hand & river
  useEffect(() => {
    if (!onLiveStateChange) return;
    if (!game || !dealt) {
      onLiveStateChange(null);
      return;
    }
    const maxTurns = caps.effectiveMaxTurns;
    const liveHand = game.drawn ? [...game.hand13, game.drawn] : [...game.hand13];
    const liveDiscards = game.discards.slice(0, Math.max(0, maxTurns - 1)).map((d) => d.tile);
    const liveDoraIndicators = [
      dealt.dora_indicator,
      ...(dealt.kandora_indicators ?? []).slice(0, game.kanIdx),
    ];
    onLiveStateChange({
      hand: liveHand,
      dora_indicators: liveDoraIndicators,
      discards: liveDiscards,
      turn: Math.min(maxTurns, liveDiscards.length + 1),
      kita_count: game.kitaTiles.length > 0 ? game.kitaTiles.length : undefined,
      ankans: game.ankans.length > 0 ? game.ankans : undefined,
      sanma: Boolean(settings.rules.sanma),
      round_wind: settings.rules.round_wind,
      seat_wind: settings.rules.seat_wind,
    });
  }, [
    caps.effectiveMaxTurns,
    dealt,
    game,
    onLiveStateChange,
    settings.rules.round_wind,
    settings.rules.sanma,
    settings.rules.seat_wind,
  ]);

  // Explicit reset triggered from header logo (clears sticky Quiz mode & deals fresh hand)
  useEffect(() => {
    if (resetNonce > 0) {
      void startNewHand(undefined, true, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetNonce]);

  // Load external custom scenario (from Hand Editor or Quiz URL)
  useEffect(() => {
    if (externalScenario) {
      lastScenarioNonceRef.current = externalScenario.nonce;
      void startNewHand(
        {
          scenario: externalScenario.scenario,
          quizMode: externalScenario.quizMode,
        },
        false,
        false,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalScenario?.nonce]);

  const hand14 = useMemo(() => {
    if (!game) return [];
    return game.drawn ? [...game.hand13, game.drawn] : [...game.hand13];
  }, [game]);

  const activeDoraIndicators = useMemo(() => {
    if (!dealt) return [] as Tile[];
    const extra = (dealt.kandora_indicators ?? []).slice(0, game?.kanIdx ?? 0);
    return [dealt.dora_indicator, ...extra];
  }, [dealt, game?.kanIdx]);

  const activeUradoraIndicators = useMemo(() => {
    if (!dealt) return [] as Tile[];
    const extra = (dealt.kan_uradora_indicators ?? []).slice(0, game?.kanIdx ?? 0);
    return [dealt.uradora_indicator, ...extra];
  }, [dealt, game?.kanIdx]);

  const lockedAnkanKinds = useMemo(
    () => (game?.ankans ?? []).map((q) => q[0].kind),
    [game?.ankans],
  );
  const lockedAnkanAka = useMemo(() => ankanAkadoraMask(game?.ankans ?? []), [game?.ankans]);
  const lockedAnkanFlat = useMemo(() => (game?.ankans ?? []).flat(), [game?.ankans]);

  const currentHandFingerprint = useMemo(() => {
    if (!game) return '';
    return buildHandStateFingerprint(
      game.hand13,
      game.drawn,
      game.discards,
      activeDoraIndicators,
      game.ankans,
      game.kitaTiles.length,
      game.turn,
    );
  }, [activeDoraIndicators, game]);
  const currentHandFingerprintRef = useRef(currentHandFingerprint);
  currentHandFingerprintRef.current = currentHandFingerprint;

  // Tile kinds currently held as 4-of-a-kind in hand14 eligible for Ankan (before Riichi)
  const ankanQuadKinds = useMemo(() => {
    if (!ankanEnabled || !game || !dealt || game.finished !== 'playing' || !game.drawn) {
      return [] as number[];
    }
    if (
      game.riichi ||
      game.turn >= dealt.draws.length ||
      game.kanIdx >= 4 ||
      game.ankans.length >= 4
    ) {
      return [];
    }
    if (
      !quizLocked &&
      (game.rinshanIdx >= (dealt.rinshan_draws?.length ?? 0) ||
        game.kanIdx >= (dealt.kandora_indicators?.length ?? 0))
    ) {
      return [];
    }
    const counts = new Array<number>(34).fill(0);
    for (const t of hand14) counts[t.kind] += 1;
    const quads: number[] = [];
    for (let k = 0; k < 34; k++) {
      if (counts[k] === 4 && !lockedAnkanKinds.includes(k)) {
        quads.push(k);
      }
    }
    return quads;
  }, [ankanEnabled, dealt, game, hand14, lockedAnkanKinds, quizLocked]);

  // Run analysis automatically when Assist Mode or EV panel is active (unless quiz-locked)
  const runAnalysis = useCallback(
    async (forceDeep = false) => {
      if (!game || !dealt || game.finished !== 'playing' || !game.drawn) return;
      const reqId = ++analysisReqId.current;
      setAnalyzing(true);
      try {
        const all14 = [...game.hand13, game.drawn];
        const doraKinds = activeDoraIndicators.map((d) => d.kind);
        const { vis, visAka } = buildVisibleStats(
          activeDoraIndicators,
          game.discards,
          game.kitaTiles,
          lockedAnkanFlat,
        );
        const maxEvShanten = forceDeep
          ? 3
          : quizLocked || !settings.assistEnabled
            ? -1
            : settings.assistShantenThreshold;
        const evOptions = buildEvOptions(settings, maxEvShanten);
        const discardsBeforeKinds = game.discards.map((d) => d.tile.kind);
        const kitaDora = game.kitaTiles.length;
        const res = await engine.analyzeDiscards({
          hand14: all14,
          dora_indicators: doraKinds,
          visible_outside: vis,
          visible_akadora: visAka,
          discarded_kinds: discardsBeforeKinds,
          turn: game.turn,
          kita_dora: kitaDora,
          ankans: lockedAnkanKinds,
          ankan_akadora: lockedAnkanAka,
          rules: settings.rules,
          options: evOptions,
        });
        if (analysisReqId.current !== reqId) return;
        const enriched = await enrichAnalysisWithRiichi({
          engine,
          analysis: res,
          hand14: all14,
          doraIndicators: doraKinds,
          visibleOutside: vis,
          visibleAkadora: visAka,
          discardsBeforeKinds,
          turn: game.turn,
          kitaDora,
          ankans: lockedAnkanKinds,
          ankanAkadora: lockedAnkanAka,
          canRiichi: !game.riichi && game.turn < dealt.draws.length,
          rules: settings.rules,
          options: evOptions,
        });
        const fp = buildHandStateFingerprint(
          game.hand13,
          game.drawn,
          game.discards,
          activeDoraIndicators,
          game.ankans,
          kitaDora,
          game.turn,
        );
        if (analysisReqId.current === reqId) {
          setAnalysis(enriched);
          setAnalysisFingerprint(fp);
          setCurrentShanten(res.current_shanten);
        }
      } catch (err) {
        if (isAnalysisCancelledError(err)) return;
        throw err;
      } finally {
        if (analysisReqId.current === reqId) {
          setAnalyzing(false);
        }
      }
    },
    [
      activeDoraIndicators,
      dealt,
      engine,
      game,
      lockedAnkanAka,
      lockedAnkanFlat,
      lockedAnkanKinds,
      quizLocked,
      settings,
    ],
  );

  const showHints = settings.showHints !== false;
  const isManualEvReveal = Boolean(game && manualEvTurn !== null && manualEvTurn === game.turn);
  const effectiveShowHints = !quizLocked && (showHints || isManualEvReveal || quizPick !== null);

  const toggleShowHints = useCallback(() => {
    if (effectiveShowHints) {
      setManualEvTurn(null);
      onUpdateSettings({ showHints: false });
    } else {
      onUpdateSettings({ showHints: true });
    }
  }, [effectiveShowHints, onUpdateSettings]);

  const analysisSettingsSig = useMemo(
    () =>
      JSON.stringify([
        settings.assistShantenThreshold,
        settings.deepTegawari,
        settings.maxCacheStates,
        settings.evModel,
        settings.furitenAware,
        settings.furitenK,
        settings.realisticFuriten,
        settings.realisticRon,
        settings.realisticCutoff,
        settings.realisticKRiichi,
        settings.realisticKDama,
        settings.realisticIppatsuKeep,
        settings.realisticWaitWeights,
        settings.realisticSeatAdjustments,
        settings.rules,
      ]),
    [
      settings.assistShantenThreshold,
      settings.deepTegawari,
      settings.evModel,
      settings.furitenAware,
      settings.furitenK,
      settings.maxCacheStates,
      settings.realisticCutoff,
      settings.realisticFuriten,
      settings.realisticIppatsuKeep,
      settings.realisticKDama,
      settings.realisticKRiichi,
      settings.realisticRon,
      settings.realisticSeatAdjustments,
      settings.realisticWaitWeights,
      settings.rules,
    ],
  );

  const runAnalysisRef = useRef(runAnalysis);
  runAnalysisRef.current = runAnalysis;

  useEffect(() => {
    if (!isActive || !game || !dealt || game.finished !== 'playing' || !game.drawn) return;
    if (game.riichi) return;
    // Skip redundant re-analysis right after a Quiz Mode reveal whose `computeQuizAnalysis`
    // already computed full EV + `extraTileToEval` Riichi comparison for this exact state.
    if (
      !quizLocked &&
      quizRevealAnalysisRef.current?.dealId === game.dealId &&
      quizRevealAnalysisRef.current?.fp === currentHandFingerprint &&
      quizRevealAnalysisRef.current?.settingsSig === analysisSettingsSig
    ) {
      return;
    }
    quizRevealAnalysisRef.current = null;
    const isManualReveal = manualEvTurn !== null && manualEvTurn === game.turn;
    if (settings.assistEnabled || showHints || isManualReveal) {
      void runAnalysisRef.current(isManualReveal);
    } else {
      engine.cancelAnalysis();
    }
    return () => {
      engine.cancelAnalysis();
    };
    // Intentionally excludes `showHints` and `runAnalysis` (via ref) so UI-only toggles
    // never restart WASM DP; toggling hints ON reveals precomputed EV instantaneously.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isActive,
    game?.dealId,
    currentHandFingerprint,
    game?.finished,
    game?.riichi,
    dealt?.seed,
    manualEvTurn,
    settings.assistEnabled,
    analysisSettingsSig,
    quizLocked,
  ]);

  // If the user unhides hints while Auto-Analyze is OFF and this turn hasn't computed ukeire yet, fetch it now
  useEffect(() => {
    if (!isActive || !showHints || settings.assistEnabled || quizLocked) return;
    if (!game || !dealt || game.finished !== 'playing' || !game.drawn || game.riichi) return;
    const hasCurrentTurn = analysis !== null && analysisFingerprint === currentHandFingerprint;
    if (!hasCurrentTurn) {
      void runAnalysisRef.current(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, showHints]);

  // Persist completed hand to IndexedDB once per dealId (guards against stale mid-deal saves)
  useEffect(() => {
    if (
      !game ||
      !dealt ||
      game.finished === 'playing' ||
      game.dealId !== dealReqId.current ||
      savedDealIdRef.current === game.dealId
    ) {
      return;
    }
    if (isQuizDeal || quizLocked || quizPick) return; // Don't pollute player stats with single-shot quiz puzzles
    savedDealIdRef.current = game.dealId;

    const counts = new Array<number>(34).fill(0);
    for (const t of hand14) counts[t.kind] += 1;
    for (const t of lockedAnkanFlat) counts[t.kind] += 1;
    const endingShanten =
      game.finished === 'win'
        ? -1
        : game.shantenByTurn.length > 0
          ? game.shantenByTurn[game.shantenByTurn.length - 1]
          : startingShanten;

    const record: HandRecord = {
      timestamp_ms: Date.now(),
      profile_id: settings.activeProfileId,
      mode: settings.rules.mode,
      ev_model: settings.rules.mode === 'normal' ? settings.evModel : 'solo',
      sanma: Boolean(settings.rules.sanma),
      kita_count: game.kitaTiles.length,
      preset_name: settings.rules.preset,
      starting_shanten: startingShanten,
      ending_shanten: endingShanten,
      shanten_by_turn: game.shantenByTurn,
      won: game.finished === 'win',
      tenpai: game.finished === 'win' || endingShanten === 0,
      riichi: game.riichi,
      riichi_turn: game.riichiTurn,
      tenpai_turn: game.tenpaiTurn,
      win_turn: game.finished === 'win' ? game.turn : null,
      score: game.scoreResult?.points ?? 0,
      han: game.scoreResult?.han ?? 0,
      fu: game.scoreResult?.fu ?? 0,
      yaku: game.scoreResult?.yaku.map((y) => y.yaku) ?? [],
      dora: game.scoreResult?.dora ?? 0,
      akadora: game.scoreResult?.akadora ?? 0,
      uradora: game.scoreResult?.uradora ?? 0,
      final_hand_counts: counts,
      winning_tile: game.finished === 'win' ? (game.drawn?.kind ?? null) : null,
      winning_tile_obj: game.finished === 'win' ? (game.drawn ?? undefined) : undefined,
      final_hand13: [...game.hand13],
      final_discards: [...game.discards],
      final_ankans: game.ankans.length > 0 ? game.ankans : undefined,
      final_dora_indicators:
        activeDoraIndicators.length > 0 ? [...activeDoraIndicators] : undefined,
      final_uradora_indicators:
        activeUradoraIndicators.length > 0 ? [...activeUradoraIndicators] : undefined,
      dora_indicator: dealt.dora_indicator.kind,
      total_ev_loss: game.totalEvLoss,
      initial_mpsz: initialMpsz,
      dora_indicator_tile: dealt.dora_indicator,
      uradora_indicator_tile: dealt.uradora_indicator,
      turn_log: game.turnLog,
      seed: dealt.seed,
      round_wind: settings.rules.round_wind,
      seat_wind: settings.rules.seat_wind,
    };

    const isSanma = Boolean(settings.rules.sanma);
    const seq = getWindSequence(settings.windMode, isSanma);
    if (seq) {
      const kIdx = Math.max(0, Math.min(seq.length - 1, settings.windKyokuIndex));
      const evAnalyzed = game.turnLog.some(
        (tr) => (!tr.was_riichi_locked || isRiichiAnkanDecisionTurn(tr)) && tr.ev_computed,
      );
      setMatchResults((prev) => ({
        ...prev,
        [kIdx]: {
          won: game.finished === 'win',
          tenpai: game.finished === 'win' || endingShanten === 0,
          score: game.scoreResult?.points ?? 0,
          evLoss: game.totalEvLoss,
          evAnalyzed,
        },
      }));
      if (kIdx === seq.length - 1 && matchEndNotifiedDealRef.current !== dealReqId.current) {
        matchEndNotifiedDealRef.current = dealReqId.current;
        const rangeLabel =
          settings.windMode === 'tonpuu'
            ? isSanma
              ? 'E1–E3'
              : 'E1–E4'
            : isSanma
              ? 'E1–S3'
              : 'E1–S4';
        onNotify(
          settings.windMode === 'tonpuu'
            ? t('mahjong:toast_tonpuu_complete', { range: rangeLabel })
            : t('mahjong:toast_hanchan_complete', { range: rangeLabel }),
        );
      }
    }

    const currentDealId = game.dealId;
    const currentProfileId = settings.activeProfileId;
    saveChainRef.current = saveChainRef.current.then(async () => {
      const existingRecord =
        savedRecordIdByDealRef.current &&
        savedRecordIdByDealRef.current.dealId === currentDealId &&
        savedRecordIdByDealRef.current.profileId === currentProfileId
          ? savedRecordIdByDealRef.current.id
          : null;
      if (existingRecord !== null && existingRecord >= 0) {
        const updated: HandRecord = { ...record, id: existingRecord };
        await updateHandRecord(updated);
        if (dealReqId.current !== currentDealId) return;
        setFinishedRecord(updated);
        onHandSaved(updated);
      } else {
        const id = await saveHandRecord(record);
        if (id >= 0) {
          savedRecordIdByDealRef.current = {
            dealId: currentDealId,
            profileId: currentProfileId,
            id,
          };
        }
        if (dealReqId.current !== currentDealId) return;
        const saved: HandRecord = { ...record, id };
        setFinishedRecord(saved);
        onHandSaved(saved);
      }
    });
  }, [
    activeDoraIndicators,
    activeUradoraIndicators,
    dealt,
    game,
    hand14,
    initialMpsz,
    isQuizDeal,
    lockedAnkanFlat,
    onHandSaved,
    onNotify,
    quizLocked,
    quizPick,
    settings.activeProfileId,
    settings.evModel,
    settings.rules.mode,
    settings.rules.sanma,
    settings.rules.preset,
    settings.rules.round_wind,
    settings.rules.seat_wind,
    settings.windKyokuIndex,
    settings.windMode,
    startingShanten,
    t,
  ]);

  const computeQuizAnalysis = useCallback(
    async (extraTileToEval?: Tile | null): Promise<EnrichedHandAnalysis | null> => {
      if (!game || !dealt || !game.drawn) return null;
      const startDealId = game.dealId;
      const startFp = currentHandFingerprint;
      const all14 = [...game.hand13, game.drawn];
      const kitaDora = game.kitaTiles.length;
      const needsRiichiSplit =
        caps.showRiichiDamaSplit && !game.riichi && game.turn < dealt.draws.length;
      const cachedHasExtra =
        !extraTileToEval ||
        analysis?.candidates.some(
          (c) =>
            c.cand.discard.kind === extraTileToEval.kind &&
            c.cand.discard.is_red === extraTileToEval.is_red &&
            (c.cand.shanten !== 0 || !needsRiichiSplit || c.riichiDecision !== null),
        );
      if (
        analysis &&
        analysisFingerprint === currentHandFingerprint &&
        (analysis.candidates.some((c) => c.cand.ev_computed) ||
          analysis.kitaCandidate?.ev_computed ||
          analysis.ankanCandidates.some((a) => a.ev_computed)) &&
        cachedHasExtra
      ) {
        return analysis;
      }
      const reqId = ++analysisReqId.current;
      setAnalyzing(true);
      const doraKinds = activeDoraIndicators.map((d) => d.kind);
      const { vis, visAka } = buildVisibleStats(
        activeDoraIndicators,
        game.discards,
        game.kitaTiles,
        lockedAnkanFlat,
      );
      const evOptions = buildEvOptions(settings, 3);
      const discardsBeforeKinds = game.discards.map((d) => d.tile.kind);
      try {
        const res = await engine.analyzeDiscards({
          hand14: all14,
          dora_indicators: doraKinds,
          visible_outside: vis,
          visible_akadora: visAka,
          discarded_kinds: discardsBeforeKinds,
          turn: game.turn,
          kita_dora: kitaDora,
          ankans: lockedAnkanKinds,
          ankan_akadora: lockedAnkanAka,
          rules: settings.rules,
          options: evOptions,
        });
        if (
          analysisReqId.current !== reqId ||
          dealReqId.current !== startDealId ||
          currentHandFingerprintRef.current !== startFp
        ) {
          return null;
        }
        const enrichedRes = await enrichAnalysisWithRiichi({
          engine,
          analysis: res,
          hand14: all14,
          doraIndicators: doraKinds,
          visibleOutside: vis,
          visibleAkadora: visAka,
          discardsBeforeKinds,
          turn: game.turn,
          kitaDora,
          ankans: lockedAnkanKinds,
          ankanAkadora: lockedAnkanAka,
          canRiichi: !game.riichi && game.turn < dealt.draws.length,
          rules: settings.rules,
          options: evOptions,
          extraTileToEval,
        });
        if (
          analysisReqId.current !== reqId ||
          dealReqId.current !== startDealId ||
          currentHandFingerprintRef.current !== startFp
        ) {
          return null;
        }
        setAnalysis(enrichedRes);
        setAnalysisFingerprint(startFp);
        quizRevealAnalysisRef.current = {
          dealId: startDealId,
          fp: startFp,
          settingsSig: analysisSettingsSig,
        };
        return enrichedRes;
      } catch (err) {
        if (isAnalysisCancelledError(err)) return null;
        throw err;
      } finally {
        if (analysisReqId.current === reqId) {
          setAnalyzing(false);
        }
      }
    },
    [
      activeDoraIndicators,
      analysis,
      analysisFingerprint,
      analysisSettingsSig,
      caps.showRiichiDamaSplit,
      currentHandFingerprint,
      dealt,
      engine,
      game,
      lockedAnkanAka,
      lockedAnkanFlat,
      lockedAnkanKinds,
      settings,
    ],
  );

  const performDiscard = useCallback(
    async (indexIn14: number, declareRiichi = false) => {
      if (!game || !dealt || game.finished !== 'playing' || !game.drawn) return;
      const startDealId = game.dealId;
      if (actionBusyRef.current) return;
      actionBusyRef.current = true;
      try {
        const all14 = [...game.hand13, game.drawn];
        if (indexIn14 < 0 || indexIn14 >= all14.length) return;
        const discarded = all14[indexIn14];

        // Spoiler-Free Quiz Mode reveal on first action (supports Discard, Riichi, and Dama)
        if (quizLocked) {
          const remaining13Quiz = sortTiles(all14.filter((_, idx) => idx !== indexIn14));
          const postShQuiz = await engine.computeShanten(remaining13Quiz, game.ankans.length);
          if (dealReqId.current !== startDealId) return;
          const canRiichiQuiz =
            declareRiichi && !game.riichi && postShQuiz === 0 && game.turn < dealt.draws.length;
          if (declareRiichi && !canRiichiQuiz) {
            onNotify(
              game.turn >= dealt.draws.length
                ? t('mahjong:toast_riichi_final_turn')
                : t('mahjong:toast_riichi_not_tenpai_discard'),
            );
            return;
          }
          const enrichedRes = await computeQuizAnalysis(discarded);
          if (!enrichedRes || dealReqId.current !== startDealId) return;
          const match = enrichedRes.candidates.find(
            (c) =>
              c.cand.discard.kind === discarded.kind && c.cand.discard.is_red === discarded.is_red,
          );
          setQuizLocked(false);
          setManualEvTurn(game.turn);
          setQuizPick({
            kind: 'discard',
            tile: match ? match.cand.discard : discarded,
            declaredRiichi: canRiichiQuiz,
          });
          if (canRiichiQuiz) {
            playRiichiSound(settings.soundEnabled);
          } else {
            playTileDiscardSound(settings.soundEnabled);
          }
          return;
        }

        const remaining13 = sortTiles(all14.filter((_, idx) => idx !== indexIn14));
        const postShanten = await engine.computeShanten(remaining13, game.ankans.length);
        if (dealReqId.current !== startDealId) return;

        // Cannot declare Riichi if post-discard hand is not Tenpai
        const canRiichi =
          declareRiichi && !game.riichi && postShanten === 0 && game.turn < dealt.draws.length;
        if (declareRiichi && !canRiichi && !game.riichi) {
          onNotify(
            game.turn >= dealt.draws.length
              ? t('mahjong:toast_riichi_final_turn')
              : t('mahjong:toast_riichi_not_tenpai_discard'),
          );
          return;
        }

        // Track EV loss & per-turn decision snapshot for Turn-by-Turn Hand Review
        let evLossDelta = 0;
        let evComputed = false;
        let chosenEv: number | null = null;
        let bestEv: number | null = null;
        let bestDiscard: Tile | null = null;
        let bestAction: TurnActionKind | undefined = undefined;
        let turnGrade: DiscardAnalysis['grade'] | null = null;

        if (analysis && analysisFingerprint === currentHandFingerprint && !game.riichi) {
          const item = analysis.candidates.find(
            (c) =>
              c.cand.discard.kind === discarded.kind && c.cand.discard.is_red === discarded.is_red,
          );
          if (item && item.cand.ev_computed) {
            evComputed = true;
            bestEv = analysis.bestEv;
            if (analysis.bestIsKita) {
              bestDiscard = { kind: TILE_NORTH, is_red: false };
              bestAction = 'kita';
            } else if (analysis.bestAnkan) {
              bestDiscard = analysis.bestAnkan.tile;
              bestAction = 'ankan';
            } else {
              bestDiscard = analysis.bestCandidate?.cand.discard ?? null;
              bestAction = analysis.bestCandidate?.recommendedAction;
            }
            if (item.riichiDecision?.is_tenpai) {
              chosenEv = canRiichi ? item.riichiDecision.riichi_ev : item.riichiDecision.dama_ev;
              evLossDelta = Math.max(0, bestEv - chosenEv);
              turnGrade = gradeFromEvRatio(chosenEv, bestEv);
            } else {
              chosenEv = item.effectiveEv;
              evLossDelta = item.effectiveEvLoss;
              turnGrade = item.effectiveGrade;
            }
          }
        } else if (
          game.riichi &&
          riichiAnkanPrompt &&
          riichiAnkanPrompt.turn === game.turn &&
          riichiAnkanPrompt.kanIdx === game.kanIdx &&
          riichiAnkanPrompt.decision.can_ankan
        ) {
          const dec = riichiAnkanPrompt.decision;
          evComputed = true;
          bestEv = Math.max(dec.ankan_ev, dec.tsumogiri_ev);
          chosenEv = dec.tsumogiri_ev;
          bestDiscard = discarded;
          bestAction = dec.recommend_ankan ? 'ankan' : 'discard';
          evLossDelta = Math.max(0, bestEv - chosenEv);
          turnGrade = gradeFromEvRatio(chosenEv, bestEv);
        }

        const turnEntry: TurnLogEntry = {
          turn: game.turn,
          hand13: [...game.hand13],
          drawn: game.drawn,
          discards_before: [...game.discards],
          chosen_discard: discarded,
          declared_riichi: canRiichi,
          kita_count_before: game.kitaTiles.length > 0 ? game.kitaTiles.length : undefined,
          ankans_before: game.ankans.length > 0 ? game.ankans : undefined,
          dora_indicators_before:
            activeDoraIndicators.length > 1 ? activeDoraIndicators : undefined,
          was_riichi_locked: game.riichi,
          shanten_before: currentShanten,
          shanten_after: postShanten,
          ev_computed: evComputed,
          chosen_ev: chosenEv,
          best_ev: bestEv,
          best_discard: bestDiscard,
          best_action: bestAction,
          ev_loss: evLossDelta,
          grade: turnGrade,
        };
        const nextTurnLog = [...game.turnLog, turnEntry];

        setUndoStack((prev) => [...prev, game]);
        setRedoStack([]);
        setQuizPick(null);
        setRiichiModal(null);
        setAnkanPickerOpen(false);
        setRiichiAnkanPrompt(null);
        setManualEvTurn(null);

        if (canRiichi) {
          playRiichiSound(settings.soundEnabled);
        } else {
          playTileDiscardSound(settings.soundEnabled);
        }

        const nextDiscards: DiscardEntry[] = [
          ...game.discards,
          { tile: discarded, isRiichi: canRiichi, turn: game.turn },
        ];
        const nextShantenByTurn = [...game.shantenByTurn, postShanten];
        const nextRiichi = game.riichi || canRiichi;
        const chosenCandidate =
          analysis && analysisFingerprint === currentHandFingerprint
            ? analysis.candidates.find(
                (c) =>
                  c.cand.discard.kind === discarded.kind &&
                  c.cand.discard.is_red === discarded.is_red,
              )?.cand
            : undefined;
        let computedRiichiFuriten = false;
        if (canRiichi) {
          if (chosenCandidate !== undefined) {
            computedRiichiFuriten = Boolean(chosenCandidate.is_furiten);
          } else {
            const { vis: visForUkeire } = buildVisibleStats(
              activeDoraIndicators,
              nextDiscards,
              game.kitaTiles,
              lockedAnkanFlat,
            );
            const uk = await engine.computeUkeire(remaining13, visForUkeire, game.ankans.length);
            if (dealReqId.current !== startDealId) return;
            const riverSet = new Set(nextDiscards.map((d) => d.tile.kind));
            computedRiichiFuriten = uk.tiles.some((u) => riverSet.has(u.kind));
          }
        }
        const nextRiichiFuriten = game.riichi ? game.riichiFuriten : computedRiichiFuriten;
        const nextRiichiTurn = canRiichi ? game.turn : game.riichiTurn;
        const nextRiichiIsDouble = canRiichi
          ? settings.rules.double_riichi &&
            game.turn === 1 &&
            game.kitaTiles.length === 0 &&
            game.ankans.length === 0
          : game.riichiIsDouble;
        const nextTenpaiTurn = game.tenpaiTurn ?? (postShanten === 0 ? game.turn : null);

        const nextTurn = game.turn + 1;
        const maxDraws = dealt.draws.length;

        // Exhaustive draw after final turn's discard
        if (nextTurn > maxDraws) {
          setCurrentShanten(postShanten);
          setGame({
            dealId: startDealId,
            hand13: remaining13,
            drawn: null,
            turn: game.turn,
            discards: nextDiscards,
            kitaTiles: game.kitaTiles,
            ankans: game.ankans,
            kanIdx: game.kanIdx,
            rinshanIdx: game.rinshanIdx,
            lastDrawWasRinshan: false,
            ippatsuCanceled: game.ippatsuCanceled,
            riichi: nextRiichi,
            riichiIsDouble: nextRiichiIsDouble,
            riichiFuriten: nextRiichiFuriten,
            riichiTurn: nextRiichiTurn,
            tenpaiTurn: nextTenpaiTurn,
            shantenByTurn: nextShantenByTurn,
            turnLog: nextTurnLog,
            totalEvLoss: game.totalEvLoss + evLossDelta,
            finished: 'draw',
            scoreResult: null,
          });
          return;
        }

        const nextDraw = dealt.draws[nextTurn - 1];
        const nextAll14 = [...remaining13, nextDraw];
        const nextSh = await engine.computeShanten(nextAll14, game.ankans.length);
        if (dealReqId.current !== startDealId) return;
        setCurrentShanten(nextSh);

        if (nextSh === -1) {
          const isIppatsu =
            nextRiichi &&
            !game.ippatsuCanceled &&
            nextRiichiTurn !== null &&
            nextTurn === nextRiichiTurn + 1;
          const scoreResult = await engine.scoreHand({
            hand14: nextAll14,
            win_tile: nextDraw.kind,
            dora_indicators: activeDoraIndicators.map((d) => d.kind),
            uradora_indicators: activeUradoraIndicators.map((u) => u.kind),
            is_riichi: nextRiichi,
            is_double_riichi: nextRiichiIsDouble,
            is_ippatsu: isIppatsu,
            is_haitei: nextTurn === maxDraws,
            is_rinshan: false,
            is_tenhou: false,
            kita_dora: game.kitaTiles.length,
            ankans: lockedAnkanKinds,
            ankan_akadora: lockedAnkanAka,
            rules: settings.rules,
          });
          if (dealReqId.current !== startDealId) return;
          playTsumoWinSound(settings.soundEnabled);
          setGame({
            dealId: startDealId,
            hand13: remaining13,
            drawn: nextDraw,
            turn: nextTurn,
            discards: nextDiscards,
            kitaTiles: game.kitaTiles,
            ankans: game.ankans,
            kanIdx: game.kanIdx,
            rinshanIdx: game.rinshanIdx,
            lastDrawWasRinshan: false,
            ippatsuCanceled: game.ippatsuCanceled,
            riichi: nextRiichi,
            riichiIsDouble: nextRiichiIsDouble,
            riichiFuriten: nextRiichiFuriten,
            riichiTurn: nextRiichiTurn,
            tenpaiTurn: nextTenpaiTurn ?? nextTurn,
            shantenByTurn: [...nextShantenByTurn, -1],
            turnLog: nextTurnLog,
            totalEvLoss: game.totalEvLoss + evLossDelta,
            finished: 'win',
            scoreResult,
          });
          return;
        }

        setCursorIdx(remaining13.length);
        setGame({
          dealId: startDealId,
          hand13: remaining13,
          drawn: nextDraw,
          turn: nextTurn,
          discards: nextDiscards,
          kitaTiles: game.kitaTiles,
          ankans: game.ankans,
          kanIdx: game.kanIdx,
          rinshanIdx: game.rinshanIdx,
          lastDrawWasRinshan: false,
          ippatsuCanceled: game.ippatsuCanceled,
          riichi: nextRiichi,
          riichiIsDouble: nextRiichiIsDouble,
          riichiFuriten: nextRiichiFuriten,
          riichiTurn: nextRiichiTurn,
          tenpaiTurn: nextTenpaiTurn,
          shantenByTurn: nextShantenByTurn,
          turnLog: nextTurnLog,
          totalEvLoss: game.totalEvLoss + evLossDelta,
          finished: 'playing',
          scoreResult: null,
        });
      } finally {
        if (dealReqId.current === startDealId) {
          actionBusyRef.current = false;
        }
      }
    },
    [
      activeDoraIndicators,
      activeUradoraIndicators,
      analysis,
      analysisFingerprint,
      computeQuizAnalysis,
      currentHandFingerprint,
      currentShanten,
      dealt,
      engine,
      game,
      lockedAnkanAka,
      lockedAnkanFlat,
      lockedAnkanKinds,
      onNotify,
      quizLocked,
      riichiAnkanPrompt,
      settings,
      t,
    ],
  );

  const canCallKita = useMemo(() => {
    if (!kitaEnabled || !game || !dealt || game.finished !== 'playing' || !game.drawn) {
      return false;
    }
    if (game.turn >= dealt.draws.length) {
      return false;
    }
    const rinshanPool = dealt.rinshan_draws ?? [];
    if (game.kitaTiles.length >= 4 || (!quizLocked && game.rinshanIdx >= rinshanPool.length)) {
      return false;
    }
    if (game.riichi) {
      return game.drawn.kind === TILE_NORTH;
    }
    return game.drawn.kind === TILE_NORTH || game.hand13.some((t) => t.kind === TILE_NORTH);
  }, [dealt, game, kitaEnabled, quizLocked]);

  const handleKita = useCallback(async () => {
    if (!canCallKita || !game || !dealt || !game.drawn) return;
    const startDealId = game.dealId;
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    try {
      // Spoiler-Free Quiz Mode: allow picking Kita (北) as the quiz answer and reveal EV
      if (quizLocked) {
        setRiichiArmed(false);
        const enrichedRes = await computeQuizAnalysis(null);
        if (!enrichedRes || dealReqId.current !== startDealId) return;
        setQuizLocked(false);
        setManualEvTurn(game.turn);
        setQuizPick({ kind: 'kita' });
        playTileDiscardSound(settings.soundEnabled);
        return;
      }

      const rinshanPool = dealt.rinshan_draws ?? [];
      const replacement = rinshanPool[game.rinshanIdx];
      if (!replacement) return;

      const all14 = [...game.hand13, game.drawn];
      // Prefer extracting the drawn North if present (required under Riichi), else first North in hand13
      const extractIdx =
        game.drawn.kind === TILE_NORTH
          ? all14.length - 1
          : all14.findIndex((t) => t.kind === TILE_NORTH);
      if (extractIdx < 0) return;

      const extracted = all14[extractIdx];
      const remaining13 = sortTiles(all14.filter((_, idx) => idx !== extractIdx));
      const nextKitaTiles = [...game.kitaTiles, extracted];
      const nextRinshanIdx = game.rinshanIdx + 1;
      const nextAll14 = [...remaining13, replacement];

      let evLossDelta = 0;
      let evComputed = false;
      let chosenEv: number | null = null;
      let bestEv: number | null = null;
      let bestDiscard: Tile | null = null;
      let bestAction: TurnActionKind | undefined = undefined;
      let turnGrade: DiscardAnalysis['grade'] | null = null;

      if (
        analysis &&
        analysisFingerprint === currentHandFingerprint &&
        !game.riichi &&
        analysis.kitaCandidate?.ev_computed
      ) {
        evComputed = true;
        chosenEv = analysis.kitaCandidate.expected_score;
        bestEv = analysis.bestEv;
        evLossDelta = analysis.kitaCandidate.ev_loss;
        turnGrade = analysis.kitaCandidate.grade;
        if (analysis.bestIsKita) {
          bestDiscard = { kind: TILE_NORTH, is_red: false };
          bestAction = 'kita';
        } else if (analysis.bestAnkan) {
          bestDiscard = analysis.bestAnkan.tile;
          bestAction = 'ankan';
        } else {
          bestDiscard = analysis.bestCandidate?.cand.discard ?? null;
          bestAction = analysis.bestCandidate?.recommendedAction;
        }
      }

      const postKitaSh = await engine.computeShanten(remaining13, game.ankans.length);
      if (dealReqId.current !== startDealId) return;
      const turnEntry: TurnLogEntry = {
        turn: game.turn,
        hand13: [...game.hand13],
        drawn: game.drawn,
        discards_before: [...game.discards],
        chosen_discard: extracted,
        declared_riichi: false,
        called_kita: true,
        kita_count_before: game.kitaTiles.length > 0 ? game.kitaTiles.length : undefined,
        ankans_before: game.ankans.length > 0 ? game.ankans : undefined,
        dora_indicators_before: activeDoraIndicators.length > 1 ? activeDoraIndicators : undefined,
        was_riichi_locked: game.riichi,
        shanten_before: currentShanten,
        shanten_after: postKitaSh,
        ev_computed: evComputed,
        chosen_ev: chosenEv,
        best_ev: bestEv,
        best_discard: bestDiscard,
        best_action: bestAction,
        ev_loss: evLossDelta,
        grade: turnGrade,
      };
      const nextTurnLog = [...game.turnLog, turnEntry];

      setUndoStack((prev) => [...prev, game]);
      setRedoStack([]);
      setQuizPick(null);
      setRiichiArmed(false);
      setRiichiModal(null);
      setManualEvTurn(null);
      playTileDiscardSound(settings.soundEnabled);

      const nextSh = await engine.computeShanten(nextAll14, game.ankans.length);
      if (dealReqId.current !== startDealId) return;
      setCurrentShanten(nextSh);

      if (nextSh === -1) {
        const scoreResult = await engine.scoreHand({
          hand14: nextAll14,
          win_tile: replacement.kind,
          dora_indicators: activeDoraIndicators.map((d) => d.kind),
          uradora_indicators: activeUradoraIndicators.map((u) => u.kind),
          is_riichi: game.riichi,
          is_double_riichi: game.riichiIsDouble,
          is_ippatsu: false, // Self-Kita + Rinshan draw never stacks with Ippatsu
          is_haitei: false,
          is_rinshan: true,
          is_tenhou: false,
          kita_dora: nextKitaTiles.length,
          ankans: lockedAnkanKinds,
          ankan_akadora: lockedAnkanAka,
          rules: settings.rules,
        });
        if (dealReqId.current !== startDealId) return;
        playTsumoWinSound(settings.soundEnabled);
        setGame({
          ...game,
          hand13: remaining13,
          drawn: replacement,
          kitaTiles: nextKitaTiles,
          rinshanIdx: nextRinshanIdx,
          lastDrawWasRinshan: true,
          ippatsuCanceled: game.ippatsuCanceled || game.riichi,
          tenpaiTurn: game.tenpaiTurn ?? game.turn,
          shantenByTurn: [...game.shantenByTurn, -1],
          turnLog: nextTurnLog,
          totalEvLoss: game.totalEvLoss + evLossDelta,
          finished: 'win',
          scoreResult,
        });
        return;
      }

      setCursorIdx(remaining13.length);
      setGame({
        ...game,
        hand13: remaining13,
        drawn: replacement,
        kitaTiles: nextKitaTiles,
        rinshanIdx: nextRinshanIdx,
        lastDrawWasRinshan: true,
        ippatsuCanceled: game.ippatsuCanceled || game.riichi,
        turnLog: nextTurnLog,
        totalEvLoss: game.totalEvLoss + evLossDelta,
      });
    } finally {
      if (dealReqId.current === startDealId) {
        actionBusyRef.current = false;
      }
    }
  }, [
    activeDoraIndicators,
    activeUradoraIndicators,
    analysis,
    analysisFingerprint,
    canCallKita,
    computeQuizAnalysis,
    currentHandFingerprint,
    currentShanten,
    dealt,
    engine,
    game,
    lockedAnkanAka,
    lockedAnkanKinds,
    quizLocked,
    settings,
  ]);

  const handleAnkan = useCallback(
    async (tileKind: number) => {
      if (!ankanEnabled || !game || !dealt || game.finished !== 'playing' || !game.drawn) return;
      if (
        game.turn >= dealt.draws.length ||
        game.kanIdx >= 4 ||
        game.ankans.length >= 4 ||
        lockedAnkanKinds.includes(tileKind)
      )
        return;
      const startDealId = game.dealId;
      if (actionBusyRef.current) return;
      actionBusyRef.current = true;
      try {
        const all14 = [...game.hand13, game.drawn];
        const matching = all14.filter((t) => t.kind === tileKind);
        if (matching.length !== 4) return;

        // Spoiler-Free Quiz Mode: allow picking Ankan as the quiz answer and reveal EV
        if (quizLocked) {
          setRiichiArmed(false);
          setAnkanPickerOpen(false);
          const enrichedRes = await computeQuizAnalysis(null);
          if (!enrichedRes || dealReqId.current !== startDealId) return;
          setQuizLocked(false);
          setManualEvTurn(game.turn);
          setQuizPick({ kind: 'ankan', tile: { kind: tileKind, is_red: false } });
          playTileDiscardSound(settings.soundEnabled);
          return;
        }

        const rinshanPool = dealt.rinshan_draws ?? [];
        const kandoraPool = dealt.kandora_indicators ?? [];
        const kanUraPool = dealt.kan_uradora_indicators ?? [];
        const replacement = rinshanPool[game.rinshanIdx];
        const newKandora = kandoraPool[game.kanIdx];
        if (!replacement || !newKandora) return;

        // Order quad so any red 5 sits in one of the two face-up center slots
        const redTiles = matching.filter((t) => t.is_red);
        const normalTiles = matching.filter((t) => !t.is_red);
        const orderedQuad: Tile[] =
          redTiles.length > 0
            ? [normalTiles[0], redTiles[0], normalTiles[1], normalTiles[2]]
            : matching;

        const remainingClosed = sortTiles(all14.filter((t) => t.kind !== tileKind));
        const nextAnkans = [...game.ankans, orderedQuad];
        const nextAnkanKinds = nextAnkans.map((q) => q[0].kind);
        const nextAnkanAka = ankanAkadoraMask(nextAnkans);
        const nextKanIdx = game.kanIdx + 1;
        const nextRinshanIdx = game.rinshanIdx + 1;
        const nextAll = [...remainingClosed, replacement];
        const nextDoraIndicators = [dealt.dora_indicator, ...kandoraPool.slice(0, nextKanIdx)];
        const nextUraIndicators = [dealt.uradora_indicator, ...kanUraPool.slice(0, nextKanIdx)];

        let evLossDelta = 0;
        let evComputed = false;
        let chosenEv: number | null = null;
        let bestEv: number | null = null;
        let bestDiscard: Tile | null = null;
        let bestAction: TurnActionKind | undefined = undefined;
        let turnGrade: DiscardAnalysis['grade'] | null = null;

        if (analysis && analysisFingerprint === currentHandFingerprint && !game.riichi) {
          const akItem = analysis.ankanCandidates.find((a) => a.tile.kind === tileKind);
          if (akItem && akItem.ev_computed) {
            evComputed = true;
            chosenEv = akItem.expected_score;
            bestEv = analysis.bestEv;
            evLossDelta = akItem.ev_loss;
            turnGrade = akItem.grade;
            if (analysis.bestIsKita) {
              bestDiscard = { kind: TILE_NORTH, is_red: false };
              bestAction = 'kita';
            } else if (analysis.bestAnkan) {
              bestDiscard = analysis.bestAnkan.tile;
              bestAction = 'ankan';
            } else {
              bestDiscard = analysis.bestCandidate?.cand.discard ?? null;
              bestAction = analysis.bestCandidate?.recommendedAction;
            }
          }
        } else if (
          game.riichi &&
          riichiAnkanPrompt &&
          riichiAnkanPrompt.turn === game.turn &&
          riichiAnkanPrompt.kanIdx === game.kanIdx &&
          riichiAnkanPrompt.tile.kind === tileKind &&
          riichiAnkanPrompt.decision.can_ankan
        ) {
          const dec = riichiAnkanPrompt.decision;
          evComputed = true;
          bestEv = Math.max(dec.ankan_ev, dec.tsumogiri_ev);
          chosenEv = dec.ankan_ev;
          bestDiscard = game.drawn;
          bestAction = dec.recommend_ankan ? 'ankan' : 'discard';
          evLossDelta = Math.max(0, bestEv - chosenEv);
          turnGrade = gradeFromEvRatio(chosenEv, bestEv);
        }

        const postKanSh = await engine.computeShanten(remainingClosed, nextAnkans.length);
        if (dealReqId.current !== startDealId) return;
        const turnEntry: TurnLogEntry = {
          turn: game.turn,
          hand13: [...game.hand13],
          drawn: game.drawn,
          discards_before: [...game.discards],
          chosen_discard: { kind: tileKind, is_red: false },
          declared_riichi: false,
          called_ankan: true,
          kita_count_before: game.kitaTiles.length > 0 ? game.kitaTiles.length : undefined,
          ankans_before: game.ankans.length > 0 ? game.ankans : undefined,
          dora_indicators_before:
            activeDoraIndicators.length > 1 ? activeDoraIndicators : undefined,
          was_riichi_locked: game.riichi,
          shanten_before: currentShanten,
          shanten_after: postKanSh,
          ev_computed: evComputed,
          chosen_ev: chosenEv,
          best_ev: bestEv,
          best_discard: bestDiscard,
          best_action: bestAction,
          ev_loss: evLossDelta,
          grade: turnGrade,
        };
        const nextTurnLog = [...game.turnLog, turnEntry];

        setUndoStack((prev) => [...prev, game]);
        setRedoStack([]);
        setQuizPick(null);
        setRiichiArmed(false);
        setRiichiModal(null);
        setAnkanPickerOpen(false);
        setRiichiAnkanPrompt(null);
        setManualEvTurn(null);
        playTileDiscardSound(settings.soundEnabled);

        const nextSh = await engine.computeShanten(nextAll, nextAnkans.length);
        if (dealReqId.current !== startDealId) return;
        setCurrentShanten(nextSh);

        if (nextSh === -1) {
          const scoreResult = await engine.scoreHand({
            hand14: nextAll,
            win_tile: replacement.kind,
            dora_indicators: nextDoraIndicators.map((d) => d.kind),
            uradora_indicators: nextUraIndicators.map((u) => u.kind),
            is_riichi: game.riichi,
            is_double_riichi: game.riichiIsDouble,
            is_ippatsu: false, // Own Kan + Rinshan breaks Ippatsu
            is_haitei: false,
            is_rinshan: true,
            is_tenhou: false,
            kita_dora: game.kitaTiles.length,
            ankans: nextAnkanKinds,
            ankan_akadora: nextAnkanAka,
            rules: settings.rules,
          });
          if (dealReqId.current !== startDealId) return;
          playTsumoWinSound(settings.soundEnabled);
          setGame({
            ...game,
            hand13: remainingClosed,
            drawn: replacement,
            ankans: nextAnkans,
            kanIdx: nextKanIdx,
            rinshanIdx: nextRinshanIdx,
            lastDrawWasRinshan: true,
            ippatsuCanceled: game.ippatsuCanceled || game.riichi,
            tenpaiTurn: game.tenpaiTurn ?? game.turn,
            shantenByTurn: [...game.shantenByTurn, -1],
            turnLog: nextTurnLog,
            totalEvLoss: game.totalEvLoss + evLossDelta,
            finished: 'win',
            scoreResult,
          });
          return;
        }

        setCursorIdx(remainingClosed.length);
        setGame({
          ...game,
          hand13: remainingClosed,
          drawn: replacement,
          ankans: nextAnkans,
          kanIdx: nextKanIdx,
          rinshanIdx: nextRinshanIdx,
          lastDrawWasRinshan: true,
          ippatsuCanceled: game.ippatsuCanceled || game.riichi,
          turnLog: nextTurnLog,
          totalEvLoss: game.totalEvLoss + evLossDelta,
        });
      } finally {
        if (dealReqId.current === startDealId) {
          actionBusyRef.current = false;
        }
      }
    },
    [
      activeDoraIndicators,
      analysis,
      analysisFingerprint,
      ankanEnabled,
      computeQuizAnalysis,
      currentHandFingerprint,
      currentShanten,
      dealt,
      engine,
      game,
      lockedAnkanKinds,
      quizLocked,
      riichiAnkanPrompt,
      settings,
    ],
  );

  // Clear any open Ankan UI prompts if Ankan is disabled mid-hand (e.g. switching to Classic Solo)
  useEffect(() => {
    if (!ankanEnabled) {
      setRiichiAnkanPrompt(null);
      setAnkanPickerOpen(false);
    }
  }, [ankanEnabled]);

  // Dismiss any pinned floating popover when leaving PlayView or advancing to a new hand/turn state
  useEffect(() => {
    claimActivePopover(0);
  }, [isActive, currentHandFingerprint]);

  // Pre-warm the next scheduled draw and rinshan tile SVGs at high priority so newly drawn
  // tile faces render instantaneously without competing with EV-table thumbnail icons.
  useEffect(() => {
    if (!isActive || !game || !dealt || game.finished !== 'playing') return;
    const nextDraw = dealt.draws[game.turn];
    const nextRinshan = dealt.rinshan_draws?.[game.rinshanIdx];
    const nextKandora = dealt.kandora_indicators?.[game.kanIdx];
    preloadPriorityTiles(
      [game.drawn, nextDraw, nextRinshan, nextKandora],
      settings.tileSet,
      settings.theme,
    );
  }, [dealt, game, isActive, settings.theme, settings.tileSet]);

  // Keep latest callbacks/settings in refs so the 170ms auto-tsumogiri timer is never reset
  // by unrelated `settings` or `analysis` re-renders.
  const performDiscardRef = useRef(performDiscard);
  performDiscardRef.current = performDiscard;
  const handleKitaRef = useRef(handleKita);
  handleKitaRef.current = handleKita;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Auto-tsumogiri (with auto-Kita in 3P and pause prompt for legal Riichi Okuri-kan) after Riichi
  useEffect(() => {
    clearAutoTimer();
    if (
      !isActive ||
      !game ||
      !dealt ||
      game.finished !== 'playing' ||
      !game.riichi ||
      !game.drawn
    ) {
      return;
    }

    const drawnTile = game.drawn;
    const promptKey = `${dealt.seed}-${game.turn}-${game.kanIdx}-${drawnTile.kind}`;
    const hasDrawnQuad =
      ankanEnabled &&
      game.turn < dealt.draws.length &&
      game.ankans.length < 4 &&
      game.kanIdx < (dealt.kandora_indicators?.length ?? 0) &&
      game.rinshanIdx < (dealt.rinshan_draws?.length ?? 0) &&
      game.hand13.filter((t) => t.kind === drawnTile.kind).length === 3;

    if (
      riichiAnkanPrompt &&
      riichiAnkanPrompt.turn === game.turn &&
      riichiAnkanPrompt.kanIdx === game.kanIdx
    ) {
      return;
    }

    if (canCallKita && drawnTile.kind === TILE_NORTH) {
      autoTimerRef.current = window.setTimeout(() => {
        void handleKitaRef.current();
      }, 170);
      return clearAutoTimer;
    }

    if (hasDrawnQuad && dismissedRiichiAnkanKeyRef.current !== promptKey) {
      let cancelled = false;
      void (async () => {
        try {
          const curSettings = settingsRef.current;
          const doraKinds = activeDoraIndicators.map((d) => d.kind);
          const { vis, visAka } = buildVisibleStats(
            activeDoraIndicators,
            game.discards,
            game.kitaTiles,
            lockedAnkanFlat,
          );
          const decision = await engine.evaluateRiichiAnkan({
            hand13: game.hand13,
            drawn_tile: drawnTile,
            dora_indicators: doraKinds,
            visible_outside: vis,
            visible_akadora: visAka,
            discarded_kinds: game.discards.map((d) => d.tile.kind),
            turn: game.turn,
            kita_dora: game.kitaTiles.length,
            ankans: lockedAnkanKinds,
            ankan_akadora: lockedAnkanAka,
            is_double_riichi: game.riichiIsDouble,
            rules: curSettings.rules,
            options: buildEvOptions(curSettings, 3),
          });
          if (cancelled) return;
          if (decision.can_ankan) {
            setRiichiAnkanPrompt({
              tile: drawnTile,
              turn: game.turn,
              kanIdx: game.kanIdx,
              decision,
            });
          } else {
            dismissedRiichiAnkanKeyRef.current = promptKey;
            autoTimerRef.current = window.setTimeout(() => {
              void performDiscardRef.current(game.hand13.length, false);
            }, 170);
          }
        } catch (err) {
          if (cancelled || isAnalysisCancelledError(err)) return;
          dismissedRiichiAnkanKeyRef.current = promptKey;
          autoTimerRef.current = window.setTimeout(() => {
            void performDiscardRef.current(game.hand13.length, false);
          }, 170);
        }
      })();
      return () => {
        cancelled = true;
        clearAutoTimer();
      };
    }

    autoTimerRef.current = window.setTimeout(() => {
      void performDiscardRef.current(game.hand13.length, false);
    }, 170);
    return clearAutoTimer;
  }, [
    activeDoraIndicators,
    ankanEnabled,
    canCallKita,
    dealt,
    engine,
    game,
    isActive,
    lockedAnkanAka,
    lockedAnkanFlat,
    lockedAnkanKinds,
    riichiAnkanPrompt,
  ]);

  const syncShantenForSnapshot = useCallback(
    (snap: GameSnapshot) => {
      const seq = ++shantenSeqRef.current;
      if (snap.finished === 'win') {
        setCurrentShanten(-1);
        return;
      }
      const allTiles = snap.drawn ? [...snap.hand13, snap.drawn] : [...snap.hand13];
      const snapDealId = snap.dealId;
      void engine.computeShanten(allTiles, snap.ankans.length).then((sh) => {
        if (dealReqId.current === snapDealId && shantenSeqRef.current === seq) {
          setCurrentShanten(sh);
        }
      });
    },
    [engine],
  );

  const clearCurrentKyokuMatchResult = useCallback(
    (snap: GameSnapshot) => {
      if (snap.finished === 'playing') return;
      const seq = getWindSequence(settings.windMode, Boolean(settings.rules.sanma));
      if (seq) {
        const kIdx = Math.max(0, Math.min(seq.length - 1, settings.windKyokuIndex));
        setMatchResults((prev) => {
          if (!(kIdx in prev)) return prev;
          const next = { ...prev };
          delete next[kIdx];
          return next;
        });
      }
      if (matchEndNotifiedDealRef.current === snap.dealId) {
        matchEndNotifiedDealRef.current = -1;
      }
    },
    [settings.rules.sanma, settings.windKyokuIndex, settings.windMode],
  );

  const handleUndo = useCallback(() => {
    if (actionBusyRef.current) return;
    clearAutoTimer();
    if (undoStack.length === 0 || !game) return;
    claimActivePopover(0);

    // When currently Riichi-locked (or finished post-Riichi), jump directly back to the last
    // non-Riichi decision turn so the 170ms auto-tsumogiri loop cannot immediately hijack Undo.
    let targetIdx = undoStack.length - 1;
    if (game.riichi) {
      for (let i = undoStack.length - 1; i >= 0; i--) {
        if (!undoStack[i].riichi) {
          targetIdx = i;
          break;
        }
      }
    }
    const prev = undoStack[targetIdx];
    const skippedAfterTarget = undoStack.slice(targetIdx + 1);
    setUndoStack(undoStack.slice(0, targetIdx));
    setRedoStack((r) => [...r, game, ...skippedAfterTarget.reverse()]);
    clearCurrentKyokuMatchResult(game);
    savedDealIdRef.current = null;
    setFinishedRecord(null);
    setQuizPick(null);
    setManualEvTurn(null);
    setRiichiArmed(false);
    setAnkanPickerOpen(false);
    setRiichiAnkanPrompt(null);
    dismissedRiichiAnkanKeyRef.current = null;
    setCursorIdx(prev.drawn ? prev.hand13.length : 0);
    setGame(prev);
    syncShantenForSnapshot(prev);
  }, [clearCurrentKyokuMatchResult, game, syncShantenForSnapshot, undoStack]);

  const handleRedo = useCallback(() => {
    if (actionBusyRef.current) return;
    clearAutoTimer();
    if (redoStack.length === 0 || !game) return;
    claimActivePopover(0);

    // Mirror post-Riichi Undo: if the next redo snapshot is an intermediate Riichi-locked turn,
    // fast-forward to the final recorded outcome (or latest post-Riichi state) without wiping redoStack.
    let targetIdx = redoStack.length - 1;
    if (redoStack[targetIdx].riichi && redoStack[targetIdx].finished === 'playing') {
      let foundIdx = 0;
      for (let i = targetIdx - 1; i >= 0; i--) {
        if (!redoStack[i].riichi || redoStack[i].finished !== 'playing') {
          foundIdx = i;
          break;
        }
      }
      targetIdx = foundIdx;
    }
    const next = redoStack[targetIdx];
    const skippedForward = redoStack.slice(targetIdx + 1).reverse();
    setRedoStack(redoStack.slice(0, targetIdx));
    setUndoStack((s) => [...s, game, ...skippedForward]);
    setQuizPick(null);
    setManualEvTurn(null);
    setRiichiArmed(false);
    setAnkanPickerOpen(false);
    setRiichiAnkanPrompt(null);
    dismissedRiichiAnkanKeyRef.current = null;
    setCursorIdx(next.drawn ? next.hand13.length : 0);
    setGame(next);
    syncShantenForSnapshot(next);
  }, [game, redoStack, syncShantenForSnapshot]);

  const jumpableDiscardIndices = useMemo(() => {
    const set = new Set<number>();
    for (const snap of undoStack) {
      if (!snap.riichi) {
        set.add(snap.discards.length);
      }
    }
    return set;
  }, [undoStack]);

  const handleJumpToDiscard = useCallback(
    (discardIdx: number) => {
      if (actionBusyRef.current || !game) return;
      let targetIdx = -1;
      for (let i = undoStack.length - 1; i >= 0; i--) {
        if (undoStack[i].discards.length === discardIdx && !undoStack[i].riichi) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) return;
      clearAutoTimer();
      claimActivePopover(0);
      const targetSnap = undoStack[targetIdx];
      const skippedAfterTarget = undoStack.slice(targetIdx + 1);
      setUndoStack(undoStack.slice(0, targetIdx));
      setRedoStack((r) => [...r, game, ...skippedAfterTarget.reverse()]);
      clearCurrentKyokuMatchResult(game);
      savedDealIdRef.current = null;
      setFinishedRecord(null);
      setQuizPick(null);
      setManualEvTurn(null);
      setRiichiArmed(false);
      setAnkanPickerOpen(false);
      setRiichiAnkanPrompt(null);
      dismissedRiichiAnkanKeyRef.current = null;
      setCursorIdx(targetSnap.drawn ? targetSnap.hand13.length : 0);
      setGame(targetSnap);
      syncShantenForSnapshot(targetSnap);
    },
    [clearCurrentKyokuMatchResult, game, syncShantenForSnapshot, undoStack],
  );

  // Current-turn analysis snapshot (never show stale EV/badges from a previous turn or pre-Kita/Ankan/Undo state)
  const currentEnriched =
    analysis && game && analysisFingerprint === currentHandFingerprint ? analysis : null;
  const currentAnalysis = currentEnriched?.analysis ?? null;

  const handleRiichiJudgment = useCallback(async () => {
    if (!game || !dealt || !game.drawn || game.turn >= dealt.draws.length) return;
    const startDealId = game.dealId;
    const startFp = currentHandFingerprint;
    const all14 = [...game.hand13, game.drawn];
    // Evaluate the selected tile's post-discard hand if tenpai, or best tenpai discard
    let targetIdx = Math.min(cursorIdx, all14.length - 1);
    let candidate13 = sortTiles(all14.filter((_, idx) => idx !== targetIdx));
    let sh = await engine.computeShanten(candidate13, game.ankans.length);
    if (dealReqId.current !== startDealId || currentHandFingerprintRef.current !== startFp) return;
    if (sh !== 0) {
      // Find first tenpai discard (prefer top EV candidate from the current-turn analysis)
      const bestTenpai = currentEnriched?.candidates.find((c) => c.cand.shanten === 0)?.cand;
      if (bestTenpai) {
        const idx = all14.findIndex(
          (t) => t.kind === bestTenpai.discard.kind && t.is_red === bestTenpai.discard.is_red,
        );
        if (idx >= 0) {
          targetIdx = idx;
          candidate13 = sortTiles(all14.filter((_, i) => i !== targetIdx));
          sh = await engine.computeShanten(candidate13, game.ankans.length);
          if (dealReqId.current !== startDealId || currentHandFingerprintRef.current !== startFp)
            return;
        }
      }
    }
    if (sh !== 0) {
      onNotify(t('mahjong:toast_select_tenpai_discard'));
      return;
    }
    const { vis, visAka } = buildVisibleStats(
      activeDoraIndicators,
      game.discards,
      game.kitaTiles,
      lockedAnkanFlat,
    );
    const chosenDisc = all14[targetIdx];
    try {
      const res = await engine.evaluateRiichi({
        hand13: candidate13,
        dora_indicators: activeDoraIndicators.map((d) => d.kind),
        visible_outside: vis,
        visible_akadora: visAka | tileAkadoraBit(chosenDisc),
        discarded_kinds: [...game.discards.map((d) => d.tile.kind), chosenDisc.kind],
        turn: game.turn,
        kita_dora: game.kitaTiles.length,
        ankans: lockedAnkanKinds,
        ankan_akadora: lockedAnkanAka,
        rules: settings.rules,
        options: buildEvOptions(settings, 3),
      });
      if (dealReqId.current !== startDealId || currentHandFingerprintRef.current !== startFp) {
        return;
      }
      setRiichiModal(res);
    } catch (err) {
      if (!isAnalysisCancelledError(err)) {
        throw err;
      }
    }
  }, [
    activeDoraIndicators,
    currentEnriched,
    currentHandFingerprint,
    cursorIdx,
    dealt,
    engine,
    game,
    lockedAnkanAka,
    lockedAnkanFlat,
    lockedAnkanKinds,
    onNotify,
    settings,
    t,
  ]);

  const currentRemainingByKind = useMemo(() => {
    if (!dealt || !game || hand14.length === 0) return undefined;
    const { vis } = buildVisibleStats(
      activeDoraIndicators,
      game.discards,
      game.kitaTiles,
      lockedAnkanFlat,
    );
    return computeRemainingCounts(hand14, vis);
  }, [activeDoraIndicators, dealt, game, hand14, lockedAnkanFlat]);

  const explainContextKey = useMemo(() => {
    if (!game || !dealt) return '';
    return [
      'play',
      game.dealId,
      dealt.seed,
      currentHandFingerprint,
      settings.evModel,
      settings.deepTegawari ? '1' : '0',
      settings.maxCacheStates,
      settings.rules.preset,
      settings.rules.mode,
      settings.rules.sanma ? '3p' : '4p',
      settings.rules.sanma_kita ? 'k1' : 'k0',
      settings.rules.ankan !== false ? 'a1' : 'a0',
      settings.rules.akadora,
      settings.rules.round_wind,
      settings.rules.seat_wind,
      settings.rules.kiriage_mangan ? '1' : '0',
      settings.rules.kazoe_yakuman ? '1' : '0',
      settings.rules.double_yakuman ? '1' : '0',
      settings.rules.double_riichi ? '1' : '0',
      settings.rules.ippatsu ? '1' : '0',
      settings.rules.uradora ? '1' : '0',
      settings.rules.haitei ? '1' : '0',
      settings.rules.double_wind_pair_4fu ? '1' : '0',
      settings.rules.tenpai_exact_without_replacement ? '1' : '0',
      settings.rules.max_turns,
      settings.furitenAware ? settings.furitenK : '0',
      settings.realisticRon ? '1' : '0',
      settings.realisticFuriten ? '1' : '0',
      settings.realisticCutoff ? '1' : '0',
      settings.realisticWaitWeights ? '1' : '0',
      settings.realisticSeatAdjustments ? '1' : '0',
      settings.realisticKRiichi,
      settings.realisticKDama,
      settings.realisticIppatsuKeep,
      settings.assistShantenThreshold,
      manualEvTurn === game.turn ? 'm' : 'a',
    ].join(':');
  }, [currentHandFingerprint, dealt, game, manualEvTurn, settings]);

  const handleExplainYaku = useCallback(
    async (
      action: ExplainActionKind,
      tile: Tile,
      forceDama: boolean | null = null,
      pureDama = false,
    ): Promise<DiscardYakuBreakdown> => {
      if (!game || !dealt || !game.drawn) {
        return {
          win_prob: 0,
          avg_win_score: 0,
          avg_han: 0,
          avg_dora: 0,
          avg_akadora: 0,
          avg_uradora: 0,
          avg_kita_dora: 0,
          yaku: [],
          tenpai_prob: 0,
          avg_wait_outs: 0,
          waits: [],
        };
      }
      const all14 = [...game.hand13, game.drawn];
      const doraKinds = activeDoraIndicators.map((d) => d.kind);
      const { vis, visAka } = buildVisibleStats(
        activeDoraIndicators,
        game.discards,
        game.kitaTiles,
        lockedAnkanFlat,
      );
      const maxEvShanten = Math.max(3, settings.assistShantenThreshold);
      const evOptions = buildEvOptions(settings, maxEvShanten);
      return engine.explainDiscardYaku({
        hand14: all14,
        action,
        tile,
        dora_indicators: doraKinds,
        visible_outside: vis,
        visible_akadora: visAka,
        discarded_kinds: game.discards.map((d) => d.tile.kind),
        turn: game.turn,
        kita_dora: game.kitaTiles.length,
        ankans: lockedAnkanKinds,
        ankan_akadora: lockedAnkanAka,
        force_dama: forceDama,
        pure_dama: pureDama,
        rules: settings.rules,
        options: evOptions,
      });
    },
    [
      activeDoraIndicators,
      dealt,
      engine,
      game,
      lockedAnkanAka,
      lockedAnkanFlat,
      lockedAnkanKinds,
      settings,
    ],
  );

  const canDoubleRiichiNow = Boolean(
    settings.rules.double_riichi &&
    game &&
    !game.riichi &&
    game.turn === 1 &&
    game.kitaTiles.length === 0 &&
    game.ankans.length === 0,
  );

  const analysisPending =
    analyzing ||
    Boolean(
      isActive &&
      game &&
      dealt &&
      game.finished === 'playing' &&
      !game.riichi &&
      game.drawn &&
      !quizLocked &&
      (settings.assistEnabled || showHints || isManualEvReveal) &&
      !currentEnriched,
    );

  // Right Column: Live Exact Analytical EV Table ("What to Discard?")
  const discardTableElement = (
    <DiscardTablePanel
      settings={settings}
      analyzing={analyzing}
      isPending={analysisPending}
      quizLocked={quizLocked}
      showEvPanel={effectiveShowHints}
      currentEnriched={currentEnriched}
      currentRemainingByKind={currentRemainingByKind}
      showFuritenBadges={caps.showFuritenBadges}
      isDoubleRiichiEligible={canDoubleRiichiNow}
      explainContextKey={explainContextKey}
      onExplainYaku={handleExplainYaku}
      onToggleShowEvPanel={toggleShowHints}
      onToggleOpenEvStats={() =>
        onUpdateSettings({ showOpenEvStats: settings.showOpenEvStats === false })
      }
      onCallKita={canCallKita ? () => void handleKita() : undefined}
      onCallAnkan={ankanQuadKinds.length > 0 ? (k) => void handleAnkan(k) : undefined}
      onSelectDiscard={(tile) => {
        const tileIdx = hand14.findIndex(
          (ht) => ht.kind === tile.kind && ht.is_red === tile.is_red,
        );
        if (tileIdx >= 0 && game?.finished === 'playing' && !game.riichi) {
          const declare = riichiArmed;
          setRiichiArmed(false);
          void performDiscard(tileIdx, declare);
        }
      }}
    />
  );

  const canCheckRiichi =
    game?.finished === 'playing' &&
    !game.riichi &&
    dealt !== null &&
    game.turn < dealt.draws.length &&
    (currentShanten <= 0 || Boolean(currentAnalysis?.candidates.some((c) => c.shanten === 0)));

  const canDeclareRiichi = Boolean(canCheckRiichi);

  const tenpaiDiscardKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!currentAnalysis) return keys;
    for (const c of currentAnalysis.candidates) {
      if (c.shanten === 0) {
        keys.add(tileKey(c.discard));
      }
    }
    return keys;
  }, [currentAnalysis]);

  // Auto-disarm Riichi when turn changes, hand can no longer Riichi, or PlayView is inactive
  useEffect(() => {
    if (!isActive || !canDeclareRiichi) {
      setRiichiArmed(false);
    }
  }, [canDeclareRiichi, game?.turn, isActive]);

  // Clicking or tapping anywhere outside the hand tiles or Riichi button disarms Riichi
  useEffect(() => {
    if (!riichiArmed) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-riichi-control], [data-riichi-tile]')) return;
      setRiichiArmed(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [riichiArmed]);

  // Keyboard shortcuts matching classic HMR + modern single-key discards
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (windModalOpen || oddsModalOpen) return;
      if (riichiModal) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setRiichiModal(null);
        }
        return;
      }
      if (openModeHelp && e.key === 'Escape') {
        e.preventDefault();
        setOpenModeHelp(null);
        return;
      }
      if (ankanPickerOpen && e.key === 'Escape') {
        e.preventDefault();
        setAnkanPickerOpen(false);
        return;
      }
      if (riichiArmed && e.key === 'Escape') {
        e.preventDefault();
        setRiichiArmed(false);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      const onInteractiveControl = Boolean(target?.closest('button, a, [role="button"]'));

      if (e.key === 'F2') {
        e.preventDefault();
        void startNewHand(undefined, true, true);
        return;
      }
      if (e.key === 'F5') {
        e.preventDefault();
        const mode: PracticeMode =
          e.ctrlKey && e.shiftKey
            ? 'kokushi'
            : e.ctrlKey
              ? 'chinitsu'
              : e.shiftKey
                ? 'honitsu'
                : 'normal';
        onUpdateSettings({ rules: { ...settings.rules, mode } });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (e.key.toLowerCase() === 'a' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const next = !settings.assistEnabled;
        if (!next) {
          setManualEvTurn(null);
        }
        onUpdateSettings({ assistEnabled: next });
        onNotify(
          `${t('mahjong:assist_toggle')}: ${next ? t('common:state_on') : t('common:state_off')}`,
        );
        return;
      }
      if (e.key.toLowerCase() === 'h' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleShowHints();
        return;
      }
      if (!game || game.finished !== 'playing' || game.riichi) {
        if (riichiAnkanPrompt && game && dealt && game.riichi && game.finished === 'playing') {
          if (e.key.toLowerCase() === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            void handleAnkan(riichiAnkanPrompt.tile.kind);
            return;
          }
          if ((e.key === ' ' && !onInteractiveControl) || e.key === 'Escape') {
            e.preventDefault();
            const promptKey = `${dealt.seed}-${game.turn}-${game.kanIdx}-${riichiAnkanPrompt.tile.kind}`;
            dismissedRiichiAnkanKeyRef.current = promptKey;
            setRiichiAnkanPrompt(null);
            void performDiscard(game.hand13.length, false);
            return;
          }
        }
        if ((e.key === 'Enter' || e.key === ' ') && !onInteractiveControl) {
          if (game && game.finished !== 'playing') {
            e.preventDefault();
            void startNewHand(undefined, true, true);
          }
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCursorIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCursorIdx((i) => Math.min(hand14.length - 1, i + 1));
      } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && !onInteractiveControl)) {
        e.preventDefault();
        const declare = riichiArmed;
        setRiichiArmed(false);
        void performDiscard(cursorIdx, declare);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!canDeclareRiichi) {
          setRiichiArmed(false);
          onNotify(
            dealt && game && game.turn >= dealt.draws.length
              ? t('mahjong:toast_riichi_final_turn')
              : t('mahjong:toast_riichi_not_tenpai'),
          );
          return;
        }
        setRiichiArmed((v) => !v);
      } else if (e.key === ' ' && !onInteractiveControl) {
        e.preventDefault();
        const declare = riichiArmed;
        setRiichiArmed(false);
        void performDiscard(hand14.length - 1, declare);
      } else if (e.key.toLowerCase() === 'k' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (canCallKita) {
          e.preventDefault();
          void handleKita();
        }
      } else if (e.key.toLowerCase() === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (ankanQuadKinds.length === 1) {
          e.preventDefault();
          void handleAnkan(ankanQuadKinds[0]);
        } else if (ankanQuadKinds.length > 1) {
          e.preventDefault();
          setAnkanPickerOpen((v) => !v);
        }
      } else if (
        e.key.toLowerCase() === 'z' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        dealt &&
        game &&
        !actionBusyRef.current
      ) {
        e.preventDefault();
        setRiichiArmed(false);
        const startDealId = game.dealId;
        const startFp = currentHandFingerprintRef.current;
        void engine
          .findIsolatedHonor(
            hand14,
            activeDoraIndicators.map((d) => d.kind),
            Boolean(settings.rules.sanma),
            kitaEnabled,
          )
          .then((honorTile) => {
            if (
              dealReqId.current !== startDealId ||
              currentHandFingerprintRef.current !== startFp ||
              actionBusyRef.current
            ) {
              return;
            }
            if (!honorTile) {
              onNotify(t('mahjong:toast_no_isolated_honor'));
              return;
            }
            const idx = hand14.findIndex((t) => t.kind === honorTile.kind);
            if (idx >= 0) void performDiscard(idx, false);
          });
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        // Number row quick discards using physical `e.code` so Shift+digit triggers quick Riichi
        const codeMap: Record<string, number> = {
          Digit1: 0,
          Digit2: 1,
          Digit3: 2,
          Digit4: 3,
          Digit5: 4,
          Digit6: 5,
          Digit7: 6,
          Digit8: 7,
          Digit9: 8,
          Digit0: 9,
          Minus: 10,
          Equal: 11,
          Backspace: 12,
        };
        if (e.code in codeMap && codeMap[e.code] < hand14.length) {
          e.preventDefault();
          const declare = riichiArmed || e.shiftKey;
          setRiichiArmed(false);
          void performDiscard(codeMap[e.code], declare);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeDoraIndicators,
    ankanPickerOpen,
    ankanQuadKinds,
    canCallKita,
    canDeclareRiichi,
    cursorIdx,
    dealt,
    engine,
    game,
    hand14,
    handleAnkan,
    handleKita,
    handleRedo,
    handleUndo,
    isActive,
    kitaEnabled,
    onNotify,
    onUpdateSettings,
    openModeHelp,
    performDiscard,
    riichiAnkanPrompt,
    riichiArmed,
    riichiModal,
    settings.assistEnabled,
    settings.rules,
    startNewHand,
    t,
    toggleShowHints,
    windModalOpen,
    oddsModalOpen,
  ]);

  // Live Quiz pick feedback (grades the user's actual Discard / Riichi / Dama / Kita / Ankan choice)
  const quizFeedback = useMemo(() => {
    if (!quizPick || !currentEnriched) return null;
    if (quizPick.kind === 'kita') {
      const kita = currentEnriched.kitaCandidate;
      if (!kita || !kita.ev_computed) return null;
      return {
        label: t('mahjong:kita_short'),
        actionBadge: null as string | null,
        ev: kita.expected_score,
        evLoss: kita.ev_loss,
        grade: kita.grade,
      };
    }
    if (quizPick.kind === 'ankan') {
      const ak = currentEnriched.ankanCandidates.find((a) => a.tile.kind === quizPick.tile.kind);
      if (!ak || !ak.ev_computed) return null;
      return {
        label: kindToMpsz(ak.tile.kind, false),
        actionBadge: t('mahjong:ankan_badge'),
        ev: ak.expected_score,
        evLoss: ak.ev_loss,
        grade: ak.grade,
      };
    }
    const item = currentEnriched.candidates.find(
      (c) =>
        c.cand.discard.kind === quizPick.tile.kind &&
        c.cand.discard.is_red === quizPick.tile.is_red,
    );
    if (!item || !item.cand.ev_computed) return null;
    if (item.riichiDecision?.is_tenpai) {
      const chosenEv = quizPick.declaredRiichi
        ? item.riichiDecision.riichi_ev
        : item.riichiDecision.dama_ev;
      const evLoss = Math.max(0, currentEnriched.bestEv - chosenEv);
      return {
        label: kindToMpsz(item.cand.discard.kind, item.cand.discard.is_red),
        actionBadge: quizPick.declaredRiichi
          ? canDoubleRiichiNow
            ? t('mahjong:ev_double_riichi_badge')
            : t('mahjong:ev_riichi_badge')
          : t('mahjong:ev_dama_badge'),
        ev: chosenEv,
        evLoss,
        grade: gradeFromEvRatio(chosenEv, currentEnriched.bestEv),
      };
    }
    return {
      label: kindToMpsz(item.cand.discard.kind, item.cand.discard.is_red),
      actionBadge: null as string | null,
      ev: item.effectiveEv,
      evLoss: item.effectiveEvLoss,
      grade: item.effectiveGrade,
    };
  }, [canDoubleRiichiNow, currentEnriched, quizPick, t]);

  // Build quick lookup map from tileKey -> EnrichedDiscardCandidate for tile hint badges
  // Controlled by the Hide/Show Hints toggle so Auto-Analyze can precompute silently in the background.
  const assistByTile = useMemo(() => {
    const map = new Map<string, EnrichedDiscardCandidate>();
    if (!currentEnriched || !currentAnalysis || !game || !effectiveShowHints) {
      return map;
    }
    const isManualReveal = manualEvTurn !== null && manualEvTurn === game.turn;
    if (
      !isManualReveal &&
      quizPick === null &&
      currentAnalysis.current_shanten > settings.assistShantenThreshold
    ) {
      return map;
    }
    for (const item of currentEnriched.candidates) {
      if (item.cand.ev_computed) {
        map.set(tileKey(item.cand.discard), item);
      }
    }
    return map;
  }, [
    currentAnalysis,
    currentEnriched,
    effectiveShowHints,
    game,
    manualEvTurn,
    quizPick,
    settings.assistShantenThreshold,
  ]);

  const handleCopyMpsz = async () => {
    if (hand14.length === 0) return;
    const str = await engine.formatMpsz(hand14);
    try {
      await navigator.clipboard.writeText(str);
      onNotify(`${t('common:copied_toast')} (${str})`);
    } catch {
      onNotify(`MPSZ: ${str}`);
    }
  };

  const handleShareUrl = async (quizMode: boolean) => {
    if (!dealt || !game || hand14.length === 0) return;
    const handMpsz = game.drawn
      ? `${await engine.formatMpsz(game.hand13)}${kindToMpsz(game.drawn.kind, game.drawn.is_red)}`
      : await engine.formatMpsz(game.hand13);
    const doraMpsz = activeDoraIndicators.map((d) => kindToMpsz(d.kind, d.is_red)).join('');
    const discardsMpsz = game.discards.map((d) => kindToMpsz(d.tile.kind, d.tile.is_red)).join('');
    const ankansMpsz = encodeAnkansMpsz(game.ankans);
    const curEvModel = effectiveEvModel(settings);
    // Locked Ankans are only valid in Realistic share URLs with Ankan-enabled preset.
    const shareEvModel = ankansMpsz && curEvModel === 'solo' ? 'realistic_4p' : curEvModel;
    const sharePreset =
      ankansMpsz && settings.rules.preset === 'classic_hmr' ? 'custom' : settings.rules.preset;
    const url = encodeQuizUrl({
      handMpsz,
      doraMpsz,
      turn: game.turn,
      preset: sharePreset,
      quiz: quizMode,
      discardsMpsz: discardsMpsz || undefined,
      mode: settings.rules.mode,
      evModel: shareEvModel,
      roundWind: settings.rules.round_wind,
      seatWind: settings.rules.seat_wind,
      sanma: settings.rules.sanma || undefined,
      kitaCount: game.kitaTiles.length > 0 ? game.kitaTiles.length : undefined,
      ankansMpsz: ankansMpsz || undefined,
    });
    try {
      await navigator.clipboard.writeText(url);
      onNotify(quizMode ? t('common:copied_quiz_toast') : t('common:copied_position_toast'));
    } catch {
      onNotify(t('common:toast_clipboard_unavailable'));
    }
  };

  return (
    <div
      className="grid grid-cols-1 gap-4 xl:grid-cols-12 xl:items-start"
      onMouseDown={(e) => {
        // Middle-click anywhere on play surface advances to next hand (HMR parity)
        if (e.button === 1 && !windModalOpen && !riichiModal && !oddsModalOpen) {
          e.preventDefault();
          void startNewHand(undefined, true, true);
        }
      }}
    >
      {/* Left / Primary Solo Table */}
      <div className="space-y-4 xl:col-span-7">
        {/* Top Toolbar: Mode Pills + Controls */}
        <PlayToolbar
          settings={settings}
          openModeHelp={openModeHelp}
          canUndo={undoStack.length > 0}
          canRedo={redoStack.length > 0}
          lastSavedRecord={lastSavedRecord}
          onUpdateSettings={onUpdateSettings}
          onOpenModeHelp={openModeHelpNow}
          onScheduleCloseModeHelp={scheduleCloseModeHelp}
          onCancelCloseModeHelp={cancelCloseModeHelp}
          onToggleModeHelp={(id) => {
            cancelCloseModeHelp();
            const recentHover = modeHelpHoverOpenedAtRef.current;
            if (recentHover && recentHover.id === id && Date.now() - recentHover.at < 350) {
              modeHelpHoverOpenedAtRef.current = null;
              setOpenModeHelp(id);
              return;
            }
            modeHelpHoverOpenedAtRef.current = null;
            setOpenModeHelp((cur) => (cur === id ? null : id));
          }}
          onCloseModeHelp={() => setOpenModeHelp(null)}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onCopyMpsz={() => void handleCopyMpsz()}
          onSharePosition={() => void handleShareUrl(false)}
          onShareQuiz={() => void handleShareUrl(true)}
          onReviewRecord={onReviewRecord}
          onNextHand={() => void startNewHand(undefined, true, true)}
        />

        {/* Dismissable Realistic (4P / 3P Houou) Mode Explainer Banner */}
        {effectiveEvModel(settings) === 'realistic_4p' && !settings.realisticBannerDismissed && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-sky-400/45 bg-sky-500/15 px-3.5 py-2.5 text-xs shadow-sm">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5 font-bold">
                <span className="rounded bg-sky-400 px-1.5 py-0.5 text-[10px] font-extrabold text-slate-950">
                  {settings.rules.sanma ? 'HOUOU 3P' : 'HOUOU 4P'}
                </span>
                <span>
                  {settings.rules.sanma
                    ? t('mahjong:realistic_banner_3p_title')
                    : t('mahjong:realistic_banner_title')}
                </span>
              </div>
              <p className="leading-relaxed opacity-85">
                {settings.rules.sanma
                  ? t('mahjong:realistic_banner_3p_body')
                  : t('mahjong:realistic_banner_body')}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onUpdateSettings({ realisticBannerDismissed: true })}
              aria-label={t('common:btn_dismiss')}
              title={t('common:btn_dismiss')}
              className="futari-btn-secondary inline-flex h-6 w-6 shrink-0 items-center justify-center p-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Spoiler-Free Quiz Banner */}
        {quizLocked && (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium ${
              settings.theme === 'light'
                ? 'border-amber-500/50 bg-amber-100/90 text-amber-950'
                : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
            }`}
          >
            <span>{t('mahjong:editor_quiz_banner')}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void startNewHand(undefined, true)}
                className={`rounded border px-2.5 py-1 text-xs font-semibold cursor-pointer ${
                  settings.theme === 'light'
                    ? 'border-amber-700/35 bg-white/80 text-amber-950 hover:bg-white'
                    : 'border-amber-300/40 bg-black/25 text-amber-100 hover:bg-black/40'
                }`}
              >
                {t('mahjong:editor_quiz_exit')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setQuizLocked(false);
                  if (game) {
                    setManualEvTurn(game.turn);
                  }
                }}
                className="rounded bg-amber-400 px-2.5 py-1 text-xs font-bold text-slate-950 hover:bg-amber-300 cursor-pointer"
              >
                {t('mahjong:editor_quiz_reveal')}
              </button>
            </div>
          </div>
        )}

        {quizFeedback && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500/15 px-4 py-2.5 text-sm">
            <div>
              <span className="font-bold">{t('mahjong:quiz_your_pick')}: </span>
              <span className="font-mono font-bold">{quizFeedback.label}</span>
              {quizFeedback.actionBadge && (
                <span className="ms-1 text-xs font-bold opacity-90">
                  ({quizFeedback.actionBadge})
                </span>
              )}{' '}
              —{' '}
              {t('mahjong:quiz_grade_summary', {
                grade: GRADE_SYMBOLS[quizFeedback.grade],
                ev: Math.round(quizFeedback.ev).toLocaleString(),
                loss: Math.round(quizFeedback.evLoss),
              })}
            </div>
            <button
              type="button"
              onClick={() => setQuizPick(null)}
              className="text-xs underline opacity-80 hover:opacity-100 cursor-pointer"
            >
              {t('common:btn_dismiss')}
            </button>
          </div>
        )}

        {/* Felt Table Surface */}
        <div className="futari-table relative rounded-2xl border border-white/15 p-2.5 sm:p-4 md:p-5 shadow-2xl">
          {/* Status Header: Turn, Shanten, Dora / Uradora */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="inline-flex items-center rounded-full border border-white/10 bg-black/35 p-0.5 text-xs font-bold tracking-wide tabular-nums">
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={undoStack.length === 0}
                  title={t('mahjong:play_prev_turn_tooltip')}
                  aria-label={t('mahjong:play_prev_turn_tooltip')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/15 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="px-2">
                  {t('mahjong:turn_counter', {
                    turn: game?.turn ?? 1,
                    max: dealt?.draws.length ?? settings.rules.max_turns,
                  })}
                </span>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={redoStack.length === 0}
                  title={t('mahjong:play_next_turn_tooltip')}
                  aria-label={t('mahjong:play_next_turn_tooltip')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/15 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
              <span className="rounded-full bg-emerald-500/20 border border-emerald-400/30 px-3 py-1 text-xs font-semibold text-emerald-200">
                {currentShanten === -1
                  ? t('mahjong:status_agari')
                  : currentShanten === 0
                    ? t('mahjong:status_tenpai')
                    : t('mahjong:status_shanten', { count: currentShanten })}
              </span>
              {game?.riichi && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-bold ${
                    game.riichiIsDouble
                      ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                      : 'bg-rose-500/25 border-rose-400/40 text-rose-200'
                  }`}
                >
                  <Flame className="h-3.5 w-3.5" />
                  {game.riichiIsDouble
                    ? t('mahjong:status_double_riichi_locked')
                    : t('mahjong:status_riichi_locked')}
                </span>
              )}
              {caps.showFuritenBadges && game?.riichi && game.riichiFuriten && (
                <span className="rounded-full border border-amber-400/60 bg-amber-500/25 px-2.5 py-1 text-xs font-extrabold tracking-wide text-amber-200">
                  {t('mahjong:furiten_badge')}
                </span>
              )}
              <TableWindBadge
                roundWind={settings.rules.round_wind}
                seatWind={settings.rules.seat_wind}
                windMode={settings.windMode}
                windKyokuIndex={settings.windKyokuIndex}
                sanma={Boolean(settings.rules.sanma)}
                onClick={() => setWindModalOpen(true)}
              />
              <span className="rounded-full border border-white/10 bg-black/25 px-2.5 py-0.5 text-[11px] font-medium text-slate-200/85">
                {t(`mahjong:preset_${settings.rules.preset}`)}
              </span>
            </div>

            {/* Dora + Uradora Indicators */}
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-black/30 px-3 py-1.5"
              dir="ltr"
            >
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium opacity-75">
                  <Term
                    id="dora"
                    label={t('mahjong:dora_indicator')}
                    showTooltip={settings.glossaryTooltips}
                  />
                  :
                </span>
                <div className="flex items-center gap-0.5">
                  {activeDoraIndicators.map((ind, idx) => (
                    <TileView
                      key={`dora-ind-${idx}-${ind.kind}-${ind.is_red}`}
                      tile={ind}
                      size="sm"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium opacity-75">
                  <Term
                    id="uradora"
                    label={t('mahjong:uradora_indicator')}
                    showTooltip={settings.glossaryTooltips}
                  />
                  :
                </span>
                <div className="flex items-center gap-0.5">
                  {activeUradoraIndicators.map((ind, idx) => (
                    <TileView
                      key={`ura-ind-${idx}-${ind.kind}-${ind.is_red}`}
                      tile={ind}
                      faceDown={
                        !(game?.finished === 'win' && game.riichi && settings.rules.uradora)
                      }
                      size="sm"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      tileBack={settings.tileBack}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  ))}
                </div>
              </div>
              {kitaEnabled && (
                <div className="flex items-center gap-1.5 border-l border-white/15 pl-3">
                  <span className="text-[11px] font-semibold text-amber-200/90">
                    {t('mahjong:kita_zone_label')}
                    {(game?.kitaTiles.length ?? 0) > 0 ? ` ×${game?.kitaTiles.length}` : ':'}
                  </span>
                  {(game?.kitaTiles.length ?? 0) > 0 ? (
                    <div className="flex items-center gap-0.5">
                      {game?.kitaTiles.map((kt, idx) => (
                        <TileView
                          key={`kita-${idx}`}
                          tile={kt}
                          size="xs"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                        />
                      ))}
                    </div>
                  ) : (
                    <span className="text-[11px] opacity-45">0</span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 6-Tile-Per-Row Discard River */}
          <div className="mb-6 min-h-[136px] rounded-xl bg-black/20 p-3" dir="ltr">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] opacity-60">
              <span>{t('mahjong:discards_river')}</span>
              <span className="hidden sm:inline">{t('mahjong:controls_hint_desktop')}</span>
              <span className="sm:hidden">{t('mahjong:controls_hint_mobile')}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {[0, 6, 12, 18].map((rowStart) => {
                const slice = game?.discards.slice(rowStart, rowStart + 6) ?? [];
                if (slice.length === 0 && rowStart > 0) return null;
                return (
                  <div key={rowStart} className="flex flex-wrap items-center gap-1">
                    {slice.map((entry, idx) => {
                      const globalIdx = rowStart + idx;
                      const canJump = jumpableDiscardIndices.has(globalIdx);
                      if (canJump) {
                        return (
                          <button
                            key={`${rowStart}-${idx}-${entry.tile.kind}`}
                            type="button"
                            onClick={() => handleJumpToDiscard(globalIdx)}
                            title={t('mahjong:river_jump_tooltip', { turn: entry.turn })}
                            aria-label={t('mahjong:river_jump_tooltip', { turn: entry.turn })}
                            className="inline-flex rounded transition hover:-translate-y-0.5 hover:ring-2 hover:ring-emerald-300/80 focus:outline-none focus:ring-2 focus:ring-emerald-300 cursor-pointer"
                          >
                            <TileView
                              tile={entry.tile}
                              size="sm"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                              rotated={entry.isRiichi}
                            />
                          </button>
                        );
                      }
                      return (
                        <TileView
                          key={`${rowStart}-${idx}-${entry.tile.kind}`}
                          tile={entry.tile}
                          size="sm"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                          rotated={entry.isRiichi}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Hand Completion Overlay (Win or Draw) */}
          {game && game.finished !== 'playing' && (
            <HandCompletionBanner
              finished={game.finished}
              scoreResult={game.scoreResult}
              currentShanten={currentShanten}
              turnLog={game.turnLog}
              totalEvLoss={game.totalEvLoss}
              finishedRecord={finishedRecord}
              matchResults={matchResults}
              settings={settings}
              onReviewRecord={onReviewRecord}
              onNextHand={() => void startNewHand(undefined, true, true)}
            />
          )}

          {/* Armed Riichi Prompt Banner */}
          {riichiArmed && (
            <div
              className={`mb-2 flex items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                canDoubleRiichiNow
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-100'
                  : 'border-rose-400/60 bg-rose-500/20 text-rose-100'
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <Flame
                  className={`h-3.5 w-3.5 ${canDoubleRiichiNow ? 'text-amber-300' : 'text-rose-300'}`}
                />
                {canDoubleRiichiNow
                  ? t('mahjong:double_riichi_armed_banner')
                  : t('mahjong:riichi_armed_banner')}
              </span>
            </div>
          )}

          {/* Riichi Okuri-kan Prompt Banner */}
          {riichiAnkanPrompt && game && dealt && (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-400/60 bg-violet-500/20 px-3.5 py-2 text-xs font-semibold text-violet-100 shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  {t('mahjong:ankan_riichi_prompt', {
                    tile: kindToMpsz(riichiAnkanPrompt.tile.kind, false),
                  })}
                </span>
                {effectiveShowHints && (
                  <span className="rounded bg-black/30 px-2 py-0.5 text-[11px] font-normal text-violet-200 tabular-nums">
                    {t('mahjong:ankan_badge')}{' '}
                    {Math.round(riichiAnkanPrompt.decision.ankan_ev).toLocaleString()} vs{' '}
                    {t('mahjong:ankan_tsumogiri_btn')}{' '}
                    {Math.round(riichiAnkanPrompt.decision.tsumogiri_ev).toLocaleString()} (
                    {riichiAnkanPrompt.decision.ev_diff >= 0 ? '+' : ''}
                    {Math.round(riichiAnkanPrompt.decision.ev_diff)} EV)
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleAnkan(riichiAnkanPrompt.tile.kind)}
                  className="rounded-lg bg-violet-400 px-3 py-1 text-xs font-bold text-slate-950 hover:bg-violet-300 cursor-pointer"
                >
                  {t('mahjong:btn_ankan')} ({kindToMpsz(riichiAnkanPrompt.tile.kind, false)}) [N]
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const promptKey = `${dealt.seed}-${game.turn}-${game.kanIdx}-${riichiAnkanPrompt.tile.kind}`;
                    dismissedRiichiAnkanKeyRef.current = promptKey;
                    setRiichiAnkanPrompt(null);
                    void performDiscard(game.hand13.length, false);
                  }}
                  className="futari-btn-secondary px-2.5 py-1 text-xs"
                >
                  {t('mahjong:ankan_tsumogiri_btn')} (Space)
                </button>
              </div>
            </div>
          )}

          {/* Player Closed Hand Rack + Locked Ankan Melds */}
          <div className="pb-5 pt-4" dir="ltr">
            <div className="mx-auto flex w-full flex-nowrap items-end justify-center gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-4">
              {hand14.map((tile, idx) => {
                const assistInfo = assistByTile.get(tileKey(tile));
                const riichiHighlight =
                  riichiArmed && tenpaiDiscardKeys.size > 0
                    ? tenpaiDiscardKeys.has(tileKey(tile))
                      ? 'valid'
                      : 'dimmed'
                    : undefined;
                return (
                  <TileView
                    key={`${idx}-${tile.kind}-${tile.is_red}`}
                    tile={tile}
                    size="hand"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                    selected={game?.finished === 'playing' && !game.riichi && cursorIdx === idx}
                    isDrawnGap={Boolean(game?.drawn) && idx === hand14.length - 1}
                    interactive={game?.finished === 'playing' && !game.riichi}
                    assistGrade={assistInfo?.effectiveGrade}
                    assistEvLoss={assistInfo?.effectiveEvLoss}
                    assistBadgeStyle={settings.assistBadgeStyle}
                    furitenRisk={
                      caps.showFuritenBadges ? classifyFuritenRisk(assistInfo?.cand) : undefined
                    }
                    furitenProb={caps.showFuritenBadges ? assistInfo?.cand.furiten_prob : undefined}
                    riichiHighlight={riichiHighlight}
                    shortcutLabel={
                      idx === hand14.length - 1 && game?.drawn ? '↵' : SHORTCUT_KEYS[idx]
                    }
                    onClick={() => {
                      const declare = riichiArmed;
                      setRiichiArmed(false);
                      setCursorIdx(idx);
                      void performDiscard(idx, declare);
                    }}
                    onContextMenu={() => {
                      setRiichiArmed(false);
                      setCursorIdx(idx);
                      void performDiscard(idx, true);
                    }}
                    onLongPress={() => {
                      setRiichiArmed(false);
                      setCursorIdx(idx);
                      void performDiscard(idx, true);
                    }}
                  />
                );
              })}
            </div>
            {(game?.ankans.length ?? 0) > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-center gap-3">
                {game?.ankans.map((quad, qIdx) => (
                  <div
                    key={`ankan-meld-${qIdx}-${quad[0].kind}`}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-violet-400/30 bg-black/25 px-2 py-1"
                    title={`${t('mahjong:ankan_badge')} (${kindToMpsz(quad[0].kind, false)})`}
                  >
                    {quad.map((qt, tIdx) => (
                      <TileView
                        key={`ak-${qIdx}-${tIdx}-${qt.is_red}`}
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
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Action Bar below Hand */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (game) {
                    setManualEvTurn(game.turn);
                  }
                }}
                disabled={game?.finished !== 'playing' || game?.riichi || quizLocked}
                className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-40"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {t('mahjong:btn_what_to_discard')}
              </button>
              <button
                type="button"
                onClick={() => void handleRiichiJudgment()}
                disabled={!canCheckRiichi || quizLocked}
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-40"
              >
                <HelpCircle className="h-3.5 w-3.5" />
                {canDoubleRiichiNow
                  ? t('mahjong:btn_double_riichi_check')
                  : t('mahjong:btn_riichi_check')}
              </button>
              <button
                type="button"
                onClick={() => setOddsModalOpen(true)}
                disabled={
                  game?.finished !== 'playing' ||
                  !game?.drawn ||
                  quizLocked ||
                  (game?.ankans.length ?? 0) > 0
                }
                title={
                  (game?.ankans.length ?? 0) > 0
                    ? t('mahjong:odds_disabled_ankan_tooltip')
                    : t('mahjong:odds_modal_title')
                }
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-40"
              >
                <Dice5 className="h-3.5 w-3.5 text-amber-400" />
                {t('mahjong:btn_yaku_odds')}
              </button>
              <button
                type="button"
                data-riichi-control
                aria-pressed={riichiArmed}
                onClick={() => setRiichiArmed((v) => !v)}
                disabled={!canDeclareRiichi}
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold text-white shadow transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                  riichiArmed
                    ? 'bg-rose-500 ring-2 ring-amber-300 shadow-lg shadow-rose-500/40'
                    : canDoubleRiichiNow
                      ? 'bg-rose-600 ring-1 ring-amber-300/80 hover:bg-rose-500'
                      : 'bg-rose-600 hover:bg-rose-500'
                }`}
              >
                {riichiArmed ? (
                  <>
                    <Flame className="h-3.5 w-3.5" />
                    {canDoubleRiichiNow
                      ? t('mahjong:btn_cancel_double_riichi')
                      : t('mahjong:btn_cancel_riichi')}
                  </>
                ) : (
                  <>
                    {canDoubleRiichiNow
                      ? t('mahjong:btn_declare_double_riichi')
                      : t('mahjong:btn_declare_riichi')}{' '}
                    (↑)
                  </>
                )}
              </button>
              {kitaEnabled && (
                <button
                  type="button"
                  onClick={() => void handleKita()}
                  disabled={!canCallKita}
                  title={t('mahjong:kita_btn_tooltip')}
                  className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold shadow transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                    canCallKita
                      ? 'bg-amber-400 text-slate-950 ring-1 ring-amber-200/80 hover:bg-amber-300'
                      : 'bg-amber-500/20 text-amber-100'
                  }`}
                >
                  {t('mahjong:btn_kita')} (K)
                </button>
              )}
              {ankanEnabled && ankanQuadKinds.length > 0 && (
                <div className="relative inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (ankanQuadKinds.length === 1) {
                        void handleAnkan(ankanQuadKinds[0]);
                      } else {
                        setAnkanPickerOpen((v) => !v);
                      }
                    }}
                    title={t('mahjong:ankan_btn_tooltip')}
                    className="inline-flex items-center gap-1 rounded-lg bg-violet-400 px-3 py-1.5 text-xs font-bold text-slate-950 shadow ring-1 ring-violet-200/80 transition hover:bg-violet-300 cursor-pointer"
                  >
                    {t('mahjong:btn_ankan')}
                    {ankanQuadKinds.length === 1
                      ? ` (${kindToMpsz(ankanQuadKinds[0], false)})`
                      : ''}{' '}
                    (N)
                  </button>
                  {ankanPickerOpen && ankanQuadKinds.length > 1 && (
                    <div className="flex items-center gap-1 rounded-lg border border-violet-400/50 bg-slate-950/95 px-2 py-1 shadow-xl">
                      {ankanQuadKinds.map((qk) => (
                        <button
                          key={`pick-ankan-${qk}`}
                          type="button"
                          onClick={() => void handleAnkan(qk)}
                          className="rounded bg-violet-500/30 px-2 py-0.5 text-xs font-bold text-violet-100 hover:bg-violet-400 hover:text-slate-950 cursor-pointer"
                        >
                          {kindToMpsz(qk, false)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Assist & EV Controls */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5"
                  title={t('mahjong:assist_toggle_tooltip')}
                >
                  <input
                    type="checkbox"
                    checked={settings.assistEnabled}
                    onChange={(e) => {
                      const next = e.target.checked;
                      if (!next) {
                        setManualEvTurn(null);
                      }
                      onUpdateSettings({ assistEnabled: next });
                    }}
                    className="rounded accent-emerald-500"
                  />
                  <span>{t('mahjong:assist_toggle')} (A)</span>
                </label>

                <label className="inline-flex items-center gap-1.5">
                  <span className={settings.assistEnabled ? 'opacity-75' : 'opacity-40'}>≤</span>
                  <select
                    value={settings.assistShantenThreshold}
                    disabled={!settings.assistEnabled}
                    onChange={(e) =>
                      onUpdateSettings({ assistShantenThreshold: Number(e.target.value) })
                    }
                    className="futari-select text-xs disabled:opacity-45"
                    aria-label={t('mahjong:assist_threshold')}
                  >
                    <option value={0}>{t('mahjong:status_shanten', { count: 0 })}</option>
                    <option value={1}>{t('mahjong:status_shanten', { count: 1 })}</option>
                    <option value={2}>{t('mahjong:status_shanten', { count: 2 })}</option>
                    <option value={3}>{t('mahjong:status_shanten', { count: 3 })}</option>
                  </select>
                </label>

                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={settings.deepTegawari}
                    onChange={(e) => onUpdateSettings({ deepTegawari: e.target.checked })}
                    className="rounded accent-emerald-500"
                  />
                  <span>{t('mahjong:tegawari_toggle')}</span>
                </label>

                {effectiveEvModel(settings) === 'realistic_4p' ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title={t('mahjong:realistic_opt_furiten_hint')}
                    >
                      <input
                        type="checkbox"
                        checked={settings.realisticFuriten}
                        onChange={(e) => onUpdateSettings({ realisticFuriten: e.target.checked })}
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_furiten')}</span>
                    </label>

                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title={t('mahjong:realistic_opt_ron_hint')}
                    >
                      <input
                        type="checkbox"
                        checked={settings.realisticRon}
                        onChange={(e) => onUpdateSettings({ realisticRon: e.target.checked })}
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_ron')}</span>
                    </label>

                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title={t('mahjong:realistic_opt_cutoff_hint')}
                    >
                      <input
                        type="checkbox"
                        checked={settings.realisticCutoff}
                        onChange={(e) => onUpdateSettings({ realisticCutoff: e.target.checked })}
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_cutoff')}</span>
                    </label>
                  </div>
                ) : (
                  <div className="inline-flex items-center gap-1.5">
                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title={t('mahjong:furiten_k_help')}
                    >
                      <input
                        type="checkbox"
                        checked={settings.furitenAware}
                        onChange={(e) => onUpdateSettings({ furitenAware: e.target.checked })}
                        className="rounded accent-amber-400"
                      />
                      <span>{t('mahjong:furiten_toggle')}</span>
                    </label>
                    {settings.furitenAware && (
                      <select
                        value={settings.furitenK}
                        onChange={(e) => onUpdateSettings({ furitenK: Number(e.target.value) })}
                        className="futari-select py-0.5 text-xs tabular-nums"
                        aria-label={t('mahjong:furiten_k_label')}
                        title={t('mahjong:furiten_k_help')}
                      >
                        <option value={2.0}>k=2.0</option>
                        <option value={2.5}>k=2.5</option>
                        <option value={3.0}>k=3.0</option>
                        <option value={3.5}>k=3.5</option>
                        <option value={4.0}>k=4.0</option>
                      </select>
                    )}
                  </div>
                )}
              </div>

              {effectiveEvModel(settings) === 'realistic_4p' ? (
                <p className="text-[11px] leading-snug text-sky-200/85">
                  {(() => {
                    const isSanma = Boolean(settings.rules.sanma);
                    const isDealer = settings.rules.seat_wind === 'east';
                    const kRiichi = effectiveRealisticKRiichi(
                      settings.realisticKRiichi,
                      isSanma,
                      isDealer,
                      settings.realisticSeatAdjustments,
                    ).toFixed(1);
                    const kDama = effectiveRealisticK(settings.realisticKDama, isSanma).toFixed(1);
                    const ippatsu = Math.round(settings.realisticIppatsuKeep * 100);
                    if (isSanma) {
                      return t('mahjong:realistic_calibration_3p_summary', {
                        kRiichi,
                        kDama,
                        ippatsu,
                      });
                    }
                    if (settings.realisticSeatAdjustments) {
                      return t('mahjong:realistic_calibration_4p_seat_summary', {
                        seat: isDealer ? t('mahjong:wind_dealer') : t('mahjong:wind_non_dealer'),
                        kRiichi,
                        kDama,
                        ippatsu,
                      });
                    }
                    return t('mahjong:realistic_calibration_summary', {
                      kRiichi,
                      kDama,
                      ippatsu,
                    });
                  })()}
                </p>
              ) : (
                settings.furitenAware && (
                  <p className="text-[11px] leading-snug text-amber-200/80">
                    {t('mahjong:furiten_k_help')}
                  </p>
                )
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Right Column: Live Exact Analytical EV Table ("What to Discard?") */}
      {discardTableElement}

      {/* What are the odds...? Yaku Chasing Modal */}
      {oddsModalOpen &&
        dealt &&
        game &&
        game.drawn &&
        (() => {
          const { vis, visAka } = buildVisibleStats(
            activeDoraIndicators,
            game.discards,
            game.kitaTiles,
            lockedAnkanFlat,
          );
          const optimalEv =
            currentEnriched &&
            (currentEnriched.candidates.some((c) => c.cand.ev_computed) ||
              currentEnriched.kitaCandidate?.ev_computed ||
              currentEnriched.ankanCandidates.some((a) => a.ev_computed))
              ? currentEnriched.bestEv
              : null;
          return (
            <YakuOddsModal
              hand14={[...game.hand13, game.drawn]}
              doraIndicators={activeDoraIndicators}
              visibleOutside={vis}
              visibleAkadora={visAka}
              discardedKinds={game.discards.map((d) => d.tile.kind)}
              turn={game.turn}
              maxTurns={dealt.draws.length}
              kitaDora={game.kitaTiles.length}
              rules={settings.rules}
              settings={settings}
              optimalEv={optimalEv}
              theme={settings.theme}
              tileSet={settings.tileSet}
              indicesMode={settings.tileIndices}
              colorblindMarkers={settings.colorblindMarkers}
              onClose={() => setOddsModalOpen(false)}
            />
          );
        })()}

      {/* Table & Seat Wind Picker Modal */}
      {windModalOpen && (
        <TableWindModal
          roundWind={settings.rules.round_wind}
          seatWind={settings.rules.seat_wind}
          windMode={settings.windMode}
          windKyokuIndex={settings.windKyokuIndex}
          sanma={Boolean(settings.rules.sanma)}
          theme={settings.theme}
          tileSet={settings.tileSet}
          indicesMode={settings.tileIndices}
          colorblindMarkers={settings.colorblindMarkers}
          onChange={({ round_wind, seat_wind, windMode, windKyokuIndex, resetMatch }) => {
            if (resetMatch) {
              setMatchResults({});
            }
            onUpdateSettings({
              ...(windMode !== undefined ? { windMode } : {}),
              ...(windKyokuIndex !== undefined ? { windKyokuIndex } : {}),
              rules: {
                ...settings.rules,
                round_wind,
                seat_wind,
              },
            });
          }}
          onClose={() => setWindModalOpen(false)}
        />
      )}

      {/* Riichi vs Dama Judgment Modal */}
      {riichiModal && (
        <RiichiJudgmentModal
          decision={riichiModal}
          isDoubleRiichi={canDoubleRiichiNow}
          showFuritenBadges={caps.showFuritenBadges}
          theme={settings.theme}
          onClose={() => setRiichiModal(null)}
        />
      )}
    </div>
  );
};
