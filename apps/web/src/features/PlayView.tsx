import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Copy,
  Dice5,
  Flame,
  HelpCircle,
  History,
  RotateCcw,
  RotateCw,
  Share2,
  SkipForward,
  Sparkles,
  Trophy,
  X,
} from 'lucide-react';
import { getEngine } from '../engine/adapter';
import {
  classifyFuritenRisk,
  encodeQuizUrl,
  getKyokuSlot,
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
  type HandRecord,
  type PracticeMode,
  type RiichiDecisionResult,
  type ScoreResult,
  type Tile,
  type TurnActionKind,
  type TurnLogEntry,
} from '../engine/types';
import {
  computeRemainingCountsAfterDiscard,
  enrichAnalysisWithRiichi,
  type EnrichedDiscardCandidate,
  type EnrichedHandAnalysis,
} from '../engine/riichiAnalysis';
import type { AppSettings } from '../storage/db';
import { buildEvOptions, saveHandRecord, updateHandRecord } from '../storage/db';
import { TileView } from '../components/TileView';
import { UkeirePopover } from '../components/UkeirePopover';
import { TableWindBadge, TableWindModal } from '../components/TableWindBadge';
import { YakuOddsModal } from '../components/YakuOddsModal';
import { playRiichiSound, playTileDiscardSound, playTsumoWinSound } from '../components/sound';
import { Term } from '../i18n/Term';

interface DiscardEntry {
  tile: Tile;
  isRiichi: boolean;
  turn: number;
}

interface GameSnapshot {
  hand13: Tile[];
  drawn: Tile | null;
  turn: number;
  discards: DiscardEntry[];
  riichi: boolean;
  riichiFuriten: boolean;
  riichiTurn: number | null;
  tenpaiTurn: number | null;
  shantenByTurn: number[];
  turnLog: TurnLogEntry[];
  totalEvLoss: number;
  finished: 'playing' | 'win' | 'draw';
  scoreResult: ScoreResult | null;
}

interface PlayViewProps {
  isActive?: boolean;
  resetNonce?: number;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  externalScenario: { scenario: CustomScenario; quizMode: boolean; nonce: number } | null;
  onNotify: (msg: string) => void;
  onHandSaved: (saved: HandRecord) => void;
  onReviewRecord: (record: HandRecord) => void;
  lastSavedRecord: HandRecord | null;
}

type ModeHelpId = 'normal' | 'realistic_4p' | 'chinitsu' | 'honitsu' | 'kokushi';

function clearUrlHashIfPresent(): void {
  if (typeof window !== 'undefined' && window.location.hash) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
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
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [showEvPanel, setShowEvPanel] = useState<boolean>(true);
  const [manualEvTurn, setManualEvTurn] = useState<number | null>(null);
  const [riichiArmed, setRiichiArmed] = useState<boolean>(false);
  const [riichiModal, setRiichiModal] = useState<RiichiDecisionResult | null>(null);
  const [windModalOpen, setWindModalOpen] = useState<boolean>(false);
  const [oddsModalOpen, setOddsModalOpen] = useState<boolean>(false);
  const [openModeHelp, setOpenModeHelp] = useState<ModeHelpId | null>(null);
  const [quizLocked, setQuizLocked] = useState<boolean>(false);
  const [quizPickedTile, setQuizPickedTile] = useState<Tile | null>(null);
  const [currentShanten, setCurrentShanten] = useState<number>(3);
  const [finishedRecord, setFinishedRecord] = useState<HandRecord | null>(null);
  const [matchResults, setMatchResults] = useState<
    Record<number, { won: boolean; tenpai: boolean; score: number; evLoss: number; evAnalyzed: boolean }>
  >({});

  const analysisReqId = useRef<number>(0);
  const dealReqId = useRef<number>(0);
  const autoTimerRef = useRef<number | null>(null);
  const modeHelpTimerRef = useRef<number | null>(null);
  const modeHelpHoverOpenedAtRef = useRef<{ id: ModeHelpId; at: number } | null>(null);
  const savedHandRef = useRef<boolean>(false);
  const savedHandIdRef = useRef<number | null>(null);
  const matchEndNotifiedDealRef = useRef<number>(-1);
  const initialMountRef = useRef<boolean>(true);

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

  const buildVisibleStats = useCallback(
    (doraInd: Tile, discards: DiscardEntry[]) => {
      const vis = new Array<number>(34).fill(0);
      let visAka = 0;
      vis[doraInd.kind] += 1;
      visAka |= tileAkadoraBit(doraInd);
      for (const d of discards) {
        vis[d.tile.kind] += 1;
        visAka |= tileAkadoraBit(d.tile);
      }
      return { vis, visAka };
    },
    [],
  );

  useEffect(() => {
    setMatchResults({});
  }, [settings.windMode]);

  const startNewHand = useCallback(
    async (
      custom?: { scenario: CustomScenario; quizMode: boolean },
      clearHash = false,
      advanceWind = false,
    ) => {
      const reqId = ++dealReqId.current;
      clearAutoTimer();
      savedHandRef.current = false;
      savedHandIdRef.current = null;
      if (!custom && clearHash) {
        clearUrlHashIfPresent();
      }
      setAnalysis(null);
      setManualEvTurn(null);
      setRiichiArmed(false);
      setRiichiModal(null);
      setOddsModalOpen(false);
      setUndoStack([]);
      setRedoStack([]);
      setQuizPickedTile(null);
      setFinishedRecord(null);

      let effectiveRules = settings.rules;
      if (!custom && advanceWind) {
        if (settings.windMode === 'random') {
          const rolled = pickRandomWinds();
          effectiveRules = { ...settings.rules, ...rolled };
          onUpdateSettings({ rules: effectiveRules });
        } else {
          const seq = getWindSequence(settings.windMode);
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
                  ? 'Started a new Tonpuu (East 1)!'
                  : 'Started a new Hanchan (East 1)!',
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
      const d = await engine.dealHand(effectiveRules, seed);
      if (dealReqId.current !== reqId) return;

      if (custom) {
        const sc = custom.scenario;
        const handTiles = sc.hand.slice(0, 14);
        const h13 = sortTiles(handTiles.slice(0, 13));
        const drawn = handTiles.length >= 14 ? handTiles[13] : d.draws[0] ?? null;
        const doraInd = sc.dora_indicators[0] ?? d.dora_indicator;
        // Filter remaining draws so tiles already placed in custom hand/dora/discards can't exceed 4 copies
        const placedCounts = new Array<number>(34).fill(0);
        let placedRed = 0;
        for (const t of [...h13, ...(drawn ? [drawn] : []), doraInd, ...sc.discards]) {
          placedCounts[t.kind] += 1;
          placedRed |= tileAkadoraBit(t);
        }
        const safeFutureDraws: Tile[] = [];
        for (const cand of d.draws) {
          const rBit = tileAkadoraBit(cand);
          if (placedCounts[cand.kind] >= 4) continue;
          if (rBit !== 0 && (placedRed & rBit) !== 0) continue;
          placedCounts[cand.kind] += 1;
          placedRed |= rBit;
          safeFutureDraws.push(cand);
        }
        const customDealt: DealtHand = {
          ...d,
          hand13: h13,
          dora_indicator: doraInd,
          draws: drawn ? [drawn, ...safeFutureDraws.slice(0, Math.max(0, d.draws.length - 1))] : safeFutureDraws,
        };
        const all14 = drawn ? [...h13, drawn] : h13;
        const sh = await engine.computeShanten(all14);
        const mpsz = await engine.formatMpsz(h13);
        if (dealReqId.current !== reqId) return;

        setDealt(customDealt);
        setStartingShanten(sh);
        setCurrentShanten(sh);
        setInitialMpsz(mpsz);
        setQuizLocked(custom.quizMode);
        setShowEvPanel(!custom.quizMode);
        setCursorIdx(drawn ? 13 : 0);
        setGame({
          hand13: h13,
          drawn,
          turn: sc.turn,
          discards: sc.discards.map((tile, idx) => ({ tile, isRiichi: false, turn: idx + 1 })),
          riichi: false,
          riichiFuriten: false,
          riichiTurn: null,
          tenpaiTurn: sh <= 0 ? sc.turn : null,
          shantenByTurn: [],
          turnLog: [],
          totalEvLoss: 0,
          finished: sh === -1 ? 'win' : 'playing',
          scoreResult: null,
        });
        return;
      }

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
      setCursorIdx(13);
      setGame({
        hand13: h13,
        drawn: firstDraw,
        turn: 1,
        discards: [],
        riichi: false,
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
    void startNewHand(undefined, true, false);
    return clearAutoTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.rules.mode, settings.rules.akadora]);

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

  // Run analysis automatically when Assist Mode or EV panel is active (unless quiz-locked)
  const runAnalysis = useCallback(
    async (forceDeep = false) => {
      if (!game || !dealt || game.finished !== 'playing' || !game.drawn) return;
      const reqId = ++analysisReqId.current;
      setAnalyzing(true);
      try {
        const all14 = [...game.hand13, game.drawn];
        const { vis, visAka } = buildVisibleStats(dealt.dora_indicator, game.discards);
        const maxEvShanten = forceDeep
          ? 3
          : quizLocked || !settings.assistEnabled
            ? -1
            : settings.assistShantenThreshold;
        const evOptions = buildEvOptions(settings, maxEvShanten, 300_000);
        const discardsBeforeKinds = game.discards.map((d) => d.tile.kind);
        const res = await engine.analyzeDiscards({
          hand14: all14,
          dora_indicators: [dealt.dora_indicator.kind],
          visible_outside: vis,
          visible_akadora: visAka,
          discarded_kinds: discardsBeforeKinds,
          turn: game.turn,
          rules: settings.rules,
          options: evOptions,
        });
        if (analysisReqId.current !== reqId) return;
        const enriched = await enrichAnalysisWithRiichi({
          engine,
          analysis: res,
          hand14: all14,
          doraIndicators: [dealt.dora_indicator.kind],
          visibleOutside: vis,
          visibleAkadora: visAka,
          discardsBeforeKinds,
          turn: game.turn,
          canRiichi: !game.riichi && game.turn < dealt.draws.length,
          rules: settings.rules,
          options: evOptions,
        });
        if (analysisReqId.current === reqId) {
          setAnalysis(enriched);
          setCurrentShanten(res.current_shanten);
        }
      } finally {
        if (analysisReqId.current === reqId) {
          setAnalyzing(false);
        }
      }
    },
    [buildVisibleStats, dealt, engine, game, quizLocked, settings],
  );

  useEffect(() => {
    if (!game || !dealt || game.finished !== 'playing' || !game.drawn) return;
    if (game.riichi) return;
    const isManualReveal = manualEvTurn !== null && manualEvTurn === game.turn;
    if (settings.assistEnabled || showEvPanel || isManualReveal) {
      void runAnalysis(isManualReveal);
    }
  }, [
    game?.turn,
    game?.finished,
    game?.riichi,
    dealt?.seed,
    manualEvTurn,
    settings.assistEnabled,
    settings.assistShantenThreshold,
    settings.deepTegawari,
    settings.evModel,
    settings.furitenAware,
    settings.furitenK,
    settings.realisticFuriten,
    settings.realisticRon,
    settings.realisticCutoff,
    settings.realisticKRiichi,
    settings.realisticKDama,
    settings.realisticIppatsuKeep,
    settings.rules.preset,
    settings.rules.round_wind,
    settings.rules.seat_wind,
    settings.rules.kiriage_mangan,
    settings.rules.double_riichi,
    settings.rules.ippatsu,
    settings.rules.uradora,
    settings.rules.tenpai_exact_without_replacement,
    settings.rules.max_turns,
    showEvPanel,
    quizLocked,
    runAnalysis,
  ]);

  // Persist completed hand to IndexedDB once
  useEffect(() => {
    if (!game || !dealt || game.finished === 'playing' || savedHandRef.current) return;
    if (quizLocked || quizPickedTile) return; // Don't pollute player stats with single-shot quiz puzzles
    savedHandRef.current = true;

    const counts = new Array<number>(34).fill(0);
    for (const t of hand14) counts[t.kind] += 1;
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

    const seq = getWindSequence(settings.windMode);
    if (seq) {
      const kIdx = Math.max(0, Math.min(seq.length - 1, settings.windKyokuIndex));
      const evAnalyzed = game.turnLog.some((tr) => !tr.was_riichi_locked && tr.ev_computed);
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
        onNotify(
          settings.windMode === 'tonpuu'
            ? 'Tonpuu complete (E1–E4)! Click Next Hand to start a new Tonpuu.'
            : 'Hanchan complete (E1–S4)! Click Next Hand to start a new Hanchan.',
        );
      }
    }

    const currentDealReq = dealReqId.current;
    const existingId = savedHandIdRef.current;
    if (existingId !== null && existingId >= 0) {
      const updated: HandRecord = { ...record, id: existingId };
      void updateHandRecord(updated).then(() => {
        if (dealReqId.current !== currentDealReq) return;
        setFinishedRecord(updated);
        onHandSaved(updated);
      });
    } else {
      void saveHandRecord(record).then((id) => {
        if (dealReqId.current !== currentDealReq) return;
        if (id >= 0) {
          savedHandIdRef.current = id;
        }
        const saved: HandRecord = { ...record, id };
        setFinishedRecord(saved);
        onHandSaved(saved);
      });
    }
  }, [
    dealt,
    game,
    hand14,
    initialMpsz,
    onHandSaved,
    onNotify,
    quizLocked,
    quizPickedTile,
    settings.activeProfileId,
    settings.rules.mode,
    settings.rules.preset,
    settings.rules.round_wind,
    settings.rules.seat_wind,
    settings.windKyokuIndex,
    settings.windMode,
    startingShanten,
  ]);

  const performDiscard = useCallback(
    async (indexIn14: number, declareRiichi = false) => {
      if (!game || !dealt || game.finished !== 'playing' || !game.drawn) return;
      const all14 = [...game.hand13, game.drawn];
      if (indexIn14 < 0 || indexIn14 >= all14.length) return;
      const discarded = all14[indexIn14];

      // Spoiler-Free Quiz Mode reveal on first discard
      if (quizLocked) {
        let enrichedRes =
          analysis &&
          analysis.analysis.turn === game.turn &&
          analysis.candidates.some((c) => c.cand.ev_computed)
            ? analysis
            : null;
        if (!enrichedRes) {
          const { vis, visAka } = buildVisibleStats(dealt.dora_indicator, game.discards);
          const evOptions = buildEvOptions(settings, 3, 300_000);
          const discardsBeforeKinds = game.discards.map((d) => d.tile.kind);
          const res = await engine.analyzeDiscards({
            hand14: all14,
            dora_indicators: [dealt.dora_indicator.kind],
            visible_outside: vis,
            visible_akadora: visAka,
            discarded_kinds: discardsBeforeKinds,
            turn: game.turn,
            rules: settings.rules,
            options: evOptions,
          });
          enrichedRes = await enrichAnalysisWithRiichi({
            engine,
            analysis: res,
            hand14: all14,
            doraIndicators: [dealt.dora_indicator.kind],
            visibleOutside: vis,
            visibleAkadora: visAka,
            discardsBeforeKinds,
            turn: game.turn,
            canRiichi: !game.riichi && game.turn < dealt.draws.length,
            rules: settings.rules,
            options: evOptions,
          });
          setAnalysis(enrichedRes);
        }
        const match = enrichedRes.candidates.find(
          (c) =>
            c.cand.discard.kind === discarded.kind && c.cand.discard.is_red === discarded.is_red,
        );
        setQuizLocked(false);
        setManualEvTurn(game.turn);
        setShowEvPanel(true);
        setQuizPickedTile(match ? match.cand.discard : discarded);
        playTileDiscardSound(settings.soundEnabled);
        return;
      }

      const remaining13 = sortTiles(all14.filter((_, idx) => idx !== indexIn14));
      const postShanten = await engine.computeShanten(remaining13);

      // Cannot declare Riichi if post-discard hand is not Tenpai
      const canRiichi = declareRiichi && !game.riichi && postShanten === 0 && game.turn < dealt.draws.length;
      if (declareRiichi && !canRiichi && !game.riichi) {
        onNotify('Cannot declare Riichi: hand is not Tenpai after this discard.');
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

      if (analysis && analysis.analysis.turn === game.turn && !game.riichi) {
        const item = analysis.candidates.find(
          (c) =>
            c.cand.discard.kind === discarded.kind && c.cand.discard.is_red === discarded.is_red,
        );
        if (item && item.cand.ev_computed) {
          evComputed = true;
          bestEv = analysis.bestEv;
          bestDiscard = analysis.bestCandidate?.cand.discard ?? null;
          bestAction = analysis.bestCandidate?.recommendedAction;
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
      }

      const turnEntry: TurnLogEntry = {
        turn: game.turn,
        hand13: [...game.hand13],
        drawn: game.drawn,
        discards_before: [...game.discards],
        chosen_discard: discarded,
        declared_riichi: canRiichi,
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
      setRiichiModal(null);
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
        analysis && analysis.analysis.turn === game.turn
          ? analysis.candidates.find(
              (c) =>
                c.cand.discard.kind === discarded.kind &&
                c.cand.discard.is_red === discarded.is_red,
            )?.cand
          : undefined;
      const nextRiichiFuriten = game.riichi
        ? game.riichiFuriten
        : canRiichi && Boolean(chosenCandidate?.is_furiten);
      const nextRiichiTurn = canRiichi ? game.turn : game.riichiTurn;
      const nextTenpaiTurn =
        game.tenpaiTurn ?? (postShanten === 0 ? game.turn : null);

      const nextTurn = game.turn + 1;
      const maxDraws = dealt.draws.length;

      // Exhaustive draw after final turn's discard
      if (nextTurn > maxDraws) {
        setCurrentShanten(postShanten);
        setGame({
          hand13: remaining13,
          drawn: null,
          turn: game.turn,
          discards: nextDiscards,
          riichi: nextRiichi,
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
      const nextSh = await engine.computeShanten(nextAll14);
      setCurrentShanten(nextSh);

      if (nextSh === -1) {
        const isIppatsu =
          nextRiichi && nextRiichiTurn !== null && nextTurn === nextRiichiTurn + 1;
        const scoreResult = await engine.scoreHand({
          hand14: nextAll14,
          win_tile: nextDraw.kind,
          dora_indicators: [dealt.dora_indicator.kind],
          uradora_indicators: [dealt.uradora_indicator.kind],
          is_riichi: nextRiichi,
          is_double_riichi: nextRiichi && nextRiichiTurn === 1,
          is_ippatsu: isIppatsu,
          is_haitei: nextTurn === maxDraws,
          is_tenhou: false,
          rules: settings.rules,
        });
        playTsumoWinSound(settings.soundEnabled);
        setGame({
          hand13: remaining13,
          drawn: nextDraw,
          turn: nextTurn,
          discards: nextDiscards,
          riichi: nextRiichi,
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

      setCursorIdx(13);
      setGame({
        hand13: remaining13,
        drawn: nextDraw,
        turn: nextTurn,
        discards: nextDiscards,
        riichi: nextRiichi,
        riichiFuriten: nextRiichiFuriten,
        riichiTurn: nextRiichiTurn,
        tenpaiTurn: nextTenpaiTurn,
        shantenByTurn: nextShantenByTurn,
        turnLog: nextTurnLog,
        totalEvLoss: game.totalEvLoss + evLossDelta,
        finished: 'playing',
        scoreResult: null,
      });
    },
    [
      analysis,
      buildVisibleStats,
      currentShanten,
      dealt,
      engine,
      game,
      onNotify,
      quizLocked,
      settings,
    ],
  );

  // Auto-tsumogiri loop after Riichi is declared
  useEffect(() => {
    clearAutoTimer();
    if (!isActive || !game || !dealt || game.finished !== 'playing' || !game.riichi || !game.drawn) {
      return;
    }
    autoTimerRef.current = window.setTimeout(() => {
      void performDiscard(13, false);
    }, 170);
    return clearAutoTimer;
  }, [isActive, game, dealt, performDiscard]);

  const handleUndo = useCallback(() => {
    clearAutoTimer();
    if (undoStack.length === 0 || !game) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s, game]);
    savedHandRef.current = false;
    setFinishedRecord(null);
    setManualEvTurn(null);
    setRiichiArmed(false);
    setGame(prev);
  }, [game, undoStack]);

  const handleRedo = useCallback(() => {
    clearAutoTimer();
    if (redoStack.length === 0 || !game) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, game]);
    setManualEvTurn(null);
    setRiichiArmed(false);
    setGame(next);
  }, [game, redoStack]);

  const handleRiichiJudgment = useCallback(async () => {
    if (!game || !dealt || !game.drawn) return;
    const all14 = [...game.hand13, game.drawn];
    // Evaluate the selected tile's post-discard 13-tile hand if tenpai, or best tenpai discard
    let targetIdx = cursorIdx;
    let candidate13 = sortTiles(all14.filter((_, idx) => idx !== targetIdx));
    let sh = await engine.computeShanten(candidate13);
    if (sh !== 0) {
      // Find first tenpai discard (prefer top EV candidate)
      const bestTenpai = analysis?.candidates.find((c) => c.cand.shanten === 0)?.cand;
      if (bestTenpai) {
        targetIdx = all14.findIndex(
          (t) => t.kind === bestTenpai.discard.kind && t.is_red === bestTenpai.discard.is_red,
        );
        if (targetIdx >= 0) {
          candidate13 = sortTiles(all14.filter((_, idx) => idx !== targetIdx));
          sh = 0;
        }
      }
    }
    if (sh !== 0) {
      onNotify('Select a discard that leaves your hand in Tenpai to compare Riichi vs. Dama.');
      return;
    }
    const { vis, visAka } = buildVisibleStats(dealt.dora_indicator, game.discards);
    const chosenDisc = all14[targetIdx];
    const res = await engine.evaluateRiichi({
      hand13: candidate13,
      dora_indicators: [dealt.dora_indicator.kind],
      visible_outside: vis,
      visible_akadora: visAka,
      discarded_kinds: [...game.discards.map((d) => d.tile.kind), chosenDisc.kind],
      turn: game.turn,
      rules: settings.rules,
      options: buildEvOptions(settings, 3, 300_000),
    });
    setRiichiModal(res);
  }, [analysis, buildVisibleStats, cursorIdx, dealt, engine, game, onNotify, settings]);

  // Current-turn analysis snapshot (never show stale EV/badges from a previous turn)
  const currentEnriched =
    analysis && game && analysis.analysis.turn === game.turn ? analysis : null;
  const currentAnalysis = currentEnriched?.analysis ?? null;

  const currentRemainingByKind = useMemo(() => {
    if (!dealt || !game || hand14.length === 0) return undefined;
    const { vis } = buildVisibleStats(dealt.dora_indicator, game.discards);
    return computeRemainingCountsAfterDiscard(hand14, hand14[0], vis);
  }, [buildVisibleStats, dealt, game, hand14]);

  const canCheckRiichi =
    game?.finished === 'playing' &&
    !game.riichi &&
    (currentShanten <= 0 || Boolean(currentAnalysis?.candidates.some((c) => c.shanten === 0)));

  const canDeclareRiichi =
    Boolean(canCheckRiichi) &&
    game !== null &&
    dealt !== null &&
    game.turn < dealt.draws.length;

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
    if (!isActive || !canDeclareRiichi || quizLocked) {
      setRiichiArmed(false);
    }
  }, [canDeclareRiichi, game?.turn, isActive, quizLocked]);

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
      if (riichiArmed && e.key === 'Escape') {
        e.preventDefault();
        setRiichiArmed(false);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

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
        onNotify(`Assist Mode: ${next ? 'ON' : 'OFF'}`);
        return;
      }
      if (!game || game.finished !== 'playing' || game.riichi) {
        if (e.key === 'Enter' || e.key === ' ') {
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
      } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
        e.preventDefault();
        const declare = riichiArmed;
        setRiichiArmed(false);
        void performDiscard(cursorIdx, declare);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (quizLocked) return;
        if (!canDeclareRiichi) {
          setRiichiArmed(false);
          onNotify('Cannot declare Riichi: hand is not in Tenpai.');
          return;
        }
        setRiichiArmed((v) => !v);
      } else if (e.key === ' ') {
        e.preventDefault();
        const declare = riichiArmed;
        setRiichiArmed(false);
        void performDiscard(hand14.length - 1, declare);
      } else if (e.key.toLowerCase() === 'z' && !e.ctrlKey && !e.metaKey && dealt) {
        e.preventDefault();
        setRiichiArmed(false);
        void engine
          .findIsolatedHonor(hand14, [dealt.dora_indicator.kind])
          .then((honorTile) => {
            if (!honorTile) {
              onNotify('No isolated non-dora honor tile to auto-discard.');
              return;
            }
            const idx = hand14.findIndex((t) => t.kind === honorTile.kind);
            if (idx >= 0) void performDiscard(idx, false);
          });
      } else if (e.key.toLowerCase() === 'h') {
        e.preventDefault();
        setShowEvPanel((v) => !v);
      } else {
        // Number row quick discards: 1..9 -> 0..8, 0 -> 9, - -> 10, = -> 11, Backspace -> 12
        const map: Record<string, number> = {
          '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6, '8': 7, '9': 8,
          '0': 9, '-': 10, '=': 11, Backspace: 12,
        };
        if (e.key in map && map[e.key] < hand14.length) {
          e.preventDefault();
          const declare = riichiArmed || e.shiftKey;
          setRiichiArmed(false);
          void performDiscard(map[e.key], declare);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    canDeclareRiichi,
    cursorIdx,
    dealt,
    engine,
    game,
    hand14,
    handleRedo,
    handleUndo,
    isActive,
    onNotify,
    onUpdateSettings,
    openModeHelp,
    performDiscard,
    quizLocked,
    riichiArmed,
    riichiModal,
    settings.assistEnabled,
    settings.rules,
    startNewHand,
    windModalOpen,
    oddsModalOpen,
  ]);

  // Live Quiz pick feedback (re-evaluates automatically whenever EV toggles change)
  const quizFeedback = useMemo(() => {
    if (!quizPickedTile || !currentEnriched) return null;
    return (
      currentEnriched.candidates.find(
        (c) =>
          c.cand.discard.kind === quizPickedTile.kind &&
          c.cand.discard.is_red === quizPickedTile.is_red,
      ) ?? null
    );
  }, [currentEnriched, quizPickedTile]);

  // Build quick lookup map from tileKey -> EnrichedDiscardCandidate for Assist Badges
  const assistByTile = useMemo(() => {
    const map = new Map<string, EnrichedDiscardCandidate>();
    if (!currentEnriched || !currentAnalysis || !game || !settings.assistEnabled || quizLocked) {
      return map;
    }
    const isManualReveal = manualEvTurn !== null && manualEvTurn === game.turn;
    if (!isManualReveal && currentAnalysis.current_shanten > settings.assistShantenThreshold) {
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
    game,
    manualEvTurn,
    quizLocked,
    settings.assistEnabled,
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

  const handleShareQuiz = async () => {
    if (!dealt || !game || hand14.length === 0) return;
    const handMpsz = await engine.formatMpsz(hand14);
    const doraMpsz = kindToMpsz(dealt.dora_indicator.kind, dealt.dora_indicator.is_red);
    const discardsMpsz = game.discards
      .map((d) => kindToMpsz(d.tile.kind, d.tile.is_red))
      .join('');
    const url = encodeQuizUrl({
      handMpsz,
      doraMpsz,
      turn: game.turn,
      preset: settings.rules.preset,
      quiz: true,
      discardsMpsz: discardsMpsz || undefined,
      mode: settings.rules.mode,
      evModel: settings.evModel,
      roundWind: settings.rules.round_wind,
      seatWind: settings.rules.seat_wind,
    });
    try {
      await navigator.clipboard.writeText(url);
      onNotify('Copied spoiler-free Quiz link to clipboard!');
    } catch {
      onNotify('Clipboard unavailable on this origin.');
    }
  };

  return (
    <div
      className="grid grid-cols-1 gap-4 xl:grid-cols-12"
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
        <div className="futari-panel relative z-30 flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                {
                  id: 'realistic_4p' as ModeHelpId,
                  label: t('mahjong:mode_realistic_4p'),
                  active: settings.rules.mode === 'normal' && settings.evModel === 'realistic_4p',
                  accent: 'sky' as const,
                  onSelect: () =>
                    onUpdateSettings({
                      evModel: 'realistic_4p',
                      rules: { ...settings.rules, mode: 'normal' },
                    }),
                },
                {
                  id: 'normal' as ModeHelpId,
                  label: t('mahjong:mode_normal'),
                  active: settings.rules.mode === 'normal' && settings.evModel === 'solo',
                  accent: 'emerald' as const,
                  onSelect: () =>
                    onUpdateSettings({
                      evModel: 'solo',
                      rules: { ...settings.rules, mode: 'normal' },
                    }),
                },
                {
                  id: 'chinitsu' as ModeHelpId,
                  label: t('mahjong:mode_chinitsu'),
                  active: settings.rules.mode === 'chinitsu',
                  accent: 'emerald' as const,
                  onSelect: () =>
                    onUpdateSettings({
                      evModel: 'solo',
                      rules: { ...settings.rules, mode: 'chinitsu' },
                    }),
                },
                {
                  id: 'honitsu' as ModeHelpId,
                  label: t('mahjong:mode_honitsu'),
                  active: settings.rules.mode === 'honitsu',
                  accent: 'emerald' as const,
                  onSelect: () =>
                    onUpdateSettings({
                      evModel: 'solo',
                      rules: { ...settings.rules, mode: 'honitsu' },
                    }),
                },
                {
                  id: 'kokushi' as ModeHelpId,
                  label: t('mahjong:mode_kokushi'),
                  active: settings.rules.mode === 'kokushi',
                  accent: 'emerald' as const,
                  onSelect: () =>
                    onUpdateSettings({
                      evModel: 'solo',
                      rules: { ...settings.rules, mode: 'kokushi' },
                    }),
                },
              ]
            ).map((item) => (
              <div key={item.id} className="inline-flex h-7 items-stretch" data-mode-help>
                <button
                  type="button"
                  onClick={item.onSelect}
                  className={`inline-flex h-full items-center rounded-l-lg px-2.5 text-xs font-semibold leading-none transition cursor-pointer ${
                    item.active
                      ? item.accent === 'sky'
                        ? 'bg-sky-400 text-slate-950 shadow'
                        : 'bg-emerald-500 text-slate-950 shadow'
                      : 'bg-white/5 hover:bg-white/15'
                  }`}
                >
                  {item.label}
                </button>
                <button
                  type="button"
                  aria-label={`About ${item.label}`}
                  aria-expanded={openModeHelp === item.id}
                  onPointerEnter={(e) => {
                    if (e.pointerType !== 'touch') {
                      openModeHelpNow(item.id);
                    }
                  }}
                  onPointerLeave={(e) => {
                    if (e.pointerType !== 'touch') {
                      scheduleCloseModeHelp();
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    cancelCloseModeHelp();
                    const recentHover = modeHelpHoverOpenedAtRef.current;
                    if (recentHover && recentHover.id === item.id && Date.now() - recentHover.at < 350) {
                      modeHelpHoverOpenedAtRef.current = null;
                      setOpenModeHelp(item.id);
                      return;
                    }
                    modeHelpHoverOpenedAtRef.current = null;
                    setOpenModeHelp((cur) => (cur === item.id ? null : item.id));
                  }}
                  className={`inline-flex h-full items-center justify-center rounded-r-lg border-l border-black/15 px-1.5 text-xs font-bold leading-none transition cursor-pointer ${
                    item.active
                      ? item.accent === 'sky'
                        ? 'bg-sky-500/90 text-slate-950 hover:bg-sky-300'
                        : 'bg-emerald-600/90 text-slate-950 hover:bg-emerald-400'
                      : 'bg-white/10 hover:bg-white/20'
                  }`}
                >
                  <HelpCircle className="h-3.5 w-3.5 shrink-0" />
                </button>
              </div>
            ))}
          </div>

          {openModeHelp && (
            <div
              role="tooltip"
              data-mode-help
              onMouseEnter={cancelCloseModeHelp}
              onMouseLeave={scheduleCloseModeHelp}
              className={`absolute left-2 right-2 top-full z-50 mt-2 sm:left-3 sm:right-auto sm:w-96 rounded-xl border bg-slate-950/95 p-3.5 text-xs text-slate-100 shadow-2xl backdrop-blur ${
                openModeHelp === 'realistic_4p' ? 'border-sky-400/55' : 'border-emerald-400/50'
              }`}
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span
                  className={`font-bold ${
                    openModeHelp === 'realistic_4p' ? 'text-sky-300' : 'text-emerald-300'
                  }`}
                >
                  {t(`mahjong:mode_help_${openModeHelp}_title`)}
                </span>
                <button
                  type="button"
                  onClick={() => setOpenModeHelp(null)}
                  aria-label={t('common:btn_close')}
                  className="rounded p-0.5 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="leading-relaxed text-slate-200/95">
                {t(`mahjong:mode_help_${openModeHelp}_body`)}
              </p>
              {openModeHelp === 'realistic_4p' &&
                settings.evModel === 'realistic_4p' &&
                settings.realisticBannerDismissed && (
                  <button
                    type="button"
                    onClick={() => {
                      onUpdateSettings({ realisticBannerDismissed: false });
                      setOpenModeHelp(null);
                    }}
                    className="mt-2 inline-block text-[11px] font-semibold text-sky-300 underline hover:text-sky-200 cursor-pointer"
                  >
                    {t('mahjong:realistic_show_banner_again')}
                  </button>
                )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleUndo}
              disabled={undoStack.length === 0}
              title="Undo (Ctrl+Z)"
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('common:btn_undo')}
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={redoStack.length === 0}
              title="Redo (Ctrl+Shift+Z)"
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleCopyMpsz()}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
            >
              <Copy className="h-3.5 w-3.5" />
              {t('common:btn_copy_mpsz')}
            </button>
            <button
              type="button"
              onClick={() => void handleShareQuiz()}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
            >
              <Share2 className="h-3.5 w-3.5" />
              {t('common:btn_share_quiz')}
            </button>
            {lastSavedRecord && (
              <button
                type="button"
                onClick={() => onReviewRecord(lastSavedRecord)}
                className={`futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs ${
                  settings.theme === 'light' ? 'text-amber-800' : 'text-amber-200'
                }`}
              >
                <History className="h-3.5 w-3.5" />
                {t('mahjong:btn_last_run')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void startNewHand(undefined, true, true)}
              className="futari-btn-primary inline-flex items-center gap-1 px-3 py-1 text-xs"
            >
              <SkipForward className="h-3.5 w-3.5" />
              {t('common:btn_new_hand')} (F2)
            </button>
          </div>
        </div>

        {/* Dismissable Realistic (4P / Houou) Mode Explainer Banner */}
        {settings.rules.mode === 'normal' &&
          settings.evModel === 'realistic_4p' &&
          !settings.realisticBannerDismissed && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-sky-400/45 bg-sky-500/15 px-3.5 py-2.5 text-xs shadow-sm">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5 font-bold">
                  <span className="rounded bg-sky-400 px-1.5 py-0.5 text-[10px] font-extrabold text-slate-950">
                    HOUOU 4P
                  </span>
                  <span>{t('mahjong:realistic_banner_title')}</span>
                </div>
                <p className="leading-relaxed opacity-85">
                  {t('mahjong:realistic_banner_body')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onUpdateSettings({ realisticBannerDismissed: true })}
                aria-label="Dismiss Realistic 4P explainer"
                title="Dismiss (hover or click ? next to Realistic 4P to read again)"
                className="futari-btn-secondary inline-flex h-6 w-6 shrink-0 items-center justify-center p-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

        {/* Spoiler-Free Quiz Banner */}
        {quizLocked && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/40 bg-amber-500/15 px-4 py-2.5 text-sm font-medium text-amber-200">
            <span>{t('mahjong:editor_quiz_banner')}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void startNewHand(undefined, true)}
                className="rounded border border-amber-300/40 bg-black/25 px-2.5 py-1 text-xs font-semibold text-amber-100 hover:bg-black/40 cursor-pointer"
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
                  setShowEvPanel(true);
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
              <span className="font-bold">Your pick: </span>
              <span className="font-mono font-bold">
                {kindToMpsz(quizFeedback.cand.discard.kind, quizFeedback.cand.discard.is_red)}
              </span>
              {quizFeedback.recommendedAction !== 'discard' && (
                <span className="ms-1 text-xs font-bold opacity-90">
                  ({quizFeedback.recommendedAction === 'riichi' ? 'Riichi' : 'Dama'})
                </span>
              )}{' '}
              — Grade <span className="font-bold">{GRADE_SYMBOLS[quizFeedback.effectiveGrade]}</span>{' '}
              (EV {Math.round(quizFeedback.effectiveEv)} pts, Loss{' '}
              <span className="tabular-nums font-semibold">
                -{Math.round(quizFeedback.effectiveEvLoss)}
              </span>
              )
            </div>
            <button
              type="button"
              onClick={() => setQuizPickedTile(null)}
              className="text-xs underline opacity-80 hover:opacity-100 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Felt Table Surface */}
        <div className="futari-table relative rounded-2xl border border-white/15 p-2.5 sm:p-4 md:p-5 shadow-2xl">
          {/* Status Header: Turn, Shanten, Dora / Uradora */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="rounded-full bg-black/35 px-3 py-1 text-xs font-bold tracking-wide tabular-nums">
                {t('mahjong:turn_counter', {
                  turn: game?.turn ?? 1,
                  max: dealt?.draws.length ?? settings.rules.max_turns,
                })}
              </span>
              <span className="rounded-full bg-emerald-500/20 border border-emerald-400/30 px-3 py-1 text-xs font-semibold text-emerald-200">
                {currentShanten === -1
                  ? t('mahjong:status_agari')
                  : currentShanten === 0
                    ? t('mahjong:status_tenpai')
                    : t('mahjong:status_shanten', { count: currentShanten })}
              </span>
              {game?.riichi && (
                <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/25 border border-rose-400/40 px-3 py-1 text-xs font-bold text-rose-200">
                  <Flame className="h-3.5 w-3.5" />
                  {t('mahjong:status_riichi_locked')}
                </span>
              )}
              {game?.riichi && game.riichiFuriten && (
                <span className="rounded-full border border-amber-400/60 bg-amber-500/25 px-2.5 py-1 text-xs font-extrabold tracking-wide text-amber-200">
                  {t('mahjong:furiten_badge')}
                </span>
              )}
              <TableWindBadge
                roundWind={settings.rules.round_wind}
                seatWind={settings.rules.seat_wind}
                windMode={settings.windMode}
                windKyokuIndex={settings.windKyokuIndex}
                onClick={() => setWindModalOpen(true)}
              />
              <span className="rounded-full border border-white/10 bg-black/25 px-2.5 py-0.5 text-[11px] font-medium text-slate-200/85">
                {t(`mahjong:preset_${settings.rules.preset}`)}
              </span>
            </div>

            {/* Dora + Uradora Indicators */}
            <div className="flex items-center gap-3 rounded-xl bg-black/30 px-3 py-1.5" dir="ltr">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium opacity-75">
                  <Term id="dora" showTooltip={settings.glossaryTooltips} />:
                </span>
                {dealt && (
                  <TileView
                    tile={dealt.dora_indicator}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-medium opacity-75">
                  <Term id="uradora" showTooltip={settings.glossaryTooltips} />:
                </span>
                {dealt && (
                  <TileView
                    tile={dealt.uradora_indicator}
                    faceDown={!(game?.finished === 'win' && game.riichi && settings.rules.uradora)}
                    size="sm"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    tileBack={settings.tileBack}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                )}
              </div>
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
              {[0, 6, 12].map((rowStart) => {
                const slice = game?.discards.slice(rowStart, rowStart + 6) ?? [];
                if (slice.length === 0 && rowStart > 0) return null;
                return (
                  <div key={rowStart} className="flex flex-wrap items-center gap-1">
                    {slice.map((entry, idx) => (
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
                    ))}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Hand Completion Overlay (Win or Draw) */}
          {game && game.finished !== 'playing' && (() => {
            const analyzedTurns = game.turnLog.filter(
              (tr) => !tr.was_riichi_locked && tr.ev_computed,
            ).length;
            const analyzableTurns = game.turnLog.filter(
              (tr) => !tr.was_riichi_locked && tr.shanten_before <= 3,
            ).length;
            const mistakeCount = game.turnLog.filter(
              (tr) =>
                !tr.was_riichi_locked &&
                tr.ev_computed &&
                (tr.ev_loss >= 15 ||
                  (tr.grade !== null &&
                    tr.grade !== 'optimal' &&
                    tr.grade !== 'excellent')),
            ).length;
            const roundedEvLoss = Math.round(game.totalEvLoss);
            const unanalyzedSummary = !settings.assistEnabled
              ? `${t('mahjong:review_analysis_disabled')}${finishedRecord && game.turnLog.length > 0 ? ' · open Review to analyze' : ''}`
              : analyzableTurns === 0
                ? 'No ≤3-shanten turns to analyze'
                : 'Not EV-analyzed (above Assist shanten threshold)';

            const activeSeq = getWindSequence(settings.windMode);
            const isMatchMode = activeSeq !== null;
            const isFinalKyoku = Boolean(
              activeSeq && settings.windKyokuIndex >= activeSeq.length - 1,
            );
            const nextKyokuSlot =
              activeSeq && !isFinalKyoku
                ? getKyokuSlot(settings.windMode, settings.windKyokuIndex + 1)
                : null;
            const matchSummaryEntries = Object.values(matchResults);
            const matchWins = matchSummaryEntries.filter((r) => r.won).length;
            const matchTenpai = matchSummaryEntries.filter((r) => r.tenpai).length;
            const matchTotalScore = matchSummaryEntries.reduce((acc, r) => acc + r.score, 0);
            const matchAnalyzedCount = matchSummaryEntries.filter((r) => r.evAnalyzed).length;
            const matchTotalEvLoss = matchSummaryEntries.reduce(
              (acc, r) => acc + (r.evAnalyzed ? r.evLoss : 0),
              0,
            );

            return (
              <div className="mb-5 rounded-xl border border-amber-400/40 bg-slate-950/85 p-4 text-slate-100 shadow-lg backdrop-blur">
                {isMatchMode && isFinalKyoku && (
                  <div className="mb-3 rounded-lg border border-emerald-400/50 bg-emerald-500/15 px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-extrabold text-emerald-200">
                        {settings.windMode === 'tonpuu'
                          ? t('mahjong:wind_tonpuu_complete')
                          : t('mahjong:wind_hanchan_complete')}{' '}
                        ({settings.windMode === 'tonpuu' ? 'E1–E4' : 'E1–S4'})
                      </span>
                      <span className="font-semibold text-emerald-100 tabular-nums">
                        {matchWins}/{matchSummaryEntries.length || activeSeq.length} wins ·{' '}
                        {matchTenpai} tenpai · {matchTotalScore.toLocaleString()} pts
                        {matchAnalyzedCount > 0 && ` · -${Math.round(matchTotalEvLoss)} EV`}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-emerald-100/80">
                      {settings.windMode === 'tonpuu'
                        ? t('mahjong:wind_press_next_tonpuu')
                        : t('mahjong:wind_press_next_hanchan')}
                    </p>
                  </div>
                )}
                {game.finished === 'win' && game.scoreResult ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-lg font-extrabold text-amber-300">
                        <Trophy className="h-5 w-5" />
                        <span>{t('mahjong:status_agari')}</span>
                      </div>
                      <div className="text-right">
                        <div className="text-2xl font-black text-emerald-300 tabular-nums">
                          {game.scoreResult.points.toLocaleString()} pts
                        </div>
                        <div className="text-xs text-slate-300 tabular-nums">
                          {game.scoreResult.han} Han {game.scoreResult.fu} Fu ·{' '}
                          {game.scoreResult.tier.replace('_', ' ').toUpperCase()}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {game.scoreResult.yaku.map((y, idx) => (
                        <span
                          key={idx}
                          className="rounded-md bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 text-xs font-medium text-emerald-200"
                        >
                          {t(`yaku:${y.yaku}`, { defaultValue: y.yaku })} ({y.han})
                        </span>
                      ))}
                      {game.scoreResult.dora > 0 && (
                        <span className="rounded-md bg-amber-500/20 border border-amber-400/30 px-2 py-0.5 text-xs font-medium text-amber-200">
                          {t('yaku:dora')} ({game.scoreResult.dora})
                        </span>
                      )}
                      {game.scoreResult.akadora > 0 && (
                        <span className="rounded-md bg-rose-500/20 border border-rose-400/30 px-2 py-0.5 text-xs font-medium text-rose-200">
                          {t('yaku:akadora')} ({game.scoreResult.akadora})
                        </span>
                      )}
                      {game.scoreResult.uradora > 0 && (
                        <span className="rounded-md bg-purple-500/20 border border-purple-400/30 px-2 py-0.5 text-xs font-medium text-purple-200">
                          {t('yaku:uradora')} ({game.scoreResult.uradora})
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-base font-bold text-slate-200">
                      {currentShanten === 0
                        ? t('mahjong:status_ryuukyoku_tenpai')
                        : t('mahjong:status_ryuukyoku_noten')}
                    </span>
                    <span className="text-xs text-slate-400 tabular-nums">
                      {analyzedTurns === 0
                        ? !settings.assistEnabled
                          ? t('mahjong:review_analysis_disabled')
                          : t('mahjong:review_not_analyzed')
                        : `Total EV Loss: ${roundedEvLoss > 0 ? `-${roundedEvLoss}` : '0'} pts`}
                    </span>
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                  <span className="text-xs text-slate-300 tabular-nums">
                    {analyzedTurns === 0 ? (
                      <span className="text-slate-400">{unanalyzedSummary}</span>
                    ) : (
                      <>
                        {t('mahjong:review_mistakes_summary', {
                          count: mistakeCount,
                          loss: roundedEvLoss,
                        })}
                        {analyzedTurns < analyzableTurns && (
                          <span className="ms-1.5 text-slate-400">
                            ({analyzedTurns}/{analyzableTurns} turns analyzed)
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {finishedRecord && game.turnLog.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onReviewRecord(finishedRecord)}
                        className="futari-btn-secondary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs text-amber-200"
                      >
                        <History className="h-3.5 w-3.5" />
                        {t('mahjong:review_btn_open')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void startNewHand(undefined, true, true)}
                      className="futari-btn-primary px-4 py-1.5 text-sm"
                    >
                      {isFinalKyoku
                        ? settings.windMode === 'tonpuu'
                          ? t('mahjong:wind_next_new_tonpuu')
                          : t('mahjong:wind_next_new_hanchan')
                        : nextKyokuSlot
                          ? `${t('common:btn_new_hand')}: ${nextKyokuSlot.shortLabel} (Enter / F2)`
                          : `${t('common:btn_new_hand')} (Enter / F2)`}
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Armed Riichi Prompt Banner */}
          {riichiArmed && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-rose-400/60 bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-100">
              <span className="inline-flex items-center gap-1.5">
                <Flame className="h-3.5 w-3.5 text-rose-300" />
                {t('mahjong:riichi_armed_banner')}
              </span>
            </div>
          )}

          {/* Player 13 + 1 Hand Rack (fluid single-row >=461px, clean 7x2 grid wrap on narrow mobile, zero scroll) */}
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
                    isDrawnGap={idx === 13}
                    interactive={game?.finished === 'playing' && !game.riichi}
                    assistGrade={assistInfo?.effectiveGrade}
                    assistEvLoss={assistInfo?.effectiveEvLoss}
                    assistBadgeStyle={settings.assistBadgeStyle}
                    furitenRisk={classifyFuritenRisk(assistInfo?.cand)}
                    furitenProb={assistInfo?.cand.furiten_prob}
                    riichiHighlight={riichiHighlight}
                    shortcutLabel={SHORTCUT_KEYS[idx]}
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
          </div>

          {/* Action Bar below Hand */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowEvPanel(true);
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
                {t('mahjong:btn_riichi_check')}
              </button>
              <button
                type="button"
                onClick={() => setOddsModalOpen(true)}
                disabled={game?.finished !== 'playing' || !game?.drawn || quizLocked}
                title={t('mahjong:odds_modal_title')}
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
                disabled={!canDeclareRiichi || quizLocked}
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold text-white shadow transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                  riichiArmed
                    ? 'bg-rose-500 ring-2 ring-amber-300 shadow-lg shadow-rose-500/40'
                    : 'bg-rose-600 hover:bg-rose-500'
                }`}
              >
                {riichiArmed ? (
                  <>
                    <Flame className="h-3.5 w-3.5" />
                    {t('mahjong:btn_cancel_riichi')}
                  </>
                ) : (
                  <>{t('mahjong:btn_declare_riichi')} (↑)</>
                )}
              </button>
            </div>

            {/* Assist & EV Controls */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5"
                  title="Toggle Assist Mode (A)"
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

                {settings.evModel === 'realistic_4p' ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title="Furiten tenpai waits become Tsumo-only (no opponent Ron)"
                    >
                      <input
                        type="checkbox"
                        checked={settings.realisticFuriten}
                        onChange={(e) =>
                          onUpdateSettings({ realisticFuriten: e.target.checked })
                        }
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_furiten')}</span>
                    </label>

                    <div className="inline-flex items-center gap-1.5">
                      <label
                        className="inline-flex cursor-pointer items-center gap-1.5"
                        title="Model opponent Ron discards with exact closed-Ron scoring (no free Menzen Tsumo)"
                      >
                        <input
                          type="checkbox"
                          checked={settings.realisticRon}
                          onChange={(e) =>
                            onUpdateSettings({ realisticRon: e.target.checked })
                          }
                          className="rounded accent-sky-400"
                        />
                        <span>{t('mahjong:realistic_opt_ron')}</span>
                      </label>
                      {settings.realisticRon && (
                        <select
                          value={settings.realisticKRiichi}
                          onChange={(e) =>
                            onUpdateSettings({ realisticKRiichi: Number(e.target.value) })
                          }
                          className="futari-select py-0.5 text-xs tabular-nums"
                          aria-label="Riichi Draw Factor (k_riichi)"
                          title="Riichi opponent draw factor (Houou default k=2.2 ≈ 45% Tsumo / 55% Ron)"
                        >
                          <option value={1.8}>k=1.8</option>
                          <option value={2.0}>k=2.0</option>
                          <option value={2.2}>k=2.2</option>
                          <option value={2.5}>k=2.5</option>
                          <option value={3.0}>k=3.0</option>
                          <option value={4.0}>k=4.0</option>
                        </select>
                      )}
                    </div>

                    <label
                      className="inline-flex cursor-pointer items-center gap-1.5"
                      title="Apply Tenhou Houou per-turn opponent-win cutoff hazard (rounds ending around Turn 11–12 avg)"
                    >
                      <input
                        type="checkbox"
                        checked={settings.realisticCutoff}
                        onChange={(e) =>
                          onUpdateSettings({ realisticCutoff: e.target.checked })
                        }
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
                        onChange={(e) =>
                          onUpdateSettings({ furitenK: Number(e.target.value) })
                        }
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

              {settings.evModel === 'realistic_4p' ? (
                <p className="text-[11px] leading-snug text-sky-200/85">
                  Houou 4P: Riichi k={settings.realisticKRiichi.toFixed(1)} · Dama k=
                  {settings.realisticKDama.toFixed(1)} · Ippatsu{' '}
                  {Math.round(settings.realisticIppatsuKeep * 100)}% (tune in Settings &amp; Packs)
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
      <div className="futari-panel flex flex-col p-4 xl:col-span-5">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold tracking-wide">
              {t('mahjong:btn_what_to_discard')} —{' '}
              <Term id="ev" showTooltip={settings.glossaryTooltips} />
            </h2>
            <p className="text-[11px] opacity-70">
              {analyzing
                ? t('mahjong:engine_computing')
                : currentEnriched && currentAnalysis
                  ? `${currentAnalysis.states_visited.toLocaleString()} DP states · ${
                      currentEnriched.candidates.some((c) => c.cand.ev_computed)
                        ? `Best EV: ${Math.round(currentEnriched.bestEv).toLocaleString()} pts${
                            currentEnriched.bestCandidate?.recommendedAction === 'riichi'
                              ? ' (Riichi)'
                              : currentEnriched.bestCandidate?.recommendedAction === 'dama'
                                ? ' (Dama)'
                                : ''
                          }`
                        : !settings.assistEnabled
                          ? t('mahjong:ev_panel_assist_off')
                          : t('mahjong:ev_panel_above_shanten', {
                              shanten: settings.assistShantenThreshold,
                            })
                    }${
                      settings.evModel === 'realistic_4p'
                        ? ` · ${t('mahjong:mode_realistic_4p')} (${[
                            settings.realisticRon
                              ? `Ron k=${settings.realisticKRiichi.toFixed(1)}`
                              : 'Tsumo-only',
                            settings.realisticFuriten ? t('mahjong:realistic_opt_furiten') : null,
                            settings.realisticCutoff ? t('mahjong:realistic_opt_cutoff') : null,
                          ]
                            .filter(Boolean)
                            .join(', ')})`
                        : settings.furitenAware
                          ? ` · Furiten k=${settings.furitenK.toFixed(1)}`
                          : ''
                    }${settings.deepTegawari ? ` · ${t('mahjong:tegawari_toggle')}` : ''}`
                  : t('mahjong:ev_panel_prompt')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowEvPanel((v) => !v)}
            className="futari-btn-secondary px-2 py-1 text-xs"
          >
            {showEvPanel ? t('mahjong:btn_hide_ev') : t('mahjong:btn_show_ev')}
          </button>
        </div>

        {quizLocked ? (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/15 p-8 text-center text-sm opacity-75">
            {t('mahjong:editor_quiz_banner')}
          </div>
        ) : !showEvPanel ? (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/15 p-8 text-center text-sm opacity-60">
            {t('mahjong:ev_panel_hidden')}
          </div>
        ) : (
          <div className="space-y-2.5">
            {/* Compact Riichi vs. Dama Recommendation Strip for Top Tenpai Candidate */}
            {currentEnriched?.bestCandidate?.riichiDecision && (() => {
              const bestItem = currentEnriched.bestCandidate;
              const rd = bestItem.riichiDecision!;
              const isLight = settings.theme === 'light';
              const diffPts = Math.round(Math.abs(rd.ev_diff));
              return (
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs tabular-nums ${
                    isLight
                      ? 'border-slate-300 bg-slate-100/80 text-slate-900'
                      : 'border-white/15 bg-black/25 text-slate-100'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Flame
                      className={`h-3.5 w-3.5 shrink-0 ${
                        isLight ? 'text-rose-600' : 'text-rose-400'
                      }`}
                    />
                    <span className="font-bold">
                      {t('mahjong:ev_best_strip', {
                        tile: kindToMpsz(bestItem.cand.discard.kind, bestItem.cand.discard.is_red),
                      })}
                    </span>
                    <span className="opacity-85">
                      {t('mahjong:ev_riichi_badge')}{' '}
                      <strong className={isLight ? 'text-rose-700' : 'text-rose-200'}>
                        {Math.round(rd.riichi_ev).toLocaleString()}
                      </strong>{' '}
                      vs {t('mahjong:ev_dama_badge')}{' '}
                      <strong className={isLight ? 'text-sky-700' : 'text-sky-200'}>
                        {Math.round(rd.dama_ev).toLocaleString()}
                      </strong>
                    </span>
                  </div>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-extrabold ${
                      rd.recommend_riichi
                        ? isLight
                          ? 'border-rose-600/35 bg-rose-100 text-rose-800'
                          : 'border-rose-400/50 bg-rose-500/25 text-rose-200'
                        : isLight
                          ? 'border-sky-600/35 bg-sky-100 text-sky-800'
                          : 'border-sky-400/50 bg-sky-500/25 text-sky-200'
                    }`}
                  >
                    {rd.recommend_riichi
                      ? `${t('mahjong:ev_riichi_badge')} (+${diffPts.toLocaleString()} EV)`
                      : `${t('mahjong:ev_dama_badge')} (+${diffPts.toLocaleString()} EV)`}
                  </span>
                </div>
              );
            })()}

            <div className="overflow-x-auto" dir="ltr">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[11px] opacity-70">
                    <th className="py-1.5 pe-2">{t('mahjong:col_discard')}</th>
                    <th className="py-1.5 pe-2">{t('mahjong:col_grade')}</th>
                    <th className="py-1.5 pe-2 text-right">{t('mahjong:col_ev')}</th>
                    <th className="py-1.5 pe-2 text-right">{t('mahjong:col_win_prob')}</th>
                    <th className="py-1.5 pe-2 text-right">{t('mahjong:col_tenpai_prob')}</th>
                    <th className="py-1.5 pe-2 text-right">{t('mahjong:col_avg_score')}</th>
                    <th className="py-1.5">
                      <Term id="ukeire" showTooltip={settings.glossaryTooltips} />
                    </th>
                  </tr>
                </thead>
                <tbody
                  className={`divide-y divide-[var(--border-subtle)] transition-opacity ${
                    analyzing ? 'opacity-60' : 'opacity-100'
                  }`}
                >
                  {currentEnriched?.candidates.map((item, idx) => {
                    const { cand, riichiDecision: rd, recommendedAction } = item;
                    const isLight = settings.theme === 'light';
                    return (
                      <tr
                        key={`${tileKey(cand.discard)}-${idx}`}
                        onClick={() => {
                          const tileIdx = hand14.findIndex(
                            (t) =>
                              t.kind === cand.discard.kind && t.is_red === cand.discard.is_red,
                          );
                          if (tileIdx >= 0 && game?.finished === 'playing' && !game.riichi) {
                            const declare = riichiArmed;
                            setRiichiArmed(false);
                            void performDiscard(tileIdx, declare);
                          }
                        }}
                        className={`cursor-pointer transition ${
                          isLight ? 'hover:bg-slate-200/60' : 'hover:bg-white/10'
                        } ${
                          idx === 0 && cand.ev_computed
                            ? isLight
                              ? 'bg-emerald-500/12'
                              : 'bg-emerald-500/10'
                            : ''
                        }`}
                      >
                        <td className="py-1.5 pe-2">
                          <div className="flex items-center gap-1">
                            <TileView
                              tile={cand.discard}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                            {rd && recommendedAction !== 'discard' && (
                              <span
                                className={`rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                                  recommendedAction === 'riichi'
                                    ? isLight
                                      ? 'border-rose-600/35 bg-rose-100 text-rose-800'
                                      : 'border-rose-400/50 bg-rose-500/20 text-rose-200'
                                    : isLight
                                      ? 'border-sky-600/35 bg-sky-100 text-sky-800'
                                      : 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                                }`}
                                title={`Riichi: ${Math.round(rd.riichi_ev).toLocaleString()} pts vs Dama: ${Math.round(rd.dama_ev).toLocaleString()} pts`}
                              >
                                {recommendedAction === 'riichi'
                                  ? t('mahjong:ev_riichi_badge')
                                  : t('mahjong:ev_dama_badge')}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-1.5 pe-2 font-bold">
                          <div className="flex flex-col items-start gap-0.5">
                            <span>
                              {cand.ev_computed
                                ? GRADE_SYMBOLS[item.effectiveGrade]
                                : `S${cand.shanten}`}
                            </span>
                            {(() => {
                              const risk = classifyFuritenRisk(cand);
                              if (risk === 'guaranteed') {
                                return (
                                  <span
                                    className="rounded bg-amber-400 px-1 py-0.5 text-[9px] font-black leading-none tracking-wide text-slate-950"
                                    title="Guaranteed furiten wait — Tsumo-only (cannot win by Ron)"
                                  >
                                    F · {t('mahjong:furiten_badge')}
                                  </span>
                                );
                              }
                              if (risk === 'likely') {
                                const pct = Math.round((cand.furiten_prob ?? 0) * 100);
                                return (
                                  <span
                                    className="rounded border border-amber-500/80 bg-amber-200 px-1 py-0.5 text-[9px] font-extrabold leading-none tracking-wide text-amber-950 tabular-nums"
                                    title={`Likely furiten: ~${pct}% of optimal tenpai paths from this discard end in a furiten wait`}
                                  >
                                    F {pct}%
                                  </span>
                                );
                              }
                              return null;
                            })()}
                          </div>
                        </td>
                        <td className="py-1.5 pe-2 text-right font-semibold">
                          {cand.ev_computed ? (
                            <div>
                              <div>{Math.round(item.effectiveEv).toLocaleString()}</div>
                              {item.effectiveEvLoss >= 1 && (
                                <div
                                  className={`text-[10px] ${
                                    isLight ? 'text-rose-600' : 'text-rose-300'
                                  }`}
                                >
                                  -{Math.round(item.effectiveEvLoss)}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {cand.ev_computed ? `${(item.effectiveWinProb * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {cand.ev_computed ? `${(cand.tenpai_prob * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {cand.ev_computed && item.effectiveAvgWinScore > 0
                            ? Math.round(item.effectiveAvgWinScore).toLocaleString()
                            : '—'}
                        </td>
                        <td className="py-1.5">
                          <UkeirePopover
                            discard={cand.discard}
                            shantenAfter={cand.shanten}
                            ukeireCount={cand.ukeire_count}
                            ukeireTiles={cand.ukeire_tiles}
                            isFuriten={cand.is_furiten}
                            remainingByKind={currentRemainingByKind}
                            maxInline={6}
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                            indicesMode={settings.tileIndices}
                            colorblindMarkers={settings.colorblindMarkers}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* What are the odds...? Yaku Chasing Modal */}
      {oddsModalOpen && dealt && game && game.drawn && (() => {
        const { vis, visAka } = buildVisibleStats(dealt.dora_indicator, game.discards);
        const optimalEv =
          currentEnriched && currentEnriched.candidates.some((c) => c.cand.ev_computed)
            ? currentEnriched.bestEv
            : null;
        return (
          <YakuOddsModal
            hand14={[...game.hand13, game.drawn]}
            doraIndicator={dealt.dora_indicator}
            visibleOutside={vis}
            visibleAkadora={visAka}
            discardedKinds={game.discards.map((d) => d.tile.kind)}
            turn={game.turn}
            maxTurns={dealt.draws.length}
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
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
          onClick={() => setRiichiModal(null)}
        >
          <div
            className="futari-panel w-full max-w-lg p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-bold">{t('mahjong:riichi_modal_title')}</h3>
                {riichiModal.is_furiten && (
                  <span className="rounded-full border border-amber-400/60 bg-amber-400 px-2 py-0.5 text-[10px] font-extrabold tracking-wide text-slate-950">
                    {t('mahjong:furiten_badge')}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setRiichiModal(null)}
                className="futari-btn-secondary px-2 py-1 text-xs"
              >
                {t('common:btn_close')}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 tabular-nums">
              <div
                className={`rounded-xl border p-3.5 ${
                  riichiModal.recommend_riichi
                    ? 'border-emerald-400 bg-emerald-500/15'
                    : 'border-white/10 bg-white/5'
                }`}
              >
                <div className="text-xs font-bold uppercase opacity-75">
                  {t('mahjong:riichi_option_riichi')}
                </div>
                <div className="mt-1 text-2xl font-black text-emerald-300">
                  {Math.round(riichiModal.riichi_ev).toLocaleString()} pts
                </div>
                <div className="mt-2 space-y-1 text-xs opacity-85">
                  <div>Win %: {(riichiModal.riichi_win_prob * 100).toFixed(2)}%</div>
                  <div>Avg Win: {Math.round(riichiModal.riichi_avg_win_score).toLocaleString()}</div>
                </div>
              </div>

              <div
                className={`rounded-xl border p-3.5 ${
                  !riichiModal.recommend_riichi
                    ? 'border-emerald-400 bg-emerald-500/15'
                    : 'border-white/10 bg-white/5'
                }`}
              >
                <div className="text-xs font-bold uppercase opacity-75">
                  {t('mahjong:riichi_option_dama')}
                </div>
                <div className="mt-1 text-2xl font-black text-sky-300">
                  {Math.round(riichiModal.dama_ev).toLocaleString()} pts
                </div>
                <div className="mt-2 space-y-1 text-xs opacity-85">
                  <div>Win %: {(riichiModal.dama_win_prob * 100).toFixed(2)}%</div>
                  <div>Avg Win: {Math.round(riichiModal.dama_avg_win_score).toLocaleString()}</div>
                </div>
              </div>
            </div>

            <div className="mt-4 rounded-lg bg-white/10 px-3 py-2 text-center text-sm font-bold text-amber-200">
              {riichiModal.recommend_riichi
                ? t('mahjong:riichi_recommend_riichi', {
                    diff: Math.round(Math.abs(riichiModal.ev_diff)),
                  })
                : t('mahjong:riichi_recommend_dama', {
                    diff: Math.round(Math.abs(riichiModal.ev_diff)),
                  })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
