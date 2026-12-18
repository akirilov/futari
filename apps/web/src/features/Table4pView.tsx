/**
 * Interactive 4-Player & 3-Player (Sanma) Riichi Mahjong Table (`Table4pView`) supporting live
 * East-only / Hanchan matches against `HououAnalyticalBot` or `FastBot`, plus branched what-if
 * playouts launched from `LogReviewView`.
 *
 * Includes the shared `TableCoachPanel` with 100% Solo EV Trainer parity + table-aware EV +
 * Bayesian discard safety & Push/Fold + Call Judgment.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  Copy,
  FastForward,
  FileText,
  Flame,
  GitBranch,
  Link2,
  Loader2,
  RefreshCw,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trophy,
} from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import { LiveRoundRecorder } from '../engine/mjaiRecorder';
import { buildHandTileAssistMap, shortSafetyTagKey } from '../engine/tableCoachUtils';
import { encodeTableUrl, roundStateToCustomTableSpec } from '../engine/tableUrl';
import {
  calledMeldToTiles,
  handCountsToTiles,
  kindToMpsz,
  tileKey,
  wall136DoraIndicators,
  wall136LiveRemaining,
  type BotKind,
  type CallAction4p,
  type CallOptionAnalysis,
  type CalledMeld,
  type Coach4pAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type Match4pStepOutput,
  type MatchLength,
  type MatchStartConfig4p,
  type MatchState4p,
  type ParsedGameLog,
  type ParsedKyoku,
  type RoundState4p,
  type SeatState4p,
  type Tile,
  type TileSafety,
  type TurnAction4p,
  type Wind,
  type WindProgressionMode,
} from '../engine/types';
import {
  buildTableEvOptions,
  upsertTableGame,
  type AppSettings,
  type StoredTableGame,
} from '../storage/db';
import { TileView } from '../components/TileView';
import { TableCoachPanel } from '../components/TableCoachPanel';
import { TableStartSetupPopover } from '../components/TableStartSetupPopover';

export interface LiveTableScenario {
  matchState: MatchState4p;
  humanSeat: number;
  botKind: BotKind;
  completedKyokus: ParsedKyoku[];
  gameId?: string;
  createdAt?: number;
}

export interface BranchedRoundLaunch {
  round: RoundState4p;
  humanSeat: number;
  label: string;
  nonce: number;
  /** Optional spoiler-free Quiz lock (e.g. `#t4=...&quiz=1` shared links). */
  quizMode?: boolean;
  /** When resuming an edited live match from Hand Editor, preserve prior match metadata & completed rounds. */
  preserveMatchState?: MatchState4p;
  preserveCompletedKyokus?: ParsedKyoku[];
  preserveGameId?: string;
  preserveCreatedAt?: number;
}

interface Table4pViewProps {
  settings: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  isActive: boolean;
  branchedLaunch: BranchedRoundLaunch | null;
  onClearBranchedLaunch: () => void;
  onLiveTableChange?: (scenario: LiveTableScenario | null) => void;
  onReviewLog?: (log: ParsedGameLog, kyokuIndex?: number) => void;
  onNotify: (msg: string) => void;
}

const WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

const SHORTCUT_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', '⌫'];

function seatWindFor(seat: number, dealer: number, playerCount = 4): Wind {
  const n = playerCount === 3 ? 3 : 4;
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + n - (dealer % n)) % n];
}

function safetyBadgeStyleOnFelt(safety: TileSafety): string {
  if (safety.category === 'absolute_safe' || safety.deal_in_prob <= 0.0005) {
    return 'bg-emerald-500/25 text-emerald-100 border-emerald-400/60';
  }
  if (safety.category === 'very_safe') {
    return 'bg-teal-500/25 text-teal-100 border-teal-400/55';
  }
  if (safety.category === 'moderate_safe') {
    return 'bg-sky-500/25 text-sky-100 border-sky-400/55';
  }
  if (safety.category === 'risky') {
    return 'bg-amber-500/25 text-amber-100 border-amber-400/60';
  }
  return 'bg-rose-500/30 text-rose-100 border-rose-400/65';
}

function formatMeldLabel(meld: CalledMeld): string {
  if (meld.kind === 'chi') {
    return `${kindToMpsz(meld.start, false)}${kindToMpsz(meld.start + 1, false)}${kindToMpsz(meld.start + 2, false)}`;
  }
  return kindToMpsz(meld.tile, meld.red_count > 0);
}

export const Table4pView: React.FC<Table4pViewProps> = ({
  settings,
  onUpdateSettings,
  isActive,
  branchedLaunch,
  onClearBranchedLaunch,
  onLiveTableChange,
  onReviewLog,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';

  const [isSanmaTable, setIsSanmaTable] = useState<boolean>(Boolean(settings.rules.sanma));
  const tableWindMode: WindProgressionMode = settings.table4pWindMode ?? 'tonpuu';
  const matchLength: MatchLength = tableWindMode === 'hanchan' ? 'hanchan' : 'east_only';
  const [botKind, setBotKind] = useState<BotKind>('houou_analytical');
  const [humanSeat, setHumanSeat] = useState<number>(0);
  const [branchLabel, setBranchLabel] = useState<string | null>(null);
  const [quizLocked, setQuizLocked] = useState<boolean>(false);
  const [setupOpen, setSetupOpen] = useState<boolean>(false);

  const [stepData, setStepData] = useState<Match4pStepOutput | null>(null);
  const [riichiArmed, setRiichiArmed] = useState<boolean>(false);
  const [cursorIdx, setCursorIdx] = useState<number>(13);
  const [busy, setBusy] = useState<boolean>(false);
  const [localShowCoach, setLocalShowCoach] = useState<boolean>(settings.showHints !== false);
  const [manualEvDecisionKey, setManualEvDecisionKey] = useState<string | null>(null);
  const showHints = onUpdateSettings ? settings.showHints !== false : localShowCoach;
  const [coach, setCoach] = useState<Coach4pAnalysis | null>(null);
  const [coachLoading, setCoachLoading] = useState<boolean>(false);
  const [recordedLog, setRecordedLog] = useState<ParsedGameLog | null>(null);

  const botTimerRef = useRef<number | null>(null);
  const lastBranchNonceRef = useRef<number>(0);
  const coachReqIdRef = useRef<number>(0);
  const gameMetaRef = useRef<{
    id: string;
    createdAt: number;
    sanma: boolean;
    length: MatchLength;
    botKind: BotKind;
    humanSeat: number;
    completedKyokus: ParsedKyoku[];
  } | null>(null);
  const recorderRef = useRef<LiveRoundRecorder | null>(null);
  const prevRoundRef = useRef<RoundState4p | null>(null);

  const initMatchRecording = useCallback((ms: MatchState4p, hs: number, bk: BotKind) => {
    const id = `game-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    gameMetaRef.current = {
      id,
      createdAt: Date.now(),
      sanma: Boolean(ms.rules.sanma),
      length: ms.length,
      botKind: bk,
      humanSeat: hs,
      completedKyokus: [],
    };
    recorderRef.current = new LiveRoundRecorder(ms.round, 0);
    prevRoundRef.current = ms.round;
    setRecordedLog(null);
  }, []);

  const recordStepTransition = useCallback(
    (nextMs: MatchState4p) => {
      const prev = prevRoundRef.current;
      const rec = recorderRef.current;
      const meta = gameMetaRef.current;
      prevRoundRef.current = nextMs.round;
      if (!prev || !rec || !meta) return;

      const completedKyoku = rec.recordTransition(prev, nextMs.round);
      if (completedKyoku) {
        meta.completedKyokus = [...meta.completedKyokus, completedKyoku];
      }

      // Persist both completed rounds and active partially-played rounds (once >= 1 action occurs)
      const kyokus: ParsedKyoku[] = completedKyoku
        ? [...meta.completedKyokus]
        : rec.hasActions()
          ? [...meta.completedKyokus, rec.snapshotInProgress(nextMs.round)]
          : [...meta.completedKyokus];
      if (kyokus.length === 0) return;

      const names: [string, string, string, string] = ['COM 1', 'COM 2', 'COM 3', 'COM 4'];
      names[meta.humanSeat % (meta.sanma ? 3 : 4)] = t('mahjong:table4p_you');
      const log: ParsedGameLog = {
        format: 'futari_recorded',
        player_names: names,
        rules: nextMs.rules,
        kyokus,
      };
      setRecordedLog(log);
      const stored: StoredTableGame = {
        id: meta.id,
        profileId: settings.activeProfileId,
        createdAt: meta.createdAt,
        updatedAt: Date.now(),
        sanma: meta.sanma,
        length: meta.length,
        botKind: meta.botKind,
        humanSeat: meta.humanSeat,
        completed: nextMs.match_over,
        finalScores: [
          nextMs.round.seats[0].score,
          nextMs.round.seats[1].score,
          nextMs.round.seats[2].score,
          nextMs.round.seats[3].score,
        ],
        log,
      };
      void upsertTableGame(stored);
    },
    [settings.activeProfileId, t],
  );

  const startFreshMatch = useCallback(
    async (sanma = isSanmaTable, overrideSettings?: Partial<AppSettings>) => {
      const eff: AppSettings = overrideSettings ? { ...settings, ...overrideSettings } : settings;
      const mode: WindProgressionMode = eff.table4pWindMode ?? 'tonpuu';
      const scoreMode = eff.table4pScoreMode ?? 'standard';
      const len: MatchLength = mode === 'hanchan' ? 'hanchan' : 'east_only';
      const n = sanma ? 3 : 4;

      setBusy(true);
      setRiichiArmed(false);
      setManualEvDecisionKey(null);
      setBranchLabel(null);
      setQuizLocked(false);
      setCoach(null);
      onClearBranchedLaunch();
      try {
        const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
        let targetHumanSeat = 0;
        let startConfig: MatchStartConfig4p | undefined;

        if (mode === 'random') {
          const rWind: Wind = Math.random() < 0.5 ? 'east' : 'south';
          const rKyoku = Math.floor(Math.random() * n);
          targetHumanSeat = Math.floor(Math.random() * n);
          startConfig = {
            round_wind: rWind,
            kyoku: rKyoku,
            honba: 0,
            riichi_sticks: 0,
            scores: scoreMode === 'custom' ? eff.table4pCustomScores : null,
            simulate_scores: scoreMode === 'simulated',
          };
        } else if (mode === 'fixed') {
          const fWind: Wind = eff.table4pFixedRoundWind === 'south' ? 'south' : 'east';
          const fKyoku = (eff.table4pFixedKyoku ?? 0) % n;
          targetHumanSeat = (eff.table4pFixedHumanSeat ?? 0) % n;
          startConfig = {
            round_wind: fWind,
            kyoku: fKyoku,
            honba: eff.table4pFixedHonba ?? 0,
            riichi_sticks: eff.table4pFixedRiichiSticks ?? 0,
            scores: scoreMode === 'custom' ? eff.table4pCustomScores : null,
            simulate_scores: scoreMode === 'simulated',
          };
        } else if (scoreMode === 'custom') {
          startConfig = {
            round_wind: 'east',
            kyoku: 0,
            honba: 0,
            riichi_sticks: 0,
            scores: eff.table4pCustomScores,
            simulate_scores: false,
          };
        }

        const out = await engine.start4pMatch({
          length: len,
          rules: { ...eff.rules, sanma, mode: 'normal' },
          seed,
          human_seat: targetHumanSeat,
          start_config: startConfig,
        });
        setHumanSeat(targetHumanSeat);
        initMatchRecording(out.match_state, targetHumanSeat, botKind);
        setStepData(out);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setBusy(false);
      }
    },
    [botKind, engine, initMatchRecording, isSanmaTable, onClearBranchedLaunch, onNotify, settings],
  );

  // Boot initial match on first visit
  useEffect(() => {
    if (isActive && !stepData && !branchedLaunch) {
      void startFreshMatch(isSanmaTable);
    }
  }, [branchedLaunch, isActive, isSanmaTable, startFreshMatch, stepData]);

  // Accept branched / edited / URL-shared round launched into Table4pView
  useEffect(() => {
    if (!branchedLaunch || branchedLaunch.nonce === lastBranchNonceRef.current) return;
    lastBranchNonceRef.current = branchedLaunch.nonce;
    const branchedSanma = Boolean(branchedLaunch.round.rules.sanma);
    const n = branchedSanma ? 3 : 4;
    const hs = branchedLaunch.humanSeat % n;
    setIsSanmaTable(branchedSanma);
    const preserved = branchedLaunch.preserveMatchState;
    const ms: MatchState4p = preserved
      ? {
          ...preserved,
          rules: branchedLaunch.round.rules,
          round_wind: branchedLaunch.round.round_wind,
          kyoku: branchedLaunch.round.kyoku,
          dealer: branchedLaunch.round.dealer,
          honba: branchedLaunch.round.honba,
          riichi_sticks: branchedLaunch.round.riichi_sticks,
          scores: [
            branchedLaunch.round.seats[0].score,
            branchedLaunch.round.seats[1].score,
            branchedLaunch.round.seats[2].score,
            branchedLaunch.round.seats[3].score,
          ],
          match_over: false,
          round: branchedLaunch.round,
        }
      : {
          length: matchLength,
          rules: branchedLaunch.round.rules,
          round_wind: branchedLaunch.round.round_wind,
          kyoku: branchedLaunch.round.kyoku,
          dealer: branchedLaunch.round.dealer,
          honba: branchedLaunch.round.honba,
          riichi_sticks: branchedLaunch.round.riichi_sticks,
          scores: [
            branchedLaunch.round.seats[0].score,
            branchedLaunch.round.seats[1].score,
            branchedLaunch.round.seats[2].score,
            branchedLaunch.round.seats[3].score,
          ],
          round_number: 1,
          base_seed: branchedLaunch.round.wall.seed,
          match_over: false,
          round: branchedLaunch.round,
        };
    setHumanSeat(hs);
    setBranchLabel(branchedLaunch.label || null);
    setQuizLocked(Boolean(branchedLaunch.quizMode));
    setRiichiArmed(false);
    setManualEvDecisionKey(null);
    if (preserved) {
      // Resuming an edited match: preserve previous rounds & match recording metadata!
      const priorKyokus = branchedLaunch.preserveCompletedKyokus ?? [];
      gameMetaRef.current = {
        id:
          branchedLaunch.preserveGameId ??
          `game-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
        createdAt: branchedLaunch.preserveCreatedAt ?? Date.now(),
        sanma: branchedSanma,
        length: ms.length,
        botKind,
        humanSeat: hs,
        completedKyokus: [...priorKyokus],
      };
      recorderRef.current = new LiveRoundRecorder(ms.round, priorKyokus.length);
      prevRoundRef.current = ms.round;
      if (priorKyokus.length > 0) {
        const names: [string, string, string, string] = ['COM 1', 'COM 2', 'COM 3', 'COM 4'];
        names[hs % n] = t('mahjong:table4p_you');
        setRecordedLog({
          format: 'futari_recorded',
          player_names: names,
          rules: ms.rules,
          kyokus: [...priorKyokus],
        });
      }
    } else {
      // Branched/URL rounds are standalone playouts — do not overwrite saved match history
      gameMetaRef.current = null;
      recorderRef.current = null;
      prevRoundRef.current = null;
      setRecordedLog(null);
    }
    // Query exact legal actions via no-op bot step when human acts (or step if bot acts)
    void (async () => {
      setBusy(true);
      try {
        const out = await engine.step4pBot({
          match_state: ms,
          human_seat: hs,
          bot_kind: botKind,
        });
        setStepData(out);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setBusy(false);
      }
    })();
  }, [botKind, branchedLaunch, engine, matchLength, onNotify, t]);

  const matchState = stepData?.match_state ?? null;
  const round = matchState?.round ?? null;
  const phase = round?.phase ?? null;
  const activeSanma = Boolean(round?.rules.sanma ?? isSanmaTable);
  const playerCount = activeSanma ? 3 : 4;

  // Publish live match + previous rounds to App so opening Hand Editor snapshots the exact state
  useEffect(() => {
    if (!onLiveTableChange) return;
    if (!matchState) {
      onLiveTableChange(null);
      return;
    }
    const meta = gameMetaRef.current;
    onLiveTableChange({
      matchState,
      humanSeat,
      botKind,
      completedKyokus: meta ? [...meta.completedKyokus] : [],
      gameId: meta?.id,
      createdAt: meta?.createdAt,
    });
  }, [botKind, humanSeat, matchState, onLiveTableChange]);

  const isHumanTurn = Boolean(
    phase && phase.phase === 'awaiting_turn_action' && phase.seat === humanSeat,
  );
  const isHumanCallWindow = Boolean(
    phase &&
    phase.phase === 'awaiting_calls' &&
    phase.discarder !== humanSeat &&
    (stepData?.legal_call_actions.length ?? 0) > 1,
  );
  const needsBotStep = Boolean(
    isActive &&
    matchState &&
    round &&
    phase &&
    phase.phase !== 'round_over' &&
    !isHumanTurn &&
    !isHumanCallWindow,
  );

  // Automatic paced bot progression when bots need to act
  useEffect(() => {
    if (botTimerRef.current !== null) {
      window.clearTimeout(botTimerRef.current);
      botTimerRef.current = null;
    }
    if (!needsBotStep || busy || !matchState) return;
    botTimerRef.current = window.setTimeout(() => {
      botTimerRef.current = null;
      void (async () => {
        setBusy(true);
        try {
          const out = await engine.step4pBot({
            match_state: matchState,
            human_seat: humanSeat,
            bot_kind: botKind,
          });
          recordStepTransition(out.match_state);
          setStepData(out);
        } catch (err) {
          onNotify(String(err));
        } finally {
          setBusy(false);
        }
      })();
    }, 180);

    return () => {
      if (botTimerRef.current !== null) {
        window.clearTimeout(botTimerRef.current);
        botTimerRef.current = null;
      }
    };
  }, [botKind, busy, engine, humanSeat, matchState, needsBotStep, onNotify, recordStepTransition]);

  const decisionKey = useMemo(() => {
    if (!round) return '';
    const riverLens = round.seats
      .slice(0, playerCount)
      .map((s) => `${s.river.length}.${s.melds.length}.${s.kita_tiles?.length ?? 0}`)
      .join('-');
    return `t4p:${round.wall.seed}:${round.wall.live_cursor}:${round.wall.dead_wall_draws}:${riverLens}:${phase?.phase ?? 'none'}`;
  }, [phase?.phase, playerCount, round]);

  const isManualEvReveal = Boolean(
    decisionKey && manualEvDecisionKey && manualEvDecisionKey === decisionKey,
  );
  const effectiveShowCoach = !quizLocked && (showHints || isManualEvReveal);

  const toggleShowCoach = useCallback(() => {
    if (effectiveShowCoach) {
      setManualEvDecisionKey(null);
      if (onUpdateSettings) {
        onUpdateSettings({ showHints: false });
      } else {
        setLocalShowCoach(false);
      }
    } else if (onUpdateSettings) {
      onUpdateSettings({ showHints: true });
    } else {
      setLocalShowCoach(true);
    }
  }, [effectiveShowCoach, onUpdateSettings]);

  const coachOptionsSig = useMemo(
    () =>
      JSON.stringify([
        settings.assistEnabled,
        settings.assistShantenThreshold,
        settings.deepTegawari,
        settings.maxCacheStates,
        settings.realisticFuriten,
        settings.realisticRon,
        settings.realisticCutoff,
        settings.realisticKRiichi,
        settings.realisticKDama,
        settings.realisticIppatsuKeep,
        settings.realisticWaitWeights,
        settings.realisticSeatAdjustments,
        settings.showOpenEvStats !== false,
        isManualEvReveal,
      ]),
    [
      isManualEvReveal,
      settings.assistEnabled,
      settings.assistShantenThreshold,
      settings.deepTegawari,
      settings.maxCacheStates,
      settings.realisticCutoff,
      settings.realisticFuriten,
      settings.realisticIppatsuKeep,
      settings.realisticKDama,
      settings.realisticKRiichi,
      settings.realisticRon,
      settings.realisticSeatAdjustments,
      settings.realisticWaitWeights,
      settings.showOpenEvStats,
    ],
  );

  // Run 4P Coach whenever it is the human's decision (turn or call window), honoring Solo-parity
  // Auto-Assist, shanten threshold, Deep Tegawari, and Realistic calibration settings.
  useEffect(() => {
    if (!isActive || !round || (!isHumanTurn && !isHumanCallWindow)) {
      return;
    }
    if (!effectiveShowCoach && !settings.assistEnabled) {
      engine.cancelAnalysis();
      setCoach(null);
      setCoachLoading(false);
      return;
    }
    const maxEvShanten = isManualEvReveal
      ? 3
      : !settings.assistEnabled
        ? -1
        : settings.assistShantenThreshold;
    const options = buildTableEvOptions(settings, maxEvShanten);
    const reqId = ++coachReqIdRef.current;
    setCoachLoading(true);
    void engine
      .get4pCoachAnalysis({
        round,
        seat: humanSeat,
        options,
      })
      .then((res) => {
        if (coachReqIdRef.current === reqId) {
          setCoach(res);
          setCoachLoading(false);
        }
      })
      .catch((err) => {
        if (!isAnalysisCancelledError(err) && coachReqIdRef.current === reqId) {
          setCoachLoading(false);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `coachOptionsSig` tracks every EV field read from `settings`
  }, [
    coachOptionsSig,
    effectiveShowCoach,
    engine,
    humanSeat,
    isActive,
    isHumanCallWindow,
    isHumanTurn,
    isManualEvReveal,
    round,
  ]);

  const handleTurnAction = useCallback(
    async (action: TurnAction4p) => {
      if (!matchState || busy) return;
      setBusy(true);
      setRiichiArmed(false);
      setQuizLocked(false);
      try {
        const out = await engine.apply4pTurnAction({
          match_state: matchState,
          seat: humanSeat,
          action,
          human_seat: humanSeat,
        });
        recordStepTransition(out.match_state);
        setStepData(out);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, engine, humanSeat, matchState, onNotify, recordStepTransition],
  );

  const handleCallAction = useCallback(
    async (action: CallAction4p) => {
      if (!matchState || busy) return;
      setBusy(true);
      setQuizLocked(false);
      try {
        const out = await engine.resolve4pCalls({
          match_state: matchState,
          human_seat: humanSeat,
          human_action: action,
          bot_kind: botKind,
        });
        recordStepTransition(out.match_state);
        setStepData(out);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setBusy(false);
      }
    },
    [botKind, busy, engine, humanSeat, matchState, onNotify, recordStepTransition],
  );

  const handleAdvanceRound = useCallback(async () => {
    if (!matchState || busy) return;
    // In Random / Fixed practice modes, Next Round starts a freshly rolled/fixed situational hand
    if (tableWindMode === 'random' || tableWindMode === 'fixed') {
      void startFreshMatch(activeSanma);
      return;
    }
    setBusy(true);
    setCoach(null);
    setCoachLoading(false);
    setRiichiArmed(false);
    setManualEvDecisionKey(null);
    try {
      const res = await engine.advance4pMatchRound({
        match_state: matchState,
        human_seat: humanSeat,
      });
      if (res.continued && gameMetaRef.current) {
        recorderRef.current = new LiveRoundRecorder(
          res.match_state.round,
          gameMetaRef.current.completedKyokus.length,
        );
        prevRoundRef.current = res.match_state.round;
      } else if (!res.continued && gameMetaRef.current && recordedLog) {
        // Mark match completed in IndexedDB with final post-riichi-stick scores
        const meta = gameMetaRef.current;
        void upsertTableGame({
          id: meta.id,
          profileId: settings.activeProfileId,
          createdAt: meta.createdAt,
          updatedAt: Date.now(),
          sanma: meta.sanma,
          length: meta.length,
          botKind: meta.botKind,
          humanSeat: meta.humanSeat,
          completed: true,
          finalScores: [...res.match_state.scores],
          log: recordedLog,
        });
      }
      setStepData({
        match_state: res.match_state,
        legal_turn_actions: res.legal_turn_actions,
        legal_call_actions: res.legal_call_actions,
        acted_seat: null,
        acted_summary: null,
      });
    } catch (err) {
      onNotify(String(err));
    } finally {
      setBusy(false);
    }
  }, [
    activeSanma,
    busy,
    engine,
    humanSeat,
    matchState,
    onNotify,
    recordedLog,
    settings.activeProfileId,
    startFreshMatch,
    tableWindMode,
  ]);

  const safetyByKind = useMemo(() => {
    const map = new Map<number, TileSafety>();
    if (coach) {
      for (const s of coach.tile_safeties) {
        map.set(s.tile_kind, s);
      }
    }
    return map;
  }, [coach]);

  const hasActiveThreat = useMemo(
    () => Boolean(coach?.threats.some((th) => th.is_riichi || th.tenpai_prob >= 0.45)),
    [coach],
  );

  // Floating tile ratings on the player's hand matching Solo Trainer (`PlayView`) 1:1
  const handAssistByTile = useMemo(
    () => (effectiveShowCoach && isHumanTurn ? buildHandTileAssistMap(coach) : new Map()),
    [coach, effectiveShowCoach, isHumanTurn],
  );

  const legalTurnActions = useMemo(
    () => stepData?.legal_turn_actions ?? [],
    [stepData?.legal_turn_actions],
  );
  const legalCallActions = useMemo(
    () => stepData?.legal_call_actions ?? [],
    [stepData?.legal_call_actions],
  );

  const riichiLegalTileKeys = useMemo(() => {
    const set = new Set<string>();
    for (const a of legalTurnActions) {
      if (a.action === 'discard' && a.declare_riichi) {
        set.add(tileKey(a.tile));
      }
    }
    return set;
  }, [legalTurnActions]);

  const normalDiscardTileKeys = useMemo(() => {
    const set = new Set<string>();
    for (const a of legalTurnActions) {
      if (a.action === 'discard' && !a.declare_riichi) {
        set.add(tileKey(a.tile));
      }
    }
    return set;
  }, [legalTurnActions]);

  const canTsumo = legalTurnActions.some((a) => a.action === 'tsumo');
  const canKita = legalTurnActions.some((a) => a.action === 'kita');
  const canKyuushu = legalTurnActions.some((a) => a.action === 'kyuushu_kyuuhai');
  const ankanActions = legalTurnActions.filter(
    (a): a is Extract<TurnAction4p, { action: 'ankan' }> => a.action === 'ankan',
  );
  const kakanActions = legalTurnActions.filter(
    (a): a is Extract<TurnAction4p, { action: 'kakan' }> => a.action === 'kakan',
  );

  const handleExplainCoachYaku = useCallback(
    async (
      action: ExplainActionKind,
      tile: Tile,
      forceDama?: boolean | null,
      pureDama?: boolean,
    ): Promise<DiscardYakuBreakdown> => {
      if (!round) throw new Error('No active round');
      const maxEvShanten = Math.max(3, settings.assistShantenThreshold);
      return engine.explain4pCoachYaku({
        round,
        seat: humanSeat,
        action,
        tile,
        force_dama: forceDama ?? null,
        pure_dama: Boolean(pureDama),
        options: buildTableEvOptions(settings, maxEvShanten),
      });
    },
    [engine, humanSeat, round, settings],
  );

  const coachContextKey = useMemo(() => {
    if (!decisionKey) return 'empty';
    return `${decisionKey}:${coachOptionsSig}`;
  }, [coachOptionsSig, decisionKey]);

  const seatWindLabels = useMemo(() => {
    if (!round) return ['East', 'South', 'West', 'North'];
    return [0, 1, 2, 3].map((s) => t(WIND_KEYS[seatWindFor(s, round.dealer, playerCount)]));
  }, [playerCount, round, t]);

  const renderOpponentSeat = (seatIdx: number, positionLabel: string) => {
    if (!round) return null;
    const st: SeatState4p = round.seats[seatIdx];
    const wind = seatWindFor(seatIdx, round.dealer, playerCount);
    const isActiveSeat =
      (phase?.phase === 'awaiting_turn_action' && phase.seat === seatIdx) ||
      (phase?.phase === 'awaiting_calls' && phase.discarder === seatIdx);
    const threat = coach?.threats.find((th) => th.seat === seatIdx);

    return (
      <div
        className={`rounded-xl border p-2.5 transition ${
          isActiveSeat
            ? 'border-emerald-400/70 bg-emerald-500/15 shadow-sm'
            : 'border-white/12 bg-black/25'
        }`}
      >
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1 text-xs">
          <div className="flex items-center gap-1.5 font-bold">
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                seatIdx === round.dealer
                  ? 'bg-rose-500/30 text-rose-100 ring-1 ring-rose-400/40'
                  : 'bg-white/12 text-slate-100'
              }`}
            >
              {t(WIND_KEYS[wind])}
            </span>
            <span className="text-slate-100/85">{positionLabel}</span>
            {st.riichi_turn != null && (
              <span className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-black text-white">
                {t('mahjong:ev_riichi_badge')}
              </span>
            )}
          </div>
          <div className="font-mono text-xs font-extrabold tabular-nums text-white">
            {st.score.toLocaleString()}
          </div>
        </div>

        {/* Threat summary chip when Coach is visible */}
        {effectiveShowCoach && threat && (threat.is_riichi || threat.open_melds_count > 0) && (
          <div className="mb-1.5 flex flex-wrap gap-1 text-[10px]">
            <span
              className={`rounded border px-1.5 py-0.5 font-semibold ${
                threat.is_riichi
                  ? 'border-rose-400/50 bg-rose-500/25 text-rose-100'
                  : 'border-amber-400/50 bg-amber-500/25 text-amber-100'
              }`}
            >
              {t('mahjong:table4p_threat_tenpai', {
                pct: Math.round(threat.tenpai_prob * 100),
                cost: Math.round(threat.expected_win_cost).toLocaleString(),
              })}
            </span>
            {threat.is_riichi && (
              <span className="rounded border border-white/15 bg-black/30 px-1.5 py-0.5 text-slate-200/85">
                {t('mahjong:table4p_suji_left', {
                  live: Math.round(threat.live_suji_count),
                  total: threat.total_suji_count,
                })}
              </span>
            )}
          </div>
        )}

        {/* Opponent Called Melds & 3P Kita */}
        {(st.melds.length > 0 || (st.kita_tiles?.length ?? 0) > 0) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            {st.melds.map((m, mi) => (
              <div
                key={mi}
                className="flex items-center gap-0.5 rounded border border-white/12 bg-black/25 px-1 py-0.5"
              >
                {calledMeldToTiles(m).map((mt, ti) => (
                  <TileView
                    key={ti}
                    tile={mt}
                    size="xs"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                ))}
              </div>
            ))}
            {(st.kita_tiles?.length ?? 0) > 0 && (
              <div className="flex items-center gap-0.5 rounded border border-cyan-400/45 bg-cyan-500/20 px-1 py-0.5 text-cyan-100">
                <span className="me-0.5 text-[9px] font-bold">{t('mahjong:action_kita')}</span>
                {(st.kita_tiles ?? []).map((kt, ki) => (
                  <TileView
                    key={ki}
                    tile={kt}
                    size="xs"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* Opponent River */}
        <div className="flex flex-wrap gap-0.5">
          {st.river.length === 0 ? (
            <span className="text-[11px] opacity-45">—</span>
          ) : (
            st.river.map((rt, ri) => (
              <div
                key={ri}
                className={`relative ${rt.was_called ? 'opacity-35' : ''} ${
                  rt.is_riichi ? 'mx-1 rotate-90 self-center' : ''
                }`}
              >
                <TileView
                  tile={rt.tile}
                  size="xs"
                  theme={settings.theme}
                  tileSet={settings.tileSet}
                  indicesMode={settings.tileIndices}
                  colorblindMarkers={settings.colorblindMarkers}
                />
              </div>
            ))
          )}
        </div>
      </div>
    );
  };

  const humanSeatState = round ? round.seats[humanSeat] : null;
  const humanTiles = useMemo(
    () => (humanSeatState ? handCountsToTiles(humanSeatState.hand, humanSeatState.last_draw) : []),
    [humanSeatState],
  );
  const doraTiles = useMemo(() => (round ? wall136DoraIndicators(round.wall) : []), [round]);
  const liveRemaining = round ? wall136LiveRemaining(round.wall) : 0;

  // Keep keyboard cursor aligned to the newly drawn tile on each human turn (matching PlayView)
  useEffect(() => {
    if (isHumanTurn && humanTiles.length > 0) {
      setCursorIdx(humanTiles.length - 1);
    }
  }, [isHumanTurn, humanTiles.length, round?.wall.live_cursor]);

  const handleCopyMpsz = useCallback(async () => {
    if (humanTiles.length === 0) return;
    const mpsz = await engine.formatMpsz(humanTiles);
    try {
      await navigator.clipboard.writeText(mpsz);
      onNotify(`${t('common:copied_toast')} (${mpsz})`);
    } catch {
      onNotify(`MPSZ: ${mpsz}`);
    }
  }, [engine, humanTiles, onNotify, t]);

  const handleShareTableUrl = useCallback(
    async (quiz: boolean) => {
      if (!round) return;
      const spec = roundStateToCustomTableSpec(round, humanSeat, false);
      const url = encodeTableUrl({
        spec,
        preset: settings.rules.preset,
        quiz,
      });
      try {
        await navigator.clipboard.writeText(url);
        onNotify(quiz ? t('common:copied_quiz_toast') : t('common:copied_position_toast'));
      } catch {
        onNotify(url);
      }
    },
    [humanSeat, onNotify, round, settings.rules.preset, t],
  );

  // Keyboard shortcuts matching Solo Trainer (`H` Coach, `R`/↑ Riichi, `K` Kita, `Space` Tsumogiri,
  // `Enter` Tsumo/Ron/Next, `Esc` Cancel/Pass, `1-9,0,-,=,Backspace` quick discards)
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const onInteractiveControl =
        target instanceof HTMLButtonElement ||
        target instanceof HTMLAnchorElement ||
        Boolean(target?.closest('button, a, [role="button"]'));

      const keyLower = e.key.toLowerCase();

      if (keyLower === 'h') {
        e.preventDefault();
        toggleShowCoach();
        return;
      }

      if (keyLower === 'a' && onUpdateSettings) {
        e.preventDefault();
        const next = !settings.assistEnabled;
        if (!next) {
          setManualEvDecisionKey(null);
        }
        onUpdateSettings({ assistEnabled: next });
        return;
      }

      if (e.key === 'Escape') {
        if (riichiArmed) {
          e.preventDefault();
          setRiichiArmed(false);
          return;
        }
        if (isHumanCallWindow && !busy) {
          e.preventDefault();
          void handleCallAction({ action: 'pass' });
          return;
        }
        return;
      }

      if (phase?.phase === 'round_over') {
        if ((e.key === 'Enter' || e.key === ' ') && !onInteractiveControl && !busy) {
          if (matchState && !matchState.match_over) {
            e.preventDefault();
            void handleAdvanceRound();
          }
        }
        return;
      }

      if (isHumanCallWindow && !busy) {
        if (e.key === 'Enter' && !onInteractiveControl) {
          const canRon = legalCallActions.some((a) => a.action === 'ron');
          if (canRon) {
            e.preventDefault();
            void handleCallAction({ action: 'ron' });
          }
        }
        return;
      }

      if (!isHumanTurn || busy) return;

      if (e.key === 'ArrowLeft' && humanTiles.length > 0) {
        e.preventDefault();
        setCursorIdx((i) => Math.max(0, Math.min(i, humanTiles.length - 1) - 1));
        return;
      }

      if (e.key === 'ArrowRight' && humanTiles.length > 0) {
        e.preventDefault();
        setCursorIdx((i) => Math.min(humanTiles.length - 1, i + 1));
        return;
      }

      if (e.key === 'Enter' && !onInteractiveControl && canTsumo) {
        e.preventDefault();
        void handleTurnAction({ action: 'tsumo' });
        return;
      }

      if (
        (e.key === 'ArrowDown' || (e.key === 'Enter' && !onInteractiveControl)) &&
        humanTiles.length > 0
      ) {
        const clamped = Math.max(0, Math.min(cursorIdx, humanTiles.length - 1));
        const targetTile = humanTiles[clamped];
        const tk = tileKey(targetTile);
        const wantRiichi = riichiArmed;
        if (wantRiichi ? riichiLegalTileKeys.has(tk) : normalDiscardTileKeys.has(tk)) {
          e.preventDefault();
          void handleTurnAction({
            action: 'discard',
            tile: targetTile,
            declare_riichi: wantRiichi,
          });
        }
        return;
      }

      if (keyLower === 'r' || e.key === 'ArrowUp') {
        if (riichiLegalTileKeys.size > 0) {
          e.preventDefault();
          setRiichiArmed((v) => !v);
        }
        return;
      }

      if (keyLower === 'k') {
        if (canKita) {
          e.preventDefault();
          void handleTurnAction({ action: 'kita' });
        }
        return;
      }

      if (keyLower === 'z' && humanTiles.length > 0 && round) {
        e.preventDefault();
        setRiichiArmed(false);
        const doraKinds = doraTiles.map((d) => d.kind);
        void engine
          .findIsolatedHonor(humanTiles, doraKinds, activeSanma, Boolean(round.rules.sanma_kita))
          .then((honorTile) => {
            if (!honorTile) {
              onNotify(t('mahjong:toast_no_isolated_honor'));
              return;
            }
            const match = humanTiles.find(
              (ht) => ht.kind === honorTile.kind && normalDiscardTileKeys.has(tileKey(ht)),
            );
            if (match) {
              void handleTurnAction({ action: 'discard', tile: match, declare_riichi: false });
            }
          });
        return;
      }

      if (e.key === ' ' && !onInteractiveControl && humanTiles.length > 0) {
        const lastTile = humanTiles[humanTiles.length - 1];
        const tk = tileKey(lastTile);
        const wantRiichi = riichiArmed;
        if (wantRiichi ? riichiLegalTileKeys.has(tk) : normalDiscardTileKeys.has(tk)) {
          e.preventDefault();
          void handleTurnAction({
            action: 'discard',
            tile: lastTile,
            declare_riichi: wantRiichi,
          });
        }
        return;
      }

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
      if (e.code in codeMap && codeMap[e.code] < humanTiles.length) {
        const tile = humanTiles[codeMap[e.code]];
        const tk = tileKey(tile);
        const wantRiichi = riichiArmed || e.shiftKey;
        if (wantRiichi && riichiLegalTileKeys.has(tk)) {
          e.preventDefault();
          void handleTurnAction({ action: 'discard', tile, declare_riichi: true });
        } else if (!wantRiichi && normalDiscardTileKeys.has(tk)) {
          e.preventDefault();
          void handleTurnAction({ action: 'discard', tile, declare_riichi: false });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeSanma,
    busy,
    canKita,
    canTsumo,
    cursorIdx,
    doraTiles,
    engine,
    handleAdvanceRound,
    handleCallAction,
    handleTurnAction,
    humanTiles,
    isActive,
    isHumanCallWindow,
    isHumanTurn,
    legalCallActions,
    matchState,
    normalDiscardTileKeys,
    onNotify,
    onUpdateSettings,
    phase?.phase,
    riichiArmed,
    riichiLegalTileKeys,
    round,
    settings.assistEnabled,
    t,
    toggleShowCoach,
  ]);

  const canDeclareRiichiNow = isHumanTurn && !busy && riichiLegalTileKeys.size > 0;
  const currentShanten = coach?.shanten ?? null;

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-12 xl:items-start">
      {/* Left 7 Columns: Unified Toolbar + Green Felt Table (matching Solo Trainer 1:1) */}
      <div className="space-y-3 xl:col-span-7">
        {/* Compact Toolbar matching PlayToolbar */}
        <div className="futari-panel relative z-30 flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* 4P | 3P Segmented Toggle (emerald 4P / amber 3P matching PlayToolbar) */}
            <div
              role="group"
              aria-label={t('mahjong:players_toggle_label')}
              className={`inline-flex h-7 items-stretch overflow-hidden rounded-lg border p-0.5 ${
                isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
              }`}
            >
              <button
                type="button"
                aria-pressed={!activeSanma}
                onClick={() => {
                  setIsSanmaTable(false);
                  void startFreshMatch(false);
                }}
                className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
                  !activeSanma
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
                aria-pressed={activeSanma}
                onClick={() => {
                  setIsSanmaTable(true);
                  void startFreshMatch(true);
                }}
                className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
                  activeSanma
                    ? 'bg-amber-400 text-slate-950 shadow-sm'
                    : isLight
                      ? 'text-slate-700 hover:bg-slate-900/10'
                      : 'text-slate-200/80 hover:bg-white/10'
                }`}
              >
                {t('mahjong:mode_3p_short')}
              </button>
            </div>

            <span
              className={`mx-0.5 h-5 w-px ${isLight ? 'bg-slate-900/15' : 'bg-white/15'}`}
              aria-hidden="true"
            />

            {/* Tonpuu | Hanchan | Random | Fixed Progression Toggle */}
            <div
              className={`inline-flex h-7 items-stretch overflow-hidden rounded-lg border p-0.5 text-xs ${
                isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
              }`}
            >
              {(
                [
                  { id: 'tonpuu', label: t('mahjong:table4p_east_only') },
                  { id: 'hanchan', label: t('mahjong:table4p_hanchan') },
                  { id: 'random', label: t('mahjong:wind_mode_random') },
                  { id: 'fixed', label: t('mahjong:wind_mode_fixed') },
                ] as { id: WindProgressionMode; label: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={tableWindMode === opt.id}
                  onClick={() => {
                    const nextScoreMode =
                      opt.id === 'random' && settings.table4pScoreMode === 'standard'
                        ? 'simulated'
                        : (opt.id === 'tonpuu' || opt.id === 'hanchan') &&
                            settings.table4pScoreMode === 'simulated'
                          ? 'standard'
                          : settings.table4pScoreMode;
                    const patch: Partial<AppSettings> = {
                      table4pWindMode: opt.id,
                      table4pScoreMode: nextScoreMode,
                    };
                    onUpdateSettings?.(patch);
                    if (opt.id === 'fixed') {
                      setSetupOpen(true);
                    } else {
                      void startFreshMatch(activeSanma, patch);
                    }
                  }}
                  className={`inline-flex items-center rounded-md px-2 font-bold leading-none transition cursor-pointer ${
                    tableWindMode === opt.id
                      ? 'bg-emerald-500 text-slate-950 shadow-sm'
                      : isLight
                        ? 'text-slate-700 hover:bg-slate-900/10'
                        : 'text-slate-200/80 hover:bg-white/10'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setSetupOpen(true)}
              title={t('mahjong:table4p_setup_title')}
              className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs font-semibold"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>
                {settings.table4pScoreMode === 'simulated'
                  ? t('mahjong:table4p_score_simulated_short')
                  : settings.table4pScoreMode === 'custom'
                    ? t('mahjong:table4p_score_custom')
                    : t('mahjong:table4p_score_standard_short')}
              </span>
            </button>

            {/* Bot Selector */}
            <div
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs ${
                isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
              }`}
            >
              <Bot className="h-3.5 w-3.5 opacity-75" />
              <select
                aria-label={t('mahjong:table4p_bot_label')}
                value={botKind}
                onChange={(e) => setBotKind(e.target.value as BotKind)}
                className="bg-transparent font-semibold outline-none"
              >
                <option value="houou_analytical" className="text-slate-900">
                  {t('mahjong:bot_houou_analytical')}
                </option>
                <option value="fast" className="text-slate-900">
                  {t('mahjong:bot_fast')}
                </option>
              </select>
            </div>

            {branchLabel && (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                  isLight
                    ? 'border-sky-600/40 bg-sky-100 text-sky-900'
                    : 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                }`}
              >
                <GitBranch className="h-3 w-3" />
                {branchLabel}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopyMpsz()}
              disabled={humanTiles.length === 0}
              className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs disabled:opacity-40"
            >
              <Copy className="h-3.5 w-3.5" />
              <span>{t('common:btn_copy_mpsz')}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleShareTableUrl(false)}
              disabled={!round}
              title={t('common:btn_share_position')}
              className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs disabled:opacity-40"
            >
              <Link2 className="h-3.5 w-3.5" />
              <span>{t('common:btn_share_position')}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleShareTableUrl(true)}
              disabled={!round}
              title={t('common:btn_share_quiz')}
              className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs disabled:opacity-40"
            >
              <Share2 className="h-3.5 w-3.5" />
              <span>{t('common:btn_share_quiz')}</span>
            </button>
            {recordedLog && onReviewLog && (
              <button
                type="button"
                onClick={() => onReviewLog(recordedLog, Math.max(0, recordedLog.kyokus.length - 1))}
                className="futari-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs font-semibold"
              >
                <FileText className="h-3.5 w-3.5" />
                <span>{t('mahjong:table4p_review_log')}</span>
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void startFreshMatch(activeSanma)}
              className="futari-btn-primary inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-bold"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
              <span>
                {tableWindMode === 'random' || tableWindMode === 'fixed'
                  ? t('mahjong:table4p_new_round')
                  : t('mahjong:table4p_new_match')}
              </span>
            </button>
          </div>
        </div>

        {/* Signature Green Felt Table Surface (matching PlayView 1:1) */}
        <div className="futari-table relative space-y-3 rounded-2xl border border-white/15 p-2.5 sm:p-4 md:p-5 shadow-2xl">
          {!round ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm opacity-75">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t('common:loading')}</span>
            </div>
          ) : (
            <>
              {/* Unified Table Status Header: Round, Shanten, Live Wall, Sticks, Dora */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSetupOpen(true)}
                    title={t('mahjong:table4p_setup_title')}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-white/15 bg-black/35 px-3 py-1 text-xs font-bold tracking-wide tabular-nums transition hover:border-emerald-300/60 hover:bg-black/50"
                  >
                    <span>
                      {t(WIND_KEYS[round.round_wind])} {round.kyoku + 1}
                    </span>
                    {round.honba > 0 && (
                      <span className="opacity-80">
                        · {t('mahjong:table4p_honba', { count: round.honba })}
                      </span>
                    )}
                  </button>
                  {currentShanten !== null && (
                    <span className="rounded-full border border-emerald-400/35 bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-200">
                      {currentShanten === -1
                        ? t('mahjong:status_agari')
                        : currentShanten === 0
                          ? t('mahjong:status_tenpai')
                          : t('mahjong:status_shanten', { count: currentShanten })}
                    </span>
                  )}
                  <span className="rounded-full border border-white/10 bg-black/25 px-2.5 py-1 text-[11px] font-semibold text-slate-100/90 tabular-nums">
                    {t('mahjong:table4p_live_left', { count: liveRemaining })} ·{' '}
                    {t('mahjong:table4p_riichi_sticks', { count: round.riichi_sticks })}
                  </span>
                  <span className="rounded-full border border-white/10 bg-black/25 px-2.5 py-0.5 text-[11px] font-medium text-slate-200/85">
                    {t(`mahjong:preset_${settings.rules.preset}`)}
                  </span>
                </div>

                {/* Dora Indicators Pocket (matching PlayView) */}
                <div
                  className="flex items-center gap-1.5 rounded-xl bg-black/30 px-3 py-1.5"
                  dir="ltr"
                >
                  <span className="text-[11px] font-medium opacity-75">
                    {t('mahjong:dora_indicator')}:
                  </span>
                  <div className="flex items-center gap-0.5">
                    {doraTiles.map((dt, di) => (
                      <TileView
                        key={di}
                        tile={dt}
                        size="sm"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                    ))}
                  </div>
                </div>
              </div>

              {/* Opponents on the Felt (Toimen across in 4P; Kamicha | Shimocha side by side) */}
              {!activeSanma && (
                <div className="mx-auto max-w-lg">
                  {renderOpponentSeat((humanSeat + 2) % 4, t('mahjong:seat_toimen'))}
                </div>
              )}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {renderOpponentSeat(
                  (humanSeat + playerCount - 1) % playerCount,
                  t('mahjong:seat_kamicha'),
                )}
                {renderOpponentSeat((humanSeat + 1) % playerCount, t('mahjong:seat_shimocha'))}
              </div>

              {/* Round Over Banner */}
              {phase?.phase === 'round_over' && phase.outcome && (
                <div className="rounded-xl border border-amber-400/50 bg-black/45 p-3.5 text-slate-100">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-sm font-black text-amber-200">
                        <Trophy className="h-4 w-4 text-amber-400" />
                        {phase.outcome.type === 'tsumo' &&
                          t('mahjong:table4p_outcome_tsumo', {
                            seat: t(
                              WIND_KEYS[
                                seatWindFor(phase.outcome.winner, round.dealer, playerCount)
                              ],
                            ),
                            pts: phase.outcome.score.points.toLocaleString(),
                            han: phase.outcome.score.han,
                            fu: phase.outcome.score.fu,
                          })}
                        {phase.outcome.type === 'ron' &&
                          t('mahjong:table4p_outcome_ron', {
                            count: phase.outcome.winners.length,
                            pts: phase.outcome.winners
                              .reduce((acc, w) => acc + w.score.points, 0)
                              .toLocaleString(),
                          })}
                        {phase.outcome.type === 'exhaustive_draw' &&
                          t('mahjong:table4p_outcome_draw')}
                        {phase.outcome.type === 'abortive_draw' &&
                          t('mahjong:table4p_outcome_abortive', {
                            kind: phase.outcome.kind,
                          })}
                      </div>
                      {phase.outcome.type === 'tsumo' && phase.outcome.score.yaku.length > 0 && (
                        <div className="flex flex-wrap gap-1 text-[11px]">
                          {phase.outcome.score.yaku.map((y, yi) => (
                            <span
                              key={yi}
                              className="rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-semibold text-slate-100"
                            >
                              {t(`yaku:${y.yaku}`, { defaultValue: y.yaku })} ({y.han})
                            </span>
                          ))}
                        </div>
                      )}
                      {phase.outcome.type === 'ron' &&
                        phase.outcome.winners.map((w, wi) => (
                          <div key={wi} className="flex flex-wrap items-center gap-1 text-[11px]">
                            <span className="font-bold">
                              {t(WIND_KEYS[seatWindFor(w.seat, round.dealer, playerCount)])} (
                              {w.score.points.toLocaleString()}):
                            </span>
                            {w.score.yaku.map((y, yi) => (
                              <span
                                key={yi}
                                className="rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-semibold text-slate-100"
                              >
                                {t(`yaku:${y.yaku}`, { defaultValue: y.yaku })} ({y.han})
                              </span>
                            ))}
                          </div>
                        ))}
                      {'point_deltas' in phase.outcome && (
                        <div className="flex flex-wrap gap-3 text-xs font-mono">
                          {phase.outcome.point_deltas.slice(0, playerCount).map((d, sIdx) => (
                            <span
                              key={sIdx}
                              className={
                                d > 0
                                  ? 'font-bold text-emerald-300'
                                  : d < 0
                                    ? 'font-bold text-rose-300'
                                    : 'opacity-70'
                              }
                            >
                              {t(WIND_KEYS[seatWindFor(sIdx, round.dealer, playerCount)])}:{' '}
                              {d >= 0 ? `+${d.toLocaleString()}` : d.toLocaleString()}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {recordedLog && onReviewLog && (
                        <button
                          type="button"
                          onClick={() =>
                            onReviewLog(recordedLog, Math.max(0, recordedLog.kyokus.length - 1))
                          }
                          className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          {t('mahjong:table4p_review_log')}
                        </button>
                      )}
                      {matchState?.match_over ? (
                        <button
                          type="button"
                          onClick={() => void startFreshMatch(activeSanma)}
                          className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          {t('mahjong:table4p_new_match')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAdvanceRound()}
                          className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                        >
                          <FastForward className="h-3.5 w-3.5" />
                          {t('mahjong:table4p_next_round')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Human Player Area on the Felt (River + Call/Riichi Prompts + Closed Hand + Bottom Action Bar) */}
              {humanSeatState && (
                <div className="space-y-2.5 pt-1">
                  {/* Human River Box matching PlayView */}
                  <div className="rounded-xl bg-black/20 p-3" dir="ltr">
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 font-bold">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                            humanSeat === round.dealer
                              ? 'bg-rose-500/30 text-rose-100 ring-1 ring-rose-400/40'
                              : 'bg-white/15 text-white'
                          }`}
                        >
                          {t(WIND_KEYS[seatWindFor(humanSeat, round.dealer, playerCount)])}
                        </span>
                        <span>{t('mahjong:table4p_you')}</span>
                        <span className="font-mono text-xs font-extrabold tabular-nums text-emerald-200">
                          {humanSeatState.score.toLocaleString()} pts
                        </span>
                        {humanSeatState.riichi_turn != null && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-black text-white">
                            <Flame className="h-3 w-3" />
                            {t('mahjong:ev_riichi_badge')}
                          </span>
                        )}
                        {humanSeatState.riichi_furiten || humanSeatState.temporary_furiten ? (
                          <span className="rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                            {t('mahjong:furiten_badge')}
                          </span>
                        ) : null}
                      </div>
                      <span className="hidden text-[11px] opacity-60 sm:inline">
                        {t('mahjong:controls_hint_desktop')}
                      </span>
                    </div>
                    <div className="flex min-h-[38px] flex-wrap items-center gap-1">
                      {humanSeatState.river.length === 0 ? (
                        <span className="text-[11px] opacity-40">
                          {t('mahjong:discards_river')}
                        </span>
                      ) : (
                        humanSeatState.river.map((rt, ri) => (
                          <div
                            key={ri}
                            className={`${rt.was_called ? 'opacity-35' : ''} ${
                              rt.is_riichi ? 'mx-1 rotate-90 self-center' : ''
                            }`}
                          >
                            <TileView
                              tile={rt.tile}
                              size="sm"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Call Prompt Bar */}
                  {isHumanCallWindow && phase?.phase === 'awaiting_calls' && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/60 bg-amber-500/20 p-2.5">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-amber-100">
                        <span>{t('mahjong:table4p_call_prompt')}</span>
                        <TileView
                          tile={phase.tile}
                          size="xs"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {legalCallActions
                          .filter((a) => a.action !== 'pass')
                          .map((act, idx) => (
                            <button
                              key={idx}
                              type="button"
                              disabled={busy}
                              onClick={() => void handleCallAction(act)}
                              className={`rounded-lg px-3 py-1.5 text-xs font-extrabold transition cursor-pointer ${
                                act.action === 'ron'
                                  ? 'bg-rose-500 text-white hover:bg-rose-400'
                                  : 'bg-amber-400 text-slate-950 hover:bg-amber-300'
                              }`}
                            >
                              {act.action === 'ron' && t('mahjong:action_ron')}
                              {act.action === 'pon' &&
                                `${t('mahjong:action_pon')} (${formatMeldLabel(act.meld)})`}
                              {act.action === 'chi' &&
                                `${t('mahjong:action_chi')} (${formatMeldLabel(act.meld)})`}
                              {act.action === 'daiminkan' &&
                                `${t('mahjong:action_kan')} (${formatMeldLabel(act.meld)})`}
                            </button>
                          ))}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleCallAction({ action: 'pass' })}
                          className="futari-btn-secondary px-3 py-1.5 text-xs font-bold text-white"
                        >
                          {t('mahjong:action_pass')} (Esc)
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Armed Riichi Banner (matching PlayView) */}
                  {riichiArmed && (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-400/60 bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-100">
                      <span className="inline-flex items-center gap-1.5">
                        <Flame className="h-3.5 w-3.5 text-rose-300" />
                        {t('mahjong:riichi_armed_banner')}
                      </span>
                    </div>
                  )}

                  {/* Human Closed Hand + Called Melds (Exact PlayView Fluid Rack) */}
                  <div className="space-y-2.5 pb-5 pt-4" dir="ltr">
                    <div className="mx-auto flex w-full flex-nowrap items-end justify-center gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-5">
                      {humanTiles.map((tile, idx) => {
                        const tk = tileKey(tile);
                        const isLastDrawn =
                          Boolean(humanSeatState.last_draw) && idx === humanTiles.length - 1;
                        const canClick =
                          isHumanTurn &&
                          !busy &&
                          (riichiArmed
                            ? riichiLegalTileKeys.has(tk)
                            : normalDiscardTileKeys.has(tk));
                        const canQuickRiichi = isHumanTurn && !busy && riichiLegalTileKeys.has(tk);
                        const safety = safetyByKind.get(tile.kind);
                        const safetyTagKey = safety ? shortSafetyTagKey(safety) : null;
                        const tileAssist = handAssistByTile.get(tk);
                        const riichiHighlight =
                          isHumanTurn && riichiArmed && riichiLegalTileKeys.size > 0
                            ? riichiLegalTileKeys.has(tk)
                              ? 'valid'
                              : 'dimmed'
                            : undefined;
                        return (
                          <div
                            key={`${tk}-${idx}`}
                            className={`flex min-w-0 flex-1 max-w-[3.4rem] flex-col items-center max-[460px]:w-[calc((100%-20px)/7)] max-[460px]:flex-none ${
                              isLastDrawn ? 'ms-1.5 sm:ms-3 max-[460px]:ms-0' : ''
                            }`}
                          >
                            {effectiveShowCoach && hasActiveThreat && safety && (
                              <span
                                title={
                                  safetyTagKey
                                    ? `${t(safetyTagKey)} · ${safety.reasons.join(' · ')}`
                                    : safety.reasons.join(' · ')
                                }
                                className={`mb-5 rounded border px-1 py-0.5 text-[9px] font-black leading-none tabular-nums ${safetyBadgeStyleOnFelt(
                                  safety,
                                )}`}
                              >
                                {safety.category === 'absolute_safe' ||
                                safety.deal_in_prob <= 0.0005
                                  ? '0%'
                                  : `${(safety.deal_in_prob * 100).toFixed(0)}%`}
                              </span>
                            )}
                            <div className="w-full">
                              <TileView
                                tile={tile}
                                size="fill"
                                selected={
                                  isHumanTurn &&
                                  !busy &&
                                  cursorIdx === idx &&
                                  humanSeatState.riichi_turn == null
                                }
                                interactive={canClick}
                                assistGrade={tileAssist?.grade}
                                assistEvLoss={tileAssist?.evLoss}
                                assistBadgeStyle={settings.assistBadgeStyle}
                                furitenRisk={tileAssist?.furitenRisk}
                                furitenProb={tileAssist?.furitenProb}
                                riichiHighlight={riichiHighlight}
                                shortcutLabel={
                                  isHumanTurn ? (isLastDrawn ? '␣' : SHORTCUT_KEYS[idx]) : undefined
                                }
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                                onClick={
                                  canClick
                                    ? () => {
                                        setCursorIdx(idx);
                                        void handleTurnAction({
                                          action: 'discard',
                                          tile,
                                          declare_riichi: riichiArmed,
                                        });
                                      }
                                    : undefined
                                }
                                onContextMenu={
                                  canQuickRiichi
                                    ? () => {
                                        setCursorIdx(idx);
                                        void handleTurnAction({
                                          action: 'discard',
                                          tile,
                                          declare_riichi: true,
                                        });
                                      }
                                    : undefined
                                }
                                onLongPress={
                                  canQuickRiichi
                                    ? () => {
                                        setCursorIdx(idx);
                                        void handleTurnAction({
                                          action: 'discard',
                                          tile,
                                          declare_riichi: true,
                                        });
                                      }
                                    : undefined
                                }
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Human Called Melds & 3P Kita */}
                    {(humanSeatState.melds.length > 0 ||
                      (humanSeatState.kita_tiles?.length ?? 0) > 0) && (
                      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                        {humanSeatState.melds.map((m, mi) => (
                          <div
                            key={mi}
                            className="flex items-center gap-0.5 rounded-lg border border-white/15 bg-black/25 p-1"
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
                          </div>
                        ))}
                        {(humanSeatState.kita_tiles?.length ?? 0) > 0 && (
                          <div className="flex items-center gap-0.5 rounded-lg border border-cyan-400/45 bg-cyan-500/20 p-1 text-cyan-100">
                            <span className="me-1 text-[10px] font-bold">
                              {t('mahjong:action_kita')}
                            </span>
                            {(humanSeatState.kita_tiles ?? []).map((kt, ki) => (
                              <TileView
                                key={ki}
                                tile={kt}
                                size="sm"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Persistent Bottom Action Bar & Assist/EV Controls (matching PlayView 1:1) */}
                  <div className="space-y-2.5 border-t border-white/10 pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (decisionKey) {
                            setManualEvDecisionKey(decisionKey);
                          }
                        }}
                        disabled={
                          (!isHumanTurn && !isHumanCallWindow) ||
                          busy ||
                          humanSeatState.riichi_turn != null
                        }
                        className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-45"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {t('mahjong:btn_what_to_discard')}
                      </button>
                      {isHumanTurn && canTsumo && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction({ action: 'tsumo' })}
                          className="rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-black text-white shadow hover:bg-rose-400 cursor-pointer"
                        >
                          {t('mahjong:btn_tsumo')} (↵)
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={riichiArmed}
                        disabled={!canDeclareRiichiNow}
                        onClick={() => setRiichiArmed((v) => !v)}
                        className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold text-white shadow transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                          riichiArmed
                            ? 'bg-rose-500 ring-2 ring-amber-300 shadow-lg shadow-rose-500/40'
                            : 'bg-rose-600 hover:bg-rose-500'
                        }`}
                      >
                        <Flame className="h-3.5 w-3.5" />
                        {riichiArmed
                          ? t('mahjong:btn_cancel_riichi')
                          : `${t('mahjong:btn_declare_riichi')} (↑)`}
                      </button>
                      {activeSanma && (
                        <button
                          type="button"
                          disabled={!isHumanTurn || busy || !canKita}
                          onClick={() => void handleTurnAction({ action: 'kita' })}
                          className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold shadow transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                            isHumanTurn && canKita
                              ? 'bg-amber-400 text-slate-950 ring-1 ring-amber-200/80 hover:bg-amber-300'
                              : 'bg-amber-500/20 text-amber-100'
                          }`}
                        >
                          {t('mahjong:btn_kita')} (K)
                        </button>
                      )}
                      {isHumanTurn &&
                        ankanActions.map((ak) => (
                          <button
                            key={`ankan-${ak.kind}`}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleTurnAction(ak)}
                            className="rounded-lg border border-violet-400/55 bg-violet-500/25 px-2.5 py-1.5 text-xs font-bold text-violet-100 hover:bg-violet-500/35 cursor-pointer"
                          >
                            {t('mahjong:ankan_badge')} {kindToMpsz(ak.kind, false)}
                          </button>
                        ))}
                      {isHumanTurn &&
                        kakanActions.map((kk) => (
                          <button
                            key={`kakan-${kk.kind}`}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleTurnAction(kk)}
                            className="rounded-lg border border-violet-400/55 bg-violet-500/25 px-2.5 py-1.5 text-xs font-bold text-violet-100 hover:bg-violet-500/35 cursor-pointer"
                          >
                            {t('mahjong:action_kakan')} {kindToMpsz(kk.kind, false)}
                          </button>
                        ))}
                      {isHumanTurn && canKyuushu && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction({ action: 'kyuushu_kyuuhai' })}
                          className="futari-btn-secondary px-2.5 py-1.5 text-xs font-bold text-white"
                        >
                          {t('mahjong:action_kyuushu')}
                        </button>
                      )}
                    </div>

                    {/* Assist & EV Controls (1:1 parity with Solo Trainer PlayView) */}
                    {onUpdateSettings && (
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
                                setManualEvDecisionKey(null);
                              }
                              onUpdateSettings({ assistEnabled: next });
                            }}
                            className="rounded accent-emerald-500"
                          />
                          <span>{t('mahjong:assist_toggle')} (A)</span>
                        </label>

                        <label className="inline-flex items-center gap-1.5">
                          <span className={settings.assistEnabled ? 'opacity-75' : 'opacity-40'}>
                            ≤
                          </span>
                          <select
                            value={settings.assistShantenThreshold}
                            disabled={!settings.assistEnabled}
                            onChange={(e) =>
                              onUpdateSettings({
                                assistShantenThreshold: Number(e.target.value),
                              })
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

                        <div className="flex flex-wrap items-center gap-2.5">
                          <label
                            className="inline-flex cursor-pointer items-center gap-1.5"
                            title={t('mahjong:realistic_opt_furiten_hint')}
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
                              onChange={(e) =>
                                onUpdateSettings({ realisticCutoff: e.target.checked })
                              }
                              className="rounded accent-sky-400"
                            />
                            <span>{t('mahjong:realistic_opt_cutoff')}</span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Right 5 Columns: Always-Mounted Sticky EV Panel (matching DiscardTablePanel 1:1) */}
      <div className="futari-panel flex flex-col p-4 xl:col-span-5 xl:sticky xl:top-16 xl:self-start xl:max-h-[calc(100dvh-6.75rem)] xl:min-h-[min(34rem,calc(100dvh-6.75rem))] xl:overflow-hidden">
        <TableCoachPanel
          settings={settings}
          coach={coach}
          loading={coachLoading}
          showEvPanel={effectiveShowCoach}
          quizLocked={quizLocked}
          onToggleShowEvPanel={toggleShowCoach}
          respectAssistThreshold
          contextKey={coachContextKey}
          onExplainYaku={handleExplainCoachYaku}
          onSelectDiscard={
            isHumanTurn
              ? (tile, declareRiichi) => {
                  const tk = tileKey(tile);
                  const useRiichi = Boolean(declareRiichi && riichiLegalTileKeys.has(tk));
                  if (useRiichi || normalDiscardTileKeys.has(tk) || riichiLegalTileKeys.has(tk)) {
                    void handleTurnAction({
                      action: 'discard',
                      tile,
                      declare_riichi: useRiichi,
                    });
                  }
                }
              : undefined
          }
          onSelectKita={
            isHumanTurn && canKita ? () => void handleTurnAction({ action: 'kita' }) : undefined
          }
          onSelectAnkan={
            isHumanTurn && ankanActions.length > 0
              ? (kind) => void handleTurnAction({ action: 'ankan', kind })
              : undefined
          }
          onSelectCall={
            isHumanCallWindow
              ? (opt: CallOptionAnalysis) => {
                  if (opt.meld.kind === 'chi') {
                    void handleCallAction({ action: 'chi', meld: opt.meld });
                  } else if (opt.meld.kind === 'pon') {
                    void handleCallAction({ action: 'pon', meld: opt.meld });
                  } else if (opt.meld.kind === 'daiminkan') {
                    void handleCallAction({ action: 'daiminkan', meld: opt.meld });
                  }
                }
              : undefined
          }
          onSelectPass={
            isHumanCallWindow ? () => void handleCallAction({ action: 'pass' }) : undefined
          }
          onToggleOpenEvStats={
            onUpdateSettings
              ? () => onUpdateSettings({ showOpenEvStats: settings.showOpenEvStats === false })
              : undefined
          }
          seatLabels={seatWindLabels}
          isSanma={activeSanma}
          emptyMessage={t('mahjong:table4p_coach_waiting')}
        />
      </div>

      {setupOpen && onUpdateSettings && (
        <TableStartSetupPopover
          settings={settings}
          sanma={activeSanma}
          onUpdateSettings={onUpdateSettings}
          onApplyAndDeal={(patch) => {
            onUpdateSettings(patch);
            void startFreshMatch(activeSanma, patch);
          }}
          onClose={() => setSetupOpen(false)}
        />
      )}
    </div>
  );
};
