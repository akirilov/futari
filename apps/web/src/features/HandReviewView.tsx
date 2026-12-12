import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  Flame,
  Link2,
  Lock,
  Play,
  Share2,
  SkipBack,
  SkipForward,
  Sparkles,
  Trophy,
} from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import {
  classifyFuritenRisk,
  encodeQuizUrl,
  GRADE_SYMBOLS,
  gradeFromEvRatio,
  kindToMpsz,
  sortTiles,
  tileKey,
  type AnkanAnalysis,
  type AssistGrade,
  type CustomScenario,
  type DiscardEntry,
  type DiscardYakuBreakdown,
  type EvModel,
  type ExplainActionKind,
  type HandAnalysisResult,
  type HandRecord,
  type KitaAnalysis,
  type Rules,
  type Tile,
  type TurnActionKind,
  type TurnLogEntry,
} from '../engine/types';
import {
  ankanAkadoraMask,
  buildAnkanQuad,
  buildVisibleStats,
  encodeAnkansMpsz,
  isMistakeTurn,
  isTurnAnalyzable,
  MAX_REVIEW_EV_SHANTEN,
} from '../engine/handUtils';
import {
  computeRemainingCounts,
  enrichAnalysisWithRiichi,
  hasPureDamaDivergence,
  type EnrichedDiscardCandidate,
} from '../engine/riichiAnalysis';
import { buildEvOptions, updateHandRecord, type AppSettings } from '../storage/db';
import { TileView } from '../components/TileView';
import { UkeirePopover } from '../components/UkeirePopover';
import { AvgWinPopover } from '../components/AvgWinPopover';
import { TenpaiWaitPopover } from '../components/TenpaiWaitPopover';
import { TableWindBadge } from '../components/TableWindBadge';
import { Term } from '../i18n/Term';

interface HandReviewViewProps {
  record: HandRecord;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onBack: () => void;
  onPlayFromTurn: (scenario: CustomScenario) => void;
  onRecordUpdated: (updated: HandRecord) => void;
  onNotify: (msg: string) => void;
}

const GRADE_PILL_STYLE: Record<AssistGrade, string> = {
  optimal: 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200',
  excellent: 'border-teal-400/50 bg-teal-500/20 text-teal-200',
  good: 'border-sky-400/50 bg-sky-500/20 text-sky-200',
  fair: 'border-amber-400/60 bg-amber-500/25 text-amber-200',
  poor: 'border-orange-400/70 bg-orange-500/30 text-orange-100',
  blunder: 'border-rose-400/80 bg-rose-600/35 text-rose-100',
};

const TILE_NORTH = 30;

interface EnrichedTurnAnalysis {
  analysis: HandAnalysisResult;
  canRiichi: boolean;
  candidates: EnrichedDiscardCandidate[];
  kitaCandidate: KitaAnalysis | null;
  ankanCandidates: AnkanAnalysis[];
  bestEv: number;
  bestIsKita: boolean;
  bestAnkan: AnkanAnalysis | null;
  bestCandidate: EnrichedDiscardCandidate | null;
  bestTile: Tile | null;
  bestAction: TurnActionKind;
  chosenCandidate: EnrichedDiscardCandidate | null;
  chosenAction: TurnActionKind;
  chosenEv: number | null;
  chosenEvLoss: number;
  chosenGrade: AssistGrade | null;
  chosenIsOptimal: boolean;
}

export const HandReviewView: React.FC<HandReviewViewProps> = ({
  record,
  settings,
  onUpdateSettings,
  onBack,
  onPlayFromTurn,
  onRecordUpdated,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);

  const [localRecord, setLocalRecord] = useState<HandRecord>(record);
  const originalEvModel: EvModel =
    localRecord.mode !== 'normal' ? 'solo' : (localRecord.ev_model ?? settings.evModel);
  const [reviewEvModel, setReviewEvModel] = useState<EvModel>(() =>
    record.mode !== 'normal' ? 'solo' : (record.ev_model ?? settings.evModel),
  );
  const turns = useMemo(() => localRecord.turn_log ?? [], [localRecord.turn_log]);

  // Default to the first mistake turn if one exists, otherwise turn 0
  const initialIdx = useMemo(() => {
    const firstMistake = turns.findIndex(isMistakeTurn);
    return firstMistake >= 0 ? firstMistake : 0;
  }, [turns]);

  const [turnIdx, setTurnIdx] = useState<number>(initialIdx);
  const [analysisCache, setAnalysisCache] = useState<Record<number, EnrichedTurnAnalysis>>({});
  const [analyzingTurn, setAnalyzingTurn] = useState<boolean>(false);
  const [analyzingAll, setAnalyzingAll] = useState<boolean>(false);
  const [analyzeProgress, setAnalyzeProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [settingsChangedInReview, setSettingsChangedInReview] = useState<boolean>(false);
  const cancelAllRef = useRef<boolean>(false);
  const lastSettingsKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setLocalRecord(record);
    setReviewEvModel(record.mode !== 'normal' ? 'solo' : (record.ev_model ?? settings.evModel));
    setAnalysisCache({});
    setSettingsChangedInReview(false);
    const tList = record.turn_log ?? [];
    const firstMistake = tList.findIndex(isMistakeTurn);
    setTurnIdx(firstMistake >= 0 ? firstMistake : 0);
    // Intentionally reset review state only when switching to a different hand record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.id, record.timestamp_ms]);

  const evSettingsKey = useMemo(
    () =>
      JSON.stringify([
        reviewEvModel,
        settings.deepTegawari,
        settings.maxCacheStates,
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
        settings.rules.preset,
        settings.rules.sanma_kita,
        settings.rules.ankan,
        settings.rules.round_wind,
        settings.rules.seat_wind,
        settings.rules.akadora,
        settings.rules.kiriage_mangan,
        settings.rules.double_riichi,
        settings.rules.ippatsu,
        settings.rules.uradora,
        settings.rules.max_turns,
      ]),
    [reviewEvModel, settings],
  );

  useEffect(() => {
    setAnalysisCache({});
    if (lastSettingsKeyRef.current !== null && lastSettingsKeyRef.current !== evSettingsKey) {
      setSettingsChangedInReview(true);
    }
    lastSettingsKeyRef.current = evSettingsKey;
  }, [evSettingsKey]);

  const currentTurn = turns[turnIdx] ?? null;
  const isResultStep = turnIdx === turns.length;
  const doraTile: Tile = useMemo(
    () =>
      localRecord.dora_indicator_tile ?? {
        kind: localRecord.dora_indicator,
        is_red: false,
      },
    [localRecord.dora_indicator, localRecord.dora_indicator_tile],
  );
  const uradoraTile: Tile | undefined = localRecord.uradora_indicator_tile;

  const reviewRules: Rules = useMemo(
    () => ({
      ...settings.rules,
      mode: localRecord.mode,
      sanma: Boolean(localRecord.sanma),
      round_wind: localRecord.round_wind ?? settings.rules.round_wind,
      seat_wind: localRecord.seat_wind ?? settings.rules.seat_wind,
    }),
    [
      localRecord.mode,
      localRecord.round_wind,
      localRecord.sanma,
      localRecord.seat_wind,
      settings.rules,
    ],
  );

  const computeTurnAnalysis = useCallback(
    async (entry: TurnLogEntry): Promise<EnrichedTurnAnalysis> => {
      const hand14 = [...entry.hand13, entry.drawn];
      const turnDoraTiles =
        entry.dora_indicators_before && entry.dora_indicators_before.length > 0
          ? entry.dora_indicators_before
          : [doraTile];
      const turnAnkans = entry.ankans_before ?? [];
      const turnAnkanKinds = turnAnkans.map((q) => q[0].kind);
      const turnAnkanAka = ankanAkadoraMask(turnAnkans);
      const turnKitaCount = reviewRules.sanma ? (entry.kita_count_before ?? 0) : 0;
      const turnKitaTiles: Tile[] = Array.from({ length: turnKitaCount }, () => ({
        kind: TILE_NORTH,
        is_red: false,
      }));
      const { vis, visAka } = buildVisibleStats(
        turnDoraTiles,
        entry.discards_before,
        turnKitaTiles,
        turnAnkans.flat(),
      );
      const discardsBeforeKinds = entry.discards_before.map((d) => d.tile.kind);
      const evOptions = buildEvOptions(
        { ...settings, evModel: reviewEvModel },
        MAX_REVIEW_EV_SHANTEN,
      );
      const res = await engine.analyzeDiscards({
        hand14,
        dora_indicators: turnDoraTiles.map((d) => d.kind),
        visible_outside: vis,
        visible_akadora: visAka,
        discarded_kinds: discardsBeforeKinds,
        turn: entry.turn,
        kita_dora: turnKitaCount,
        ankans: turnAnkanKinds,
        ankan_akadora: turnAnkanAka,
        rules: reviewRules,
        options: evOptions,
      });

      const enriched = await enrichAnalysisWithRiichi({
        engine,
        analysis: res,
        hand14,
        doraIndicators: turnDoraTiles.map((d) => d.kind),
        visibleOutside: vis,
        visibleAkadora: visAka,
        discardsBeforeKinds,
        turn: entry.turn,
        kitaDora: turnKitaCount,
        ankans: turnAnkanKinds,
        ankanAkadora: turnAnkanAka,
        canRiichi: !entry.was_riichi_locked && entry.turn < res.max_turns,
        rules: reviewRules,
        options: evOptions,
        extraTileToEval: entry.called_ankan || entry.called_kita ? null : entry.chosen_discard,
      });

      const {
        canRiichi,
        candidates,
        kitaCandidate,
        ankanCandidates,
        bestEv,
        bestIsKita,
        bestCandidate,
        bestAnkan,
      } = enriched;
      const chosenCandidate =
        entry.called_ankan || entry.called_kita
          ? null
          : (candidates.find(
              (c) =>
                c.cand.discard.kind === entry.chosen_discard.kind &&
                c.cand.discard.is_red === entry.chosen_discard.is_red,
            ) ?? null);
      const chosenAnkan = entry.called_ankan
        ? (ankanCandidates.find((a) => a.tile.kind === entry.chosen_discard.kind) ?? null)
        : null;

      const chosenAction: TurnActionKind = entry.called_kita
        ? 'kita'
        : entry.called_ankan
          ? 'ankan'
          : entry.declared_riichi
            ? 'riichi'
            : canRiichi && (chosenCandidate?.cand.shanten === 0 || entry.shanten_after === 0)
              ? 'dama'
              : 'discard';

      let chosenEv: number | null = null;
      let chosenEvLoss = 0;
      let chosenGrade: AssistGrade | null = null;

      if (entry.called_kita && kitaCandidate && kitaCandidate.ev_computed) {
        chosenEv = kitaCandidate.expected_score;
        chosenEvLoss = kitaCandidate.ev_loss;
        chosenGrade = kitaCandidate.grade;
      } else if (chosenAnkan && chosenAnkan.ev_computed) {
        chosenEv = chosenAnkan.expected_score;
        chosenEvLoss = chosenAnkan.ev_loss;
        chosenGrade = chosenAnkan.grade;
      } else if (chosenCandidate && chosenCandidate.cand.ev_computed) {
        if (chosenCandidate.riichiDecision?.is_tenpai) {
          chosenEv = entry.declared_riichi
            ? chosenCandidate.riichiDecision.riichi_ev
            : chosenCandidate.riichiDecision.dama_ev;
        } else {
          chosenEv = chosenCandidate.effectiveEv;
        }
        chosenEvLoss = Math.max(0, bestEv - chosenEv);
        chosenGrade = gradeFromEvRatio(chosenEv, bestEv);
      } else if (
        chosenCandidate &&
        bestCandidate?.cand.ev_computed &&
        chosenCandidate.cand.shanten > bestCandidate.cand.shanten
      ) {
        chosenEv = 0;
        chosenEvLoss = bestEv;
        chosenGrade = 'blunder';
      }

      const bestIsAnkan = Boolean(bestAnkan);
      const bestTileResolved: Tile | null = bestIsKita
        ? { kind: TILE_NORTH, is_red: false }
        : bestIsAnkan && bestAnkan
          ? bestAnkan.tile
          : (bestCandidate?.cand.discard ?? null);
      const bestActionResolved: TurnActionKind = bestIsKita
        ? 'kita'
        : bestIsAnkan
          ? 'ankan'
          : (bestCandidate?.recommendedAction ?? 'discard');

      const tileMatchesBest = bestIsKita
        ? Boolean(entry.called_kita)
        : bestIsAnkan
          ? Boolean(
              entry.called_ankan && bestAnkan && entry.chosen_discard.kind === bestAnkan.tile.kind,
            )
          : Boolean(
              !entry.called_ankan &&
              !entry.called_kita &&
              bestCandidate &&
              entry.chosen_discard.kind === bestCandidate.cand.discard.kind &&
              entry.chosen_discard.is_red === bestCandidate.cand.discard.is_red,
            );
      const stanceMatchesBest = bestIsKita
        ? chosenAction === 'kita' || chosenEvLoss < 1
        : bestIsAnkan
          ? chosenAction === 'ankan' || chosenEvLoss < 1
          : !bestCandidate ||
            bestCandidate.recommendedAction === 'discard' ||
            chosenAction === bestCandidate.recommendedAction ||
            chosenEvLoss < 1;
      const chosenIsOptimal =
        (tileMatchesBest && stanceMatchesBest) || (chosenEv !== null && chosenEvLoss < 1);

      return {
        analysis: res,
        canRiichi,
        candidates,
        kitaCandidate,
        ankanCandidates,
        bestEv,
        bestIsKita,
        bestAnkan,
        bestCandidate,
        bestTile: bestTileResolved,
        bestAction: bestActionResolved,
        chosenCandidate,
        chosenAction,
        chosenEv,
        chosenEvLoss,
        chosenGrade,
        chosenIsOptimal,
      };
    },
    [doraTile, engine, reviewEvModel, reviewRules, settings],
  );

  const reviewExplainContextKey = useMemo(() => {
    if (!currentTurn) return '';
    return [
      'review',
      localRecord.id ?? localRecord.timestamp_ms,
      turnIdx,
      reviewEvModel,
      settings.deepTegawari ? '1' : '0',
      settings.maxCacheStates,
      reviewRules.sanma ? '3p' : '4p',
      reviewRules.round_wind,
      reviewRules.seat_wind,
      settings.furitenAware ? settings.furitenK : '0',
      settings.realisticRon ? '1' : '0',
      settings.realisticFuriten ? '1' : '0',
      settings.realisticCutoff ? '1' : '0',
      settings.realisticWaitWeights ? '1' : '0',
      settings.realisticSeatAdjustments ? '1' : '0',
      settings.realisticKRiichi,
      settings.realisticKDama,
      settings.realisticIppatsuKeep,
    ].join(':');
  }, [
    currentTurn,
    localRecord.id,
    localRecord.timestamp_ms,
    reviewEvModel,
    reviewRules,
    settings,
    turnIdx,
  ]);

  const explainReviewTurnYaku = useCallback(
    async (
      action: ExplainActionKind,
      tile: Tile,
      forceDama: boolean | null = null,
      pureDama = false,
    ): Promise<DiscardYakuBreakdown> => {
      if (!currentTurn) {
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
      const hand14 = [...currentTurn.hand13, currentTurn.drawn];
      const turnDoraTiles =
        currentTurn.dora_indicators_before && currentTurn.dora_indicators_before.length > 0
          ? currentTurn.dora_indicators_before
          : [doraTile];
      const turnAnkans = currentTurn.ankans_before ?? [];
      const turnAnkanKinds = turnAnkans.map((q) => q[0].kind);
      const turnAnkanAka = ankanAkadoraMask(turnAnkans);
      const turnKitaCount = reviewRules.sanma ? (currentTurn.kita_count_before ?? 0) : 0;
      const turnKitaTiles: Tile[] = Array.from({ length: turnKitaCount }, () => ({
        kind: TILE_NORTH,
        is_red: false,
      }));
      const { vis, visAka } = buildVisibleStats(
        turnDoraTiles,
        currentTurn.discards_before,
        turnKitaTiles,
        turnAnkans.flat(),
      );
      const evOptions = buildEvOptions(
        { ...settings, evModel: reviewEvModel },
        MAX_REVIEW_EV_SHANTEN,
      );
      return engine.explainDiscardYaku({
        hand14,
        action,
        tile,
        dora_indicators: turnDoraTiles.map((d) => d.kind),
        visible_outside: vis,
        visible_akadora: visAka,
        discarded_kinds: currentTurn.discards_before.map((d) => d.tile.kind),
        turn: currentTurn.turn,
        kita_dora: turnKitaCount,
        ankans: turnAnkanKinds,
        ankan_akadora: turnAnkanAka,
        force_dama: forceDama,
        pure_dama: pureDama,
        rules: reviewRules,
        options: evOptions,
      });
    },
    [currentTurn, doraTile, engine, reviewEvModel, reviewRules, settings],
  );

  // Auto-compute full EV + Riichi vs. Dama breakdown for the currently viewed turn
  useEffect(() => {
    if (!currentTurn || currentTurn.was_riichi_locked) return;
    if (analyzingAll || analysisCache[turnIdx]) return;

    let active = true;
    setAnalyzingTurn(true);
    void computeTurnAnalysis(currentTurn)
      .then((enriched) => {
        if (!active) return;
        setAnalysisCache((prev) => ({ ...prev, [turnIdx]: enriched }));

        const hasRiichiComparison = enriched.candidates.some((c) => c.riichiDecision !== null);
        const hasBestEv = Boolean(
          enriched.bestIsKita ||
          enriched.bestAnkan?.ev_computed ||
          enriched.bestCandidate?.cand.ev_computed,
        );
        const needsBackfill =
          !currentTurn.ev_computed ||
          (hasRiichiComparison && currentTurn.best_action === undefined) ||
          (enriched.bestIsKita && currentTurn.best_action !== 'kita');

        // Backfill summary in localRecord only when using the hand's original EV engine
        if (
          reviewEvModel === originalEvModel &&
          !settingsChangedInReview &&
          needsBackfill &&
          enriched.chosenGrade !== null &&
          hasBestEv
        ) {
          const nextTurns = turns.map((tr, idx) =>
            idx === turnIdx
              ? {
                  ...tr,
                  ev_computed: true,
                  chosen_ev: enriched.chosenEv,
                  best_ev: enriched.bestEv,
                  best_discard: enriched.bestTile,
                  best_action: enriched.bestAction,
                  ev_loss: enriched.chosenEvLoss,
                  grade: enriched.chosenGrade,
                }
              : tr,
          );
          const totalEvLoss = nextTurns.reduce(
            (acc, tr) => acc + (tr.was_riichi_locked ? 0 : tr.ev_loss),
            0,
          );
          const updated: HandRecord = {
            ...localRecord,
            turn_log: nextTurns,
            total_ev_loss: totalEvLoss,
          };
          setLocalRecord(updated);
          void updateHandRecord(updated).then(() => onRecordUpdated(updated));
        }
      })
      .catch((err) => {
        if (!isAnalysisCancelledError(err)) throw err;
      })
      .finally(() => {
        if (active) setAnalyzingTurn(false);
      });

    return () => {
      active = false;
      engine.cancelAnalysis();
    };
  }, [
    analysisCache,
    analyzingAll,
    computeTurnAnalysis,
    currentTurn,
    engine,
    localRecord,
    onRecordUpdated,
    originalEvModel,
    reviewEvModel,
    settingsChangedInReview,
    turnIdx,
    turns,
  ]);

  const pendingTurnIndices = useMemo(
    () =>
      turns
        .map((tr, idx) => ({ tr, idx }))
        .filter(({ tr, idx }) => {
          if (!isTurnAnalyzable(tr)) return false;
          if (analysisCache[idx]) return false;
          return settingsChangedInReview || !tr.ev_computed;
        }),
    [analysisCache, settingsChangedInReview, turns],
  );

  const handleAnalyzeAllTurns = async () => {
    const pending = pendingTurnIndices;
    if (pending.length === 0) {
      onNotify('All analyzable turns (≤3-shanten) are already analyzed!');
      return;
    }
    cancelAllRef.current = false;
    setAnalyzingAll(true);
    setAnalyzeProgress({ done: 0, total: pending.length });

    let nextTurns = [...turns];
    const newCacheEntries: Record<number, EnrichedTurnAnalysis> = {};

    try {
      for (let i = 0; i < pending.length; i++) {
        if (cancelAllRef.current) break;
        const { tr: entry, idx } = pending[i];
        const enriched = await computeTurnAnalysis(entry);
        newCacheEntries[idx] = enriched;

        const hasBestEv = Boolean(
          enriched.bestIsKita ||
          enriched.bestAnkan?.ev_computed ||
          enriched.bestCandidate?.cand.ev_computed,
        );
        if (enriched.chosenGrade !== null && hasBestEv) {
          nextTurns = nextTurns.map((tItem, tIdx) =>
            tIdx === idx
              ? {
                  ...tItem,
                  ev_computed: true,
                  chosen_ev: enriched.chosenEv,
                  best_ev: enriched.bestEv,
                  best_discard: enriched.bestTile,
                  best_action: enriched.bestAction,
                  ev_loss: enriched.chosenEvLoss,
                  grade: enriched.chosenGrade,
                }
              : tItem,
          );
        }
        setAnalyzeProgress({ done: i + 1, total: pending.length });
      }

      setAnalysisCache((prev) => ({ ...prev, ...newCacheEntries }));
      if (!cancelAllRef.current && reviewEvModel === originalEvModel) {
        setSettingsChangedInReview(false);
      }
      if (reviewEvModel === originalEvModel) {
        const totalEvLoss = nextTurns.reduce(
          (acc, tr) => acc + (tr.was_riichi_locked ? 0 : tr.ev_loss),
          0,
        );
        const updated: HandRecord = {
          ...localRecord,
          turn_log: nextTurns,
          total_ev_loss: totalEvLoss,
        };
        setLocalRecord(updated);
        await updateHandRecord(updated);
        onRecordUpdated(updated);
      }
      onNotify('Finished analyzing all turns!');
    } catch (err) {
      if (!isAnalysisCancelledError(err)) throw err;
    } finally {
      setAnalyzingAll(false);
      setAnalyzeProgress(null);
    }
  };

  useEffect(() => {
    return () => {
      cancelAllRef.current = true;
      engine.cancelAnalysis();
    };
  }, [engine]);

  const mistakeIndices = useMemo(
    () => turns.map((tr, idx) => (isMistakeTurn(tr) ? idx : -1)).filter((idx) => idx >= 0),
    [turns],
  );

  const jumpPrevMistake = useCallback(() => {
    const prev = [...mistakeIndices].reverse().find((i) => i < turnIdx);
    if (prev !== undefined) setTurnIdx(prev);
  }, [mistakeIndices, turnIdx]);

  const jumpNextMistake = useCallback(() => {
    const next = mistakeIndices.find((i) => i > turnIdx);
    if (next !== undefined) setTurnIdx(next);
  }, [mistakeIndices, turnIdx]);

  // Keyboard navigation inside Review View
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setTurnIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setTurnIdx((i) => Math.min(turns.length, i + 1));
      } else if (e.key === '[') {
        e.preventDefault();
        jumpPrevMistake();
      } else if (e.key === ']') {
        e.preventDefault();
        jumpNextMistake();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [jumpNextMistake, jumpPrevMistake, onBack, turns.length]);

  const currentEnriched = currentTurn ? analysisCache[turnIdx] : undefined;
  const currentAnalysis = currentEnriched?.analysis;
  const bestEnriched = currentEnriched?.bestCandidate ?? null;
  const chosenEnriched = currentEnriched?.chosenCandidate ?? null;

  const canRiichiCurrentTurn = currentTurn
    ? currentEnriched
      ? currentEnriched.canRiichi
      : !currentTurn.was_riichi_locked && currentTurn.turn < reviewRules.max_turns
    : false;

  const bestTile: Tile | null =
    currentEnriched?.bestTile ?? bestEnriched?.cand.discard ?? currentTurn?.best_discard ?? null;
  const bestAction: TurnActionKind =
    currentEnriched?.bestAction ??
    bestEnriched?.recommendedAction ??
    currentTurn?.best_action ??
    'discard';
  const yourAction: TurnActionKind = currentTurn
    ? currentEnriched
      ? currentEnriched.chosenAction
      : currentTurn.called_kita
        ? 'kita'
        : currentTurn.called_ankan
          ? 'ankan'
          : currentTurn.declared_riichi
            ? 'riichi'
            : canRiichiCurrentTurn && currentTurn.shanten_after === 0
              ? 'dama'
              : 'discard'
    : 'discard';

  const tileMatchesBest = Boolean(
    currentTurn &&
    bestTile &&
    currentTurn.chosen_discard.kind === bestTile.kind &&
    currentTurn.chosen_discard.is_red === bestTile.is_red,
  );
  const displayEvLoss = currentEnriched
    ? currentEnriched.chosenEvLoss
    : (currentTurn?.ev_loss ?? 0);
  const displayGrade = currentEnriched ? currentEnriched.chosenGrade : (currentTurn?.grade ?? null);
  const displayHasEv = Boolean(
    currentEnriched
      ? currentEnriched.chosenGrade !== null
      : currentTurn?.ev_computed && currentTurn.grade,
  );
  const chosenIsOptimal = currentEnriched
    ? currentEnriched.chosenIsOptimal
    : Boolean(
        tileMatchesBest &&
        (bestAction === 'discard' || yourAction === bestAction || displayEvLoss < 1),
      );
  const stanceMismatchOnBestTile =
    tileMatchesBest && bestAction !== 'discard' && yourAction !== bestAction && !chosenIsOptimal;

  const isTurnDoubleRiichi = (tr: TurnLogEntry | null | undefined): boolean =>
    Boolean(
      tr &&
      reviewRules.double_riichi &&
      tr.turn === 1 &&
      (tr.kita_count_before ?? 0) === 0 &&
      (tr.ankans_before?.length ?? 0) === 0,
    );
  const currentTurnDoubleRiichi = isTurnDoubleRiichi(currentTurn);
  const riichiLabel = currentTurnDoubleRiichi
    ? t('mahjong:ev_double_riichi_badge')
    : t('mahjong:ev_riichi_badge');
  const handDeclaredDoubleRiichi = turns.some((tr) => tr.declared_riichi && isTurnDoubleRiichi(tr));

  // Primary Riichi vs. Dama comparison target for the current turn (prefer optimal tenpai tile, else chosen tenpai tile)
  const primaryRiichiComp = bestEnriched?.riichiDecision
    ? bestEnriched
    : chosenEnriched?.riichiDecision
      ? chosenEnriched
      : null;
  const secondaryChosenRiichiComp =
    chosenEnriched?.riichiDecision &&
    primaryRiichiComp &&
    (chosenEnriched.cand.discard.kind !== primaryRiichiComp.cand.discard.kind ||
      chosenEnriched.cand.discard.is_red !== primaryRiichiComp.cand.discard.is_red)
      ? chosenEnriched
      : null;

  const totalEvLoss = turns.reduce((acc, tr) => acc + (tr.was_riichi_locked ? 0 : tr.ev_loss), 0);
  const analyzedTurnsCount = turns.filter((tr) => !tr.was_riichi_locked && tr.ev_computed).length;
  const analyzableTurnsCount = turns.filter(isTurnAnalyzable).length;

  const hand14 = useMemo(
    () => (currentTurn ? [...currentTurn.hand13, currentTurn.drawn] : []),
    [currentTurn],
  );
  const reviewRemainingByKind = useMemo(() => {
    if (!currentTurn || hand14.length === 0) return undefined;
    const turnDoraTiles =
      currentTurn.dora_indicators_before && currentTurn.dora_indicators_before.length > 0
        ? currentTurn.dora_indicators_before
        : [doraTile];
    const turnKitaTiles: Tile[] = Array.from(
      { length: reviewRules.sanma ? (currentTurn.kita_count_before ?? 0) : 0 },
      () => ({ kind: TILE_NORTH, is_red: false }),
    );
    const { vis } = buildVisibleStats(
      turnDoraTiles,
      currentTurn.discards_before,
      turnKitaTiles,
      (currentTurn.ankans_before ?? []).flat(),
    );
    return computeRemainingCounts(hand14, vis);
  }, [currentTurn, doraTile, hand14, reviewRules.sanma]);

  const finalOutcome = useMemo(() => {
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    let standing: Tile[] = [];
    let discards: DiscardEntry[] = [];
    let ankans: Tile[][] = [];
    let doraIndicators: Tile[] = [];
    let uradoraIndicators: Tile[] = [];
    let winTile: Tile | null = null;
    const kitaCount = reviewRules.sanma ? (localRecord.kita_count ?? 0) : 0;

    if (localRecord.final_hand13) {
      standing = sortTiles(localRecord.final_hand13);
      discards = localRecord.final_discards ?? [];
      ankans = localRecord.final_ankans ?? [];
      doraIndicators =
        localRecord.final_dora_indicators && localRecord.final_dora_indicators.length > 0
          ? localRecord.final_dora_indicators
          : [doraTile];
      uradoraIndicators =
        localRecord.final_uradora_indicators && localRecord.final_uradora_indicators.length > 0
          ? localRecord.final_uradora_indicators
          : uradoraTile
            ? [uradoraTile]
            : [];
      winTile = localRecord.won
        ? (localRecord.winning_tile_obj ??
          (localRecord.winning_tile !== null
            ? { kind: localRecord.winning_tile, is_red: false }
            : null))
        : null;
    } else if (lastTurn) {
      const prevAll = [...lastTurn.hand13, lastTurn.drawn];
      ankans = [...(lastTurn.ankans_before ?? [])];
      if (lastTurn.called_kita) {
        let removed = false;
        standing = sortTiles(
          prevAll.filter((t) => {
            if (!removed && t.kind === TILE_NORTH) {
              removed = true;
              return false;
            }
            return true;
          }),
        );
        discards = [...lastTurn.discards_before];
      } else if (lastTurn.called_ankan) {
        const k = lastTurn.chosen_discard.kind;
        const matching = prevAll.filter((t) => t.kind === k);
        const hasRed = matching.some((t) => t.is_red);
        standing = sortTiles(prevAll.filter((t) => t.kind !== k));
        ankans.push(buildAnkanQuad({ kind: k, is_red: hasRed }));
        discards = [...lastTurn.discards_before];
      } else {
        let removed = false;
        standing = sortTiles(
          prevAll.filter((t) => {
            if (
              !removed &&
              t.kind === lastTurn.chosen_discard.kind &&
              t.is_red === lastTurn.chosen_discard.is_red
            ) {
              removed = true;
              return false;
            }
            return true;
          }),
        );
        discards = [
          ...lastTurn.discards_before,
          {
            tile: lastTurn.chosen_discard,
            isRiichi: lastTurn.declared_riichi,
            turn: lastTurn.turn,
          },
        ];
      }
      doraIndicators =
        lastTurn.dora_indicators_before && lastTurn.dora_indicators_before.length > 0
          ? lastTurn.dora_indicators_before
          : [doraTile];
      uradoraIndicators = uradoraTile ? [uradoraTile] : [];
      winTile =
        localRecord.won && localRecord.winning_tile !== null
          ? { kind: localRecord.winning_tile, is_red: false }
          : null;
    } else {
      const expanded: Tile[] = [];
      for (let k = 0; k < localRecord.final_hand_counts.length; k++) {
        const cnt = localRecord.final_hand_counts[k] ?? 0;
        for (let i = 0; i < cnt; i++) {
          expanded.push({ kind: k, is_red: false });
        }
      }
      if (localRecord.won && localRecord.winning_tile !== null) {
        let pulled = false;
        standing = expanded.filter((t) => {
          if (!pulled && t.kind === localRecord.winning_tile) {
            pulled = true;
            return false;
          }
          return true;
        });
        winTile = { kind: localRecord.winning_tile, is_red: false };
      } else {
        standing = expanded;
      }
      doraIndicators = [doraTile];
      uradoraIndicators = uradoraTile ? [uradoraTile] : [];
    }

    return {
      standing,
      winTile,
      discards,
      ankans,
      kitaCount,
      doraIndicators,
      uradoraIndicators,
      finalTurn: localRecord.win_turn ?? (lastTurn ? lastTurn.turn : 1),
    };
  }, [doraTile, localRecord, reviewRules.sanma, turns, uradoraTile]);

  if (turns.length === 0 && !localRecord.won) {
    return (
      <div className="futari-panel mx-auto max-w-3xl p-6 text-center space-y-4">
        <p className="text-sm opacity-80">{t('mahjong:review_legacy_no_log')}</p>
        <div className="flex justify-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="futari-btn-secondary px-4 py-1.5 text-xs"
          >
            {t('common:btn_back')}
          </button>
        </div>
      </div>
    );
  }

  const unanalyzedCount = pendingTurnIndices.length;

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

  const handleShareTurnUrl = async (quiz: boolean) => {
    if (!currentTurn || hand14.length === 0) return;
    const handMpsz = `${await engine.formatMpsz(currentTurn.hand13)}${kindToMpsz(currentTurn.drawn.kind, currentTurn.drawn.is_red)}`;
    const turnDoraTiles =
      currentTurn.dora_indicators_before && currentTurn.dora_indicators_before.length > 0
        ? currentTurn.dora_indicators_before
        : [doraTile];
    const doraMpsz = turnDoraTiles.map((d) => kindToMpsz(d.kind, d.is_red)).join('');
    const discardsMpsz = currentTurn.discards_before
      .map((d) => kindToMpsz(d.tile.kind, d.tile.is_red))
      .join('');
    const ankansMpsz = encodeAnkansMpsz(currentTurn.ankans_before ?? []);
    const url = encodeQuizUrl({
      handMpsz,
      doraMpsz,
      turn: currentTurn.turn,
      preset: reviewRules.preset,
      quiz,
      discardsMpsz: discardsMpsz || undefined,
      mode: reviewRules.mode,
      evModel: reviewEvModel,
      roundWind: reviewRules.round_wind,
      seatWind: reviewRules.seat_wind,
      sanma: Boolean(reviewRules.sanma) || undefined,
      kitaCount:
        reviewRules.sanma && (currentTurn.kita_count_before ?? 0) > 0
          ? currentTurn.kita_count_before
          : undefined,
      ankansMpsz: ankansMpsz || undefined,
    });
    try {
      await navigator.clipboard.writeText(url);
      onNotify(
        quiz
          ? `Copied spoiler-free Turn ${currentTurn.turn} Quiz link!`
          : `Copied Turn ${currentTurn.turn} position link!`,
      );
    } catch {
      onNotify('Clipboard unavailable on this origin.');
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Review Header */}
      <div className="futari-panel flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('common:btn_back')}
          </button>

          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold">{t('mahjong:review_title')}</h2>
              <span className="rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-[10px] font-bold">
                {reviewRules.sanma ? '3P' : '4P'} ·{' '}
                {originalEvModel === 'solo'
                  ? t('mahjong:review_engine_classic')
                  : reviewRules.sanma
                    ? t('mahjong:review_engine_realistic_3p')
                    : t('mahjong:review_engine_realistic_4p')}
              </span>
              {localRecord.won ? (
                <button
                  type="button"
                  onClick={() => setTurnIdx(turns.length)}
                  title={t('mahjong:review_result_jump_hint')}
                  className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[11px] font-bold text-emerald-300 tabular-nums transition hover:bg-emerald-500/30 cursor-pointer"
                >
                  <Trophy className="h-3 w-3" />
                  {localRecord.score.toLocaleString()} pts ({localRecord.han}h {localRecord.fu}f)
                  {finalOutcome.winTile && (
                    <span className="ms-0.5 font-mono text-[10px] opacity-90">
                      · {kindToMpsz(finalOutcome.winTile.kind, finalOutcome.winTile.is_red)}
                    </span>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setTurnIdx(turns.length)}
                  title={t('mahjong:review_result_jump_hint')}
                  className="rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-semibold transition hover:bg-white/20 cursor-pointer"
                >
                  {localRecord.tenpai
                    ? t('mahjong:review_draw_tenpai')
                    : t('mahjong:review_draw_shanten', { shanten: localRecord.ending_shanten })}
                </button>
              )}
              {analyzedTurnsCount === 0 ? (
                <span className="rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 text-[11px] font-semibold text-slate-300">
                  {analyzableTurnsCount === 0
                    ? t('mahjong:review_no_3sh_turns')
                    : t('mahjong:review_not_analyzed')}
                </span>
              ) : (
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold tabular-nums ${
                    mistakeIndices.length > 0
                      ? 'bg-rose-500/20 text-rose-200 border border-rose-400/30'
                      : 'bg-emerald-500/15 text-emerald-200 border border-emerald-400/30'
                  }`}
                >
                  {t('mahjong:review_mistakes_summary', {
                    count: mistakeIndices.length,
                    loss: Math.round(totalEvLoss),
                  })}
                  {analyzedTurnsCount < analyzableTurnsCount && (
                    <span className="ms-1 opacity-75">
                      ({analyzedTurnsCount}/{analyzableTurnsCount})
                    </span>
                  )}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] opacity-65">
              {new Date(localRecord.timestamp_ms).toLocaleString()} ·{' '}
              {t('mahjong:review_meta_summary', { shanten: localRecord.starting_shanten })}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={analyzingAll || unanalyzedCount === 0}
            onClick={() => void handleAnalyzeAllTurns()}
            className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-45"
          >
            <Sparkles className="h-3.5 w-3.5 text-amber-300" />
            {analyzingAll && analyzeProgress
              ? `${t('mahjong:review_analyzing_all')} (${analyzeProgress.done}/${analyzeProgress.total})`
              : unanalyzedCount === 0
                ? t('mahjong:review_all_analyzed')
                : settingsChangedInReview
                  ? t('mahjong:review_reanalyze_all', { count: unanalyzedCount })
                  : `${t('mahjong:review_analyze_all')} (${unanalyzedCount})`}
          </button>

          {currentTurn && (
            <>
              <button
                type="button"
                onClick={() => void handleCopyMpsz()}
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs"
              >
                <Copy className="h-3.5 w-3.5" />
                {t('common:btn_copy_mpsz')}
              </button>
              <button
                type="button"
                onClick={() => void handleShareTurnUrl(true)}
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs"
              >
                <Share2 className="h-3.5 w-3.5" />
                {t('common:btn_share_quiz')}
              </button>
              <button
                type="button"
                onClick={() => void handleShareTurnUrl(false)}
                title={t('mahjong:review_share_turn_tooltip')}
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs"
              >
                <Link2 className="h-3.5 w-3.5" />
                {t('common:btn_share_position')}
              </button>
              <button
                type="button"
                onClick={() =>
                  onPlayFromTurn({
                    hand: hand14,
                    dora_indicators:
                      currentTurn.dora_indicators_before &&
                      currentTurn.dora_indicators_before.length > 0
                        ? currentTurn.dora_indicators_before
                        : [doraTile],
                    discards: currentTurn.discards_before.map((d) => d.tile),
                    turn: currentTurn.turn,
                    kita_count:
                      reviewRules.sanma && (currentTurn.kita_count_before ?? 0) > 0
                        ? currentTurn.kita_count_before
                        : undefined,
                    ankans: currentTurn.ankans_before,
                    mode: localRecord.mode,
                    sanma: Boolean(localRecord.sanma),
                    round_wind: localRecord.round_wind,
                    seat_wind: localRecord.seat_wind,
                  })
                }
                className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
              >
                <Play className="h-3.5 w-3.5" />
                {t('mahjong:review_play_from_here')}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Turn-by-Turn Mistake Timeline Strip */}
      <div className="futari-panel p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={turnIdx <= 0}
              onClick={() => setTurnIdx((i) => Math.max(0, i - 1))}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-35"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t('mahjong:review_prev_turn')}
            </button>
            <button
              type="button"
              disabled={turnIdx >= turns.length}
              onClick={() => setTurnIdx((i) => Math.min(turns.length, i + 1))}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-35"
            >
              {t('mahjong:review_next_turn')}
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!mistakeIndices.some((i) => i < turnIdx)}
              onClick={jumpPrevMistake}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs text-amber-200 disabled:opacity-35"
            >
              <SkipBack className="h-3.5 w-3.5" />
              {t('mahjong:review_prev_mistake')} ([)
            </button>
            <button
              type="button"
              disabled={!mistakeIndices.some((i) => i > turnIdx)}
              onClick={jumpNextMistake}
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs text-amber-200 disabled:opacity-35"
            >
              {t('mahjong:review_next_mistake')} (])
              <SkipForward className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 tabular-nums">
          {turns.map((tr, idx) => {
            const active = idx === turnIdx;
            const cached = analysisCache[idx];
            const pillGrade = cached?.chosenGrade ?? (tr.ev_computed ? tr.grade : null);
            const badgeStyle = tr.was_riichi_locked
              ? 'border-white/10 bg-white/5 opacity-60'
              : pillGrade
                ? GRADE_PILL_STYLE[pillGrade]
                : 'border-white/15 bg-white/5 opacity-80';

            return (
              <button
                key={`${tr.turn}-${idx}`}
                type="button"
                onClick={() => setTurnIdx(idx)}
                className={`flex flex-col items-center rounded-lg border px-2 py-1 text-[11px] font-bold transition ${badgeStyle} ${
                  active ? 'ring-2 ring-white scale-105 shadow-lg' : 'hover:brightness-125'
                }`}
              >
                <span className="inline-flex items-center gap-0.5">
                  T{tr.turn}
                  {tr.called_kita && (
                    <span
                      className="rounded bg-amber-400/40 px-0.5 text-[8px] font-black text-amber-100"
                      title="Extracted Kita (北)"
                    >
                      北
                    </span>
                  )}
                  {tr.called_ankan && (
                    <span
                      className="rounded bg-violet-500/40 px-0.5 text-[8px] font-black text-violet-100"
                      title="Declared Closed Kan (Ankan)"
                    >
                      槓
                    </span>
                  )}
                  {tr.declared_riichi && (
                    <span
                      className={`rounded px-0.5 text-[8px] font-black ${
                        isTurnDoubleRiichi(tr)
                          ? 'bg-amber-400/45 text-amber-100'
                          : 'bg-rose-500/40 text-rose-100'
                      }`}
                      title={
                        isTurnDoubleRiichi(tr)
                          ? 'Declared Double Riichi on this turn'
                          : 'Declared Riichi on this turn'
                      }
                    >
                      {isTurnDoubleRiichi(tr) ? 'DR' : 'R'}
                    </span>
                  )}
                </span>
                <span className="text-[10px] leading-tight">
                  {tr.was_riichi_locked ? (
                    <Lock className="inline h-2.5 w-2.5" />
                  ) : pillGrade ? (
                    GRADE_SYMBOLS[pillGrade]
                  ) : (
                    '·'
                  )}
                </span>
              </button>
            );
          })}
          {/* Final Outcome Pill (Tsumo Win or Exhaustive Draw) */}
          <button
            type="button"
            onClick={() => setTurnIdx(turns.length)}
            className={`flex flex-col items-center rounded-lg border px-2.5 py-1 text-[11px] font-bold transition cursor-pointer ${
              localRecord.won
                ? 'border-emerald-400/60 bg-emerald-500/25 text-emerald-100'
                : 'border-white/20 bg-white/10 text-slate-200'
            } ${isResultStep ? 'ring-2 ring-white scale-105 shadow-lg' : 'hover:brightness-125'}`}
          >
            <span className="inline-flex items-center gap-0.5">
              {localRecord.won ? (
                <>
                  <Trophy className="h-2.5 w-2.5 text-emerald-300" />T{finalOutcome.finalTurn}
                </>
              ) : (
                t('mahjong:review_result_draw_pill')
              )}
            </span>
            <span className="text-[10px] leading-tight">
              {localRecord.won
                ? t('mahjong:review_result_win_pill')
                : localRecord.tenpai
                  ? t('mahjong:review_tenpai_short')
                  : `S${localRecord.ending_shanten}`}
            </span>
          </button>
        </div>
      </div>

      {/* Main Split: Board State + EV Comparison */}
      {currentTurn && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Left: Exact Board Snapshot for Selected Turn */}
          <div className="futari-table rounded-2xl border border-white/15 p-3 sm:p-5 shadow-2xl xl:col-span-7 space-y-4">
            {/* Turn & Decision Verdict Banner */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-black/40 px-3 py-1 text-xs font-bold tabular-nums">
                  {t('mahjong:review_turn_of_total', {
                    turn: currentTurn.turn,
                    total: turns.length,
                  })}
                </span>
                <span className="rounded-full bg-emerald-500/20 border border-emerald-400/30 px-2.5 py-0.5 text-xs font-semibold text-emerald-200">
                  {currentTurn.shanten_before === 0
                    ? t('mahjong:review_tenpai_short')
                    : t('mahjong:status_shanten', { count: currentTurn.shanten_before })}
                </span>
                {currentTurn.declared_riichi && (
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                      currentTurnDoubleRiichi
                        ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                        : 'bg-rose-500/30 border-rose-400/40 text-rose-200'
                    }`}
                  >
                    {t('mahjong:review_declared_riichi', { riichi: riichiLabel })}
                  </span>
                )}
                <TableWindBadge
                  roundWind={reviewRules.round_wind}
                  seatWind={reviewRules.seat_wind}
                />
              </div>

              <div
                className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-xl bg-black/30 px-3 py-1.5"
                dir="ltr"
              >
                <span className="text-[11px] opacity-75">
                  <Term
                    id="dora"
                    label={t('mahjong:dora_indicator')}
                    showTooltip={settings.glossaryTooltips}
                  />
                  :
                </span>
                {(currentTurn.dora_indicators_before &&
                currentTurn.dora_indicators_before.length > 0
                  ? currentTurn.dora_indicators_before
                  : [doraTile]
                ).map((dInd, dIdx) => (
                  <TileView
                    key={`rev-dora-${dIdx}-${dInd.kind}-${dInd.is_red}`}
                    tile={dInd}
                    size="xs"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                ))}
                {uradoraTile && (
                  <>
                    <span className="text-[11px] opacity-75">
                      <Term
                        id="uradora"
                        label={t('mahjong:uradora_indicator')}
                        showTooltip={settings.glossaryTooltips}
                      />
                      :
                    </span>
                    <TileView
                      tile={uradoraTile}
                      size="xs"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  </>
                )}
              </div>
            </div>

            {/* Side-by-Side Decision Comparison Card */}
            {currentTurn.was_riichi_locked ? (
              <div className="rounded-xl border border-white/15 bg-black/30 px-4 py-3 text-xs font-medium opacity-85">
                {t('mahjong:review_riichi_auto')} — {t('mahjong:review_discarded_tile')}{' '}
                <strong className="font-mono">
                  {kindToMpsz(currentTurn.chosen_discard.kind, currentTurn.chosen_discard.is_red)}
                </strong>
              </div>
            ) : (
              <div
                className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
                  chosenIsOptimal
                    ? 'border-emerald-400/40 bg-emerald-500/15'
                    : displayHasEv && displayEvLoss >= 15
                      ? 'border-rose-400/50 bg-rose-500/15'
                      : 'border-white/15 bg-black/30'
                }`}
              >
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <span className="font-bold opacity-80">
                      {currentTurn.called_kita
                        ? t('mahjong:review_your_kita')
                        : currentTurn.called_ankan
                          ? t('mahjong:review_your_ankan')
                          : currentTurn.declared_riichi
                            ? currentTurnDoubleRiichi
                              ? t('mahjong:review_your_double_riichi')
                              : t('mahjong:review_your_riichi')
                            : t('mahjong:review_your_pick')}
                      :
                    </span>
                    <TileView
                      tile={currentTurn.chosen_discard}
                      size="xs"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                      rotated={currentTurn.declared_riichi}
                    />
                    <span className="font-mono font-bold">
                      {kindToMpsz(
                        currentTurn.chosen_discard.kind,
                        currentTurn.chosen_discard.is_red,
                      )}
                    </span>
                    {yourAction === 'riichi' && (
                      <span
                        className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-extrabold ${
                          currentTurnDoubleRiichi
                            ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                            : 'bg-rose-500/30 border-rose-400/50 text-rose-200'
                        }`}
                      >
                        <Flame className="h-2.5 w-2.5" />
                        {riichiLabel}
                      </span>
                    )}
                    {yourAction === 'dama' && (
                      <span className="rounded bg-sky-500/25 border border-sky-400/45 px-1.5 py-0.5 text-[10px] font-extrabold text-sky-200">
                        {t('mahjong:ev_dama_badge')}
                      </span>
                    )}
                    {yourAction === 'kita' && (
                      <span className="rounded bg-amber-400/25 border border-amber-300/45 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-200">
                        {t('mahjong:kita_short')}
                      </span>
                    )}
                    {yourAction === 'ankan' && (
                      <span className="rounded bg-violet-500/25 border border-violet-400/45 px-1.5 py-0.5 text-[10px] font-extrabold text-violet-200">
                        {t('mahjong:ankan_badge')}
                      </span>
                    )}
                  </div>

                  {bestTile && !chosenIsOptimal && (
                    <div className="flex items-center gap-2 border-s border-white/15 ps-3">
                      <span className="font-bold text-emerald-300">
                        {bestAction === 'kita'
                          ? t('mahjong:review_best_kita')
                          : bestAction === 'ankan'
                            ? t('mahjong:review_best_ankan')
                            : bestAction === 'riichi'
                              ? currentTurnDoubleRiichi
                                ? t('mahjong:review_best_double_riichi')
                                : t('mahjong:review_best_riichi')
                              : bestAction === 'dama'
                                ? t('mahjong:review_best_dama')
                                : t('mahjong:review_best_pick')}
                        :
                      </span>
                      <TileView
                        tile={bestTile}
                        size="xs"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                        rotated={bestAction === 'riichi'}
                      />
                      <span className="font-mono font-bold text-emerald-200">
                        {kindToMpsz(bestTile.kind, bestTile.is_red)}
                      </span>
                      {bestAction === 'kita' && (
                        <span className="rounded bg-amber-400/25 border border-amber-300/45 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-200">
                          {t('mahjong:kita_short')}
                        </span>
                      )}
                      {bestAction === 'ankan' && (
                        <span className="rounded bg-violet-500/25 border border-violet-400/45 px-1.5 py-0.5 text-[10px] font-extrabold text-violet-200">
                          {t('mahjong:ankan_badge')}
                        </span>
                      )}
                      {bestAction === 'riichi' && (
                        <span
                          className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-extrabold ${
                            currentTurnDoubleRiichi
                              ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                              : 'bg-rose-500/30 border-rose-400/50 text-rose-200'
                          }`}
                        >
                          <Flame className="h-2.5 w-2.5" />
                          {riichiLabel}
                        </span>
                      )}
                      {bestAction === 'dama' && (
                        <span className="rounded bg-sky-500/25 border border-sky-400/45 px-1.5 py-0.5 text-[10px] font-extrabold text-sky-200">
                          {t('mahjong:ev_dama_badge')}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 font-bold tabular-nums">
                  {displayHasEv && displayGrade ? (
                    chosenIsOptimal ? (
                      <span className="text-emerald-300">
                        {yourAction === 'kita'
                          ? t('mahjong:review_optimal_action', { action: t('mahjong:kita_short') })
                          : yourAction === 'ankan'
                            ? t('mahjong:review_optimal_action', {
                                action: t('mahjong:ankan_badge'),
                              })
                            : yourAction === 'riichi'
                              ? t('mahjong:review_optimal_action', { action: riichiLabel })
                              : yourAction === 'dama'
                                ? t('mahjong:review_optimal_action', {
                                    action: t('mahjong:ev_dama_badge'),
                                  })
                                : t('mahjong:review_optimal_plain')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-rose-200">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-300" />
                        {stanceMismatchOnBestTile && (
                          <span className="text-amber-200">
                            {t('mahjong:review_action_better', {
                              action:
                                bestAction === 'kita'
                                  ? t('mahjong:kita_short')
                                  : bestAction === 'ankan'
                                    ? t('mahjong:ankan_badge')
                                    : bestAction === 'riichi'
                                      ? riichiLabel
                                      : t('mahjong:ev_dama_badge'),
                            })}{' '}
                            ·
                          </span>
                        )}
                        {t('mahjong:review_grade_loss', {
                          grade: GRADE_SYMBOLS[displayGrade],
                          loss: Math.round(displayEvLoss),
                        })}
                      </span>
                    )
                  ) : (
                    <span className="opacity-65">
                      {analyzingTurn
                        ? t('mahjong:engine_computing')
                        : t('mahjong:review_ukeire_only_4sh')}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Discard River up to this turn */}
            <div className="min-h-[96px] rounded-xl bg-black/20 p-3" dir="ltr">
              <div className="mb-1 text-[11px] opacity-60">
                {t('mahjong:review_discards_before', {
                  turn: currentTurn.turn,
                  count: currentTurn.discards_before.length,
                })}
              </div>
              <div className="flex flex-col gap-1.5">
                {[0, 6, 12].map((start) => {
                  const row = currentTurn.discards_before.slice(start, start + 6);
                  if (row.length === 0 && start > 0) return null;
                  return (
                    <div key={start} className="flex flex-wrap items-center gap-1">
                      {row.map((d, idx) => (
                        <TileView
                          key={`${start}-${idx}-${d.tile.kind}`}
                          tile={d.tile}
                          size="xs"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                          rotated={d.isRiichi}
                        />
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Hand at This Turn with YOU & BEST Callout Pills */}
            <div className="pb-2 pt-5" dir="ltr">
              <div className="mx-auto flex w-full flex-nowrap items-end justify-center gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-6">
                {(() => {
                  let markedYou = false;
                  let markedBest = false;
                  return hand14.map((tile, idx) => {
                    const isYou =
                      !markedYou &&
                      tile.kind === currentTurn.chosen_discard.kind &&
                      tile.is_red === currentTurn.chosen_discard.is_red;
                    if (isYou) markedYou = true;

                    const isBest =
                      !markedBest &&
                      bestTile !== null &&
                      tile.kind === bestTile.kind &&
                      tile.is_red === bestTile.is_red;
                    if (isBest) markedBest = true;

                    return (
                      <div
                        key={`rev-${idx}-${tile.kind}-${tile.is_red}`}
                        className={[
                          'relative inline-flex flex-1 min-w-0 max-w-[3.4rem]',
                          'max-[460px]:flex-none max-[460px]:w-[calc((100%-20px)/7)]',
                          idx === 13 ? 'ms-1.5 sm:ms-3 max-[460px]:ms-0' : '',
                        ].join(' ')}
                      >
                        {(isYou || isBest) && (
                          <span
                            className={`pointer-events-none absolute -top-5 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded px-1 py-0.5 text-[9px] font-black uppercase shadow ${
                              isYou && isBest
                                ? chosenIsOptimal
                                  ? 'bg-emerald-400 text-slate-950'
                                  : 'bg-amber-400 text-slate-950'
                                : isYou
                                  ? 'bg-rose-500 text-white'
                                  : 'bg-emerald-400 text-slate-950'
                            }`}
                          >
                            {isYou && isBest
                              ? chosenIsOptimal
                                ? yourAction === 'kita'
                                  ? '★ KITA'
                                  : yourAction === 'ankan'
                                    ? '★ ANKAN'
                                    : yourAction === 'riichi'
                                      ? currentTurnDoubleRiichi
                                        ? '★ D. RIICHI'
                                        : '★ RIICHI'
                                      : yourAction === 'dama'
                                        ? '★ DAMA'
                                        : '★ YOU'
                                : bestAction === 'kita'
                                  ? 'KITA?'
                                  : bestAction === 'ankan'
                                    ? 'ANKAN?'
                                    : bestAction === 'riichi'
                                      ? currentTurnDoubleRiichi
                                        ? 'D. RIICHI?'
                                        : 'RIICHI?'
                                      : 'DAMA?'
                              : isYou
                                ? yourAction === 'kita'
                                  ? 'KITA'
                                  : yourAction === 'ankan'
                                    ? 'ANKAN'
                                    : yourAction === 'riichi'
                                      ? currentTurnDoubleRiichi
                                        ? 'D. RIICHI'
                                        : 'RIICHI'
                                      : yourAction === 'dama'
                                        ? 'DAMA'
                                        : 'YOU'
                                : bestAction === 'kita'
                                  ? 'BEST·北'
                                  : bestAction === 'ankan'
                                    ? 'BEST·槓'
                                    : bestAction === 'riichi'
                                      ? currentTurnDoubleRiichi
                                        ? 'BEST·DR'
                                        : 'BEST·R'
                                      : bestAction === 'dama'
                                        ? 'BEST·D'
                                        : 'BEST'}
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
                            selected={isYou}
                          />
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
              {((currentTurn.ankans_before && currentTurn.ankans_before.length > 0) ||
                (reviewRules.sanma && (currentTurn.kita_count_before ?? 0) > 0)) && (
                <div className="mt-3 flex flex-wrap items-center justify-center gap-3 border-t border-white/10 pt-2.5">
                  {currentTurn.ankans_before && currentTurn.ankans_before.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                        {t('mahjong:ankan_badge')}:
                      </span>
                      {currentTurn.ankans_before.map((quad, qIdx) => (
                        <div
                          key={`rev-ak-${qIdx}-${quad[0].kind}`}
                          className="inline-flex items-center gap-0.5 rounded-md border border-violet-400/35 bg-black/25 px-1.5 py-0.5"
                        >
                          {quad.map((qt, tIdx) => (
                            <TileView
                              key={`rev-ak-t-${qIdx}-${tIdx}-${qt.is_red}`}
                              tile={qt}
                              faceDown={tIdx === 0 || tIdx === 3}
                              size="xs"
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
                  {reviewRules.sanma && (currentTurn.kita_count_before ?? 0) > 0 && (
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                        {t('mahjong:kita_zone_label')}:
                      </span>
                      {Array.from({ length: currentTurn.kita_count_before ?? 0 }).map((_, kIdx) => (
                        <TileView
                          key={`rev-kita-${kIdx}`}
                          tile={{ kind: TILE_NORTH, is_red: false }}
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
            </div>
          </div>

          {/* Right: Full Exact EV Breakdown Table for This Turn */}
          <div className="futari-panel flex flex-col p-4 xl:col-span-5">
            <div className="mb-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold">
                    {t('mahjong:review_turn_breakdown_prefix', { turn: currentTurn.turn })}{' '}
                    <Term id="ev" showTooltip={settings.glossaryTooltips} />{' '}
                    {t('mahjong:review_turn_breakdown_suffix')}
                  </h3>
                  <p className="text-[11px] opacity-70">
                    {currentTurn.was_riichi_locked
                      ? t('mahjong:review_hand_locked_by', {
                          riichi: handDeclaredDoubleRiichi
                            ? t('mahjong:ev_double_riichi_badge')
                            : t('mahjong:ev_riichi_badge'),
                        })
                      : analyzingTurn
                        ? t('mahjong:engine_computing')
                        : currentEnriched && currentAnalysis
                          ? `${t('mahjong:ev_states_best_summary', {
                              states: currentAnalysis.states_visited.toLocaleString(),
                              ev: Math.round(currentEnriched.bestEv).toLocaleString(),
                            })}${
                              bestAction === 'kita'
                                ? ` (${t('mahjong:kita_short')})`
                                : bestAction === 'ankan' && currentEnriched.bestAnkan
                                  ? ` (${t('mahjong:ankan_badge')} ${kindToMpsz(currentEnriched.bestAnkan.tile.kind, false)})`
                                  : bestAction === 'riichi'
                                    ? ` (${riichiLabel})`
                                    : bestAction === 'dama'
                                      ? ` (${t('mahjong:ev_dama_badge')})`
                                      : ''
                            }`
                          : t('mahjong:review_select_turn_prompt')}
                  </p>
                </div>
                <div className="inline-flex rounded-lg bg-white/5 p-0.5 text-[11px] font-semibold">
                  <button
                    type="button"
                    disabled={reviewRules.mode !== 'normal'}
                    title={
                      reviewRules.mode !== 'normal'
                        ? t('mahjong:analysis_realistic_normal_only')
                        : undefined
                    }
                    onClick={() => setReviewEvModel('realistic_4p')}
                    className={`rounded-md px-2 py-0.5 transition ${
                      reviewEvModel === 'realistic_4p'
                        ? 'bg-sky-400 text-slate-950 shadow cursor-pointer'
                        : reviewRules.mode === 'normal'
                          ? 'opacity-75 hover:opacity-100 cursor-pointer'
                          : 'opacity-35 cursor-not-allowed'
                    }`}
                  >
                    {reviewRules.sanma
                      ? t('mahjong:review_engine_realistic_3p')
                      : t('mahjong:review_engine_realistic_4p')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewEvModel('solo')}
                    className={`rounded-md px-2 py-0.5 transition cursor-pointer ${
                      reviewEvModel === 'solo'
                        ? 'bg-emerald-500 text-slate-950 shadow'
                        : 'opacity-75 hover:opacity-100'
                    }`}
                  >
                    {t('mahjong:review_engine_classic')}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 border-b border-white/10 pb-2 text-[11px]">
                <label className="inline-flex cursor-pointer items-center gap-1">
                  <input
                    type="checkbox"
                    checked={settings.deepTegawari}
                    onChange={(e) => onUpdateSettings({ deepTegawari: e.target.checked })}
                    className="rounded accent-emerald-500"
                  />
                  <span>{t('mahjong:tegawari_toggle')}</span>
                </label>

                {reviewEvModel === 'realistic_4p' ? (
                  <>
                    <label className="inline-flex cursor-pointer items-center gap-1">
                      <input
                        type="checkbox"
                        checked={settings.realisticFuriten}
                        onChange={(e) => onUpdateSettings({ realisticFuriten: e.target.checked })}
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_furiten')}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1">
                      <input
                        type="checkbox"
                        checked={settings.realisticRon}
                        onChange={(e) => onUpdateSettings({ realisticRon: e.target.checked })}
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
                        className="futari-select py-0 text-[11px] tabular-nums"
                        aria-label="Riichi Draw Factor"
                      >
                        <option value={1.8}>k=1.8</option>
                        <option value={2.0}>k=2.0</option>
                        <option value={2.2}>k=2.2</option>
                        <option value={2.5}>k=2.5</option>
                        <option value={3.0}>k=3.0</option>
                        <option value={4.0}>k=4.0</option>
                      </select>
                    )}
                    <label className="inline-flex cursor-pointer items-center gap-1">
                      <input
                        type="checkbox"
                        checked={settings.realisticCutoff}
                        onChange={(e) => onUpdateSettings({ realisticCutoff: e.target.checked })}
                        className="rounded accent-sky-400"
                      />
                      <span>{t('mahjong:realistic_opt_cutoff')}</span>
                    </label>
                  </>
                ) : (
                  <>
                    <label className="inline-flex cursor-pointer items-center gap-1">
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
                        className="futari-select py-0 text-[11px] tabular-nums"
                        aria-label={t('mahjong:furiten_k_label')}
                      >
                        <option value={2.0}>k=2.0</option>
                        <option value={2.5}>k=2.5</option>
                        <option value={3.0}>k=3.0</option>
                        <option value={3.5}>k=3.5</option>
                        <option value={4.0}>k=4.0</option>
                      </select>
                    )}
                  </>
                )}
              </div>
            </div>

            {currentTurn.was_riichi_locked ? (
              <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-white/15 p-8 text-center text-xs opacity-65">
                {t('mahjong:review_riichi_auto')}
              </div>
            ) : (
              <div className="space-y-3">
                {/* Riichi vs. Dama Decision Breakdown Card (shown on Tenpai-eligible turns) */}
                {primaryRiichiComp?.riichiDecision &&
                  (() => {
                    const rd = primaryRiichiComp.riichiDecision;
                    const targetTile = primaryRiichiComp.cand.discard;
                    const isChosenTarget =
                      targetTile.kind === currentTurn.chosen_discard.kind &&
                      targetTile.is_red === currentTurn.chosen_discard.is_red;
                    const diffPts = Math.round(Math.abs(rd.ev_diff));

                    return (
                      <div className="rounded-xl border border-white/15 bg-black/25 p-3 text-xs tabular-nums space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 font-bold">
                            <Flame className="h-3.5 w-3.5 text-rose-400" />
                            <span>
                              {currentTurnDoubleRiichi
                                ? t('mahjong:riichi_modal_title_double')
                                : t('mahjong:riichi_modal_title')}
                            </span>
                            <span className="font-mono text-emerald-200">
                              ({kindToMpsz(targetTile.kind, targetTile.is_red)})
                            </span>
                            {rd.is_furiten && (
                              <span className="rounded bg-amber-400 px-1 py-0.5 text-[9px] font-black text-slate-950">
                                {t('mahjong:furiten_badge')}
                              </span>
                            )}
                          </div>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                              rd.recommend_riichi
                                ? currentTurnDoubleRiichi
                                  ? 'bg-amber-500/25 border border-amber-400/50 text-amber-200'
                                  : 'bg-rose-500/25 border border-rose-400/50 text-rose-200'
                                : 'bg-sky-500/25 border border-sky-400/50 text-sky-200'
                            }`}
                          >
                            {rd.recommend_riichi
                              ? t('mahjong:review_recommend_action', {
                                  action: riichiLabel,
                                  diff: diffPts.toLocaleString(),
                                })
                              : t('mahjong:review_recommend_action', {
                                  action: t('mahjong:ev_dama_badge'),
                                  diff: diffPts.toLocaleString(),
                                })}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div
                            className={`rounded-lg border px-2.5 py-2 ${
                              rd.recommend_riichi
                                ? 'border-emerald-400/50 bg-emerald-500/15'
                                : 'border-white/10 bg-white/5'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1 text-[10px] font-bold uppercase opacity-80">
                              <span>{riichiLabel}</span>
                              {isChosenTarget && currentTurn.declared_riichi && (
                                <span className="rounded bg-white/20 px-1 py-0.5 text-[9px] text-white">
                                  YOU
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-baseline gap-1.5">
                              <span className="text-sm font-black text-emerald-200">
                                {Math.round(rd.riichi_ev).toLocaleString()} pts
                              </span>
                              {!rd.recommend_riichi && Math.round(Math.abs(rd.ev_diff)) >= 1 && (
                                <span className="text-[10px] font-semibold text-rose-400">
                                  -{Math.round(Math.abs(rd.ev_diff)).toLocaleString()} EV
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] opacity-75 flex flex-wrap items-center gap-x-1.5">
                              <span>
                                {t('mahjong:riichi_win_short', {
                                  win: (rd.riichi_win_prob * 100).toFixed(1),
                                })}
                              </span>
                              <span>·</span>
                              {rd.riichi_avg_win_score > 0 ? (
                                <AvgWinPopover
                                  avgWinScore={rd.riichi_avg_win_score}
                                  action="discard"
                                  tile={primaryRiichiComp.cand.discard}
                                  cacheKey={`${reviewExplainContextKey}:discard:${tileKey(primaryRiichiComp.cand.discard)}:r`}
                                  loadBreakdown={() =>
                                    explainReviewTurnYaku(
                                      'discard',
                                      primaryRiichiComp.cand.discard,
                                      false,
                                    )
                                  }
                                  triggerText={t('mahjong:riichi_avg_short', {
                                    avg: Math.round(rd.riichi_avg_win_score).toLocaleString(),
                                  })}
                                  theme={settings.theme}
                                  tileSet={settings.tileSet}
                                  indicesMode={settings.tileIndices}
                                  colorblindMarkers={settings.colorblindMarkers}
                                />
                              ) : (
                                <span>
                                  {t('mahjong:riichi_avg_short', {
                                    avg: Math.round(rd.riichi_avg_win_score).toLocaleString(),
                                  })}
                                </span>
                              )}
                              {Math.round(rd.riichi_stick_cost ?? 0) >= 1 && (
                                <span className="text-rose-300">
                                  ·{' '}
                                  {t('mahjong:riichi_stick_cost_short', {
                                    cost: Math.round(rd.riichi_stick_cost ?? 0).toLocaleString(),
                                  })}
                                </span>
                              )}
                            </div>
                          </div>

                          <div
                            className={`rounded-lg border px-2.5 py-2 ${
                              !rd.recommend_riichi
                                ? 'border-emerald-400/50 bg-emerald-500/15'
                                : 'border-white/10 bg-white/5'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1 text-[10px] font-bold uppercase opacity-80">
                              <span>{t('mahjong:ev_dama_badge')}</span>
                              {isChosenTarget && !currentTurn.declared_riichi && (
                                <span className="rounded bg-white/20 px-1 py-0.5 text-[9px] text-white">
                                  YOU
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-baseline gap-1.5">
                              <span className="text-sm font-black text-sky-200">
                                {Math.round(rd.dama_ev).toLocaleString()} pts
                              </span>
                              {rd.recommend_riichi && Math.round(Math.abs(rd.ev_diff)) >= 1 && (
                                <span className="text-[10px] font-semibold text-rose-400">
                                  -{Math.round(Math.abs(rd.ev_diff)).toLocaleString()} EV
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] opacity-75 flex flex-wrap items-center gap-x-1.5">
                              <span>
                                {t('mahjong:riichi_win_short', {
                                  win: (rd.dama_win_prob * 100).toFixed(1),
                                })}
                              </span>
                              <span>·</span>
                              {rd.dama_avg_win_score > 0 ? (
                                <AvgWinPopover
                                  avgWinScore={rd.dama_avg_win_score}
                                  action="discard"
                                  tile={primaryRiichiComp.cand.discard}
                                  cacheKey={`${reviewExplainContextKey}:discard:${tileKey(primaryRiichiComp.cand.discard)}:d`}
                                  loadBreakdown={() =>
                                    explainReviewTurnYaku(
                                      'discard',
                                      primaryRiichiComp.cand.discard,
                                      true,
                                    )
                                  }
                                  triggerText={t('mahjong:riichi_avg_short', {
                                    avg: Math.round(rd.dama_avg_win_score).toLocaleString(),
                                  })}
                                  theme={settings.theme}
                                  tileSet={settings.tileSet}
                                  indicesMode={settings.tileIndices}
                                  colorblindMarkers={settings.colorblindMarkers}
                                />
                              ) : (
                                <span>
                                  {t('mahjong:riichi_avg_short', {
                                    avg: Math.round(rd.dama_avg_win_score).toLocaleString(),
                                  })}
                                </span>
                              )}
                              {Math.round(rd.dama_stick_cost ?? 0) >= 1 && (
                                <span
                                  title={t('mahjong:dama_future_stick_tooltip')}
                                  className="text-rose-300"
                                >
                                  ·{' '}
                                  {t('mahjong:riichi_stick_cost_short', {
                                    cost: Math.round(rd.dama_stick_cost ?? 0).toLocaleString(),
                                  })}
                                </span>
                              )}
                            </div>
                            {hasPureDamaDivergence(rd) && (
                              <div className="mt-1.5 border-t border-white/10 pt-1 text-[10px] opacity-80">
                                <div className="flex items-start justify-between gap-1">
                                  <span
                                    title={t('mahjong:pure_dama_tooltip')}
                                    className="font-semibold opacity-80"
                                  >
                                    {t('mahjong:pure_dama_label')}
                                  </span>
                                  <div className="text-right leading-tight">
                                    <div className="font-bold text-sky-200">
                                      {Math.round(rd.pure_dama_ev ?? 0).toLocaleString()} pts
                                    </div>
                                    {Math.round(
                                      Math.max(
                                        0,
                                        Math.max(rd.riichi_ev, rd.dama_ev) - (rd.pure_dama_ev ?? 0),
                                      ),
                                    ) >= 1 ? (
                                      <div className="text-[10px] font-semibold text-rose-400">
                                        -
                                        {Math.round(
                                          Math.max(
                                            0,
                                            Math.max(rd.riichi_ev, rd.dama_ev) -
                                              (rd.pure_dama_ev ?? 0),
                                          ),
                                        ).toLocaleString()}{' '}
                                        EV
                                      </div>
                                    ) : (
                                      <div className="text-[10px] font-semibold opacity-65">
                                        ±0 EV
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 opacity-80">
                                  <span>
                                    {t('mahjong:riichi_win_short', {
                                      win: ((rd.pure_dama_win_prob ?? 0) * 100).toFixed(1),
                                    })}
                                  </span>
                                  <span>·</span>
                                  {(rd.pure_dama_avg_win_score ?? 0) > 0 ? (
                                    <AvgWinPopover
                                      avgWinScore={rd.pure_dama_avg_win_score ?? 0}
                                      action="discard"
                                      tile={primaryRiichiComp.cand.discard}
                                      cacheKey={`${reviewExplainContextKey}:discard:${tileKey(primaryRiichiComp.cand.discard)}:pd`}
                                      loadBreakdown={() =>
                                        explainReviewTurnYaku(
                                          'discard',
                                          primaryRiichiComp.cand.discard,
                                          true,
                                          true,
                                        )
                                      }
                                      triggerText={t('mahjong:riichi_avg_short', {
                                        avg: Math.round(
                                          rd.pure_dama_avg_win_score ?? 0,
                                        ).toLocaleString(),
                                      })}
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                  ) : (
                                    <span>
                                      {t('mahjong:riichi_avg_short', {
                                        avg: '—',
                                      })}
                                    </span>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>

                        {secondaryChosenRiichiComp?.riichiDecision && (
                          <div className="border-t border-white/10 pt-1.5 text-[11px] opacity-80">
                            {t('mahjong:review_your_short')}{' '}
                            <span className="font-mono font-bold">
                              {kindToMpsz(
                                secondaryChosenRiichiComp.cand.discard.kind,
                                secondaryChosenRiichiComp.cand.discard.is_red,
                              )}
                            </span>{' '}
                            (
                            {currentTurn.declared_riichi ? riichiLabel : t('mahjong:ev_dama_badge')}
                            ): {riichiLabel}{' '}
                            <span className="font-semibold">
                              {Math.round(
                                secondaryChosenRiichiComp.riichiDecision.riichi_ev,
                              ).toLocaleString()}
                            </span>{' '}
                            vs {t('mahjong:ev_dama_badge')}{' '}
                            <span className="font-semibold">
                              {Math.round(
                                secondaryChosenRiichiComp.riichiDecision.dama_ev,
                              ).toLocaleString()}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                <div className="overflow-x-auto" dir="ltr">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-white/10 text-[11px] opacity-70">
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
                      className={`divide-y divide-white/5 transition-opacity ${
                        analyzingTurn ? 'opacity-60' : 'opacity-100'
                      }`}
                    >
                      {(() => {
                        if (!currentEnriched) return null;
                        type ReviewRow =
                          | {
                              kind: 'discard';
                              item: EnrichedDiscardCandidate;
                              key: string;
                              sortEv: number;
                              hasEv: boolean;
                            }
                          | {
                              kind: 'kita';
                              kita: KitaAnalysis;
                              key: string;
                              sortEv: number;
                              hasEv: boolean;
                            }
                          | {
                              kind: 'ankan';
                              ankan: AnkanAnalysis;
                              key: string;
                              sortEv: number;
                              hasEv: boolean;
                            };

                        const rows: ReviewRow[] = [];
                        for (const [idx, item] of currentEnriched.candidates.entries()) {
                          rows.push({
                            kind: 'discard',
                            item,
                            key: `${tileKey(item.cand.discard)}-${idx}`,
                            sortEv: item.effectiveEv,
                            hasEv: item.cand.ev_computed,
                          });
                        }
                        if (currentEnriched.kitaCandidate) {
                          rows.push({
                            kind: 'kita',
                            kita: currentEnriched.kitaCandidate,
                            key: 'kita-north',
                            sortEv: currentEnriched.kitaCandidate.expected_score,
                            hasEv: currentEnriched.kitaCandidate.ev_computed,
                          });
                        }
                        for (const ak of currentEnriched.ankanCandidates) {
                          rows.push({
                            kind: 'ankan',
                            ankan: ak,
                            key: `ankan-${ak.tile.kind}`,
                            sortEv: ak.expected_score,
                            hasEv: ak.ev_computed,
                          });
                        }
                        rows.sort((a, b) => {
                          if (a.hasEv !== b.hasEv) return a.hasEv ? -1 : 1;
                          if (a.hasEv && Math.abs(b.sortEv - a.sortEv) > 1e-4) {
                            return b.sortEv - a.sortEv;
                          }
                          return 0;
                        });

                        return rows.map((row, idx) => {
                          if (row.kind === 'kita') {
                            const { kita } = row;
                            const isChosenRow = Boolean(currentTurn.called_kita);
                            const isBestRow = idx === 0 && kita.ev_computed;
                            const rowBg = isChosenRow
                              ? chosenIsOptimal
                                ? 'bg-emerald-500/20'
                                : 'bg-rose-500/20'
                              : isBestRow
                                ? 'bg-amber-400/15'
                                : 'bg-sky-500/5';
                            return (
                              <tr key={row.key} className={rowBg}>
                                <td className="py-1.5 pe-2">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <TileView
                                      tile={{ kind: TILE_NORTH, is_red: false }}
                                      size="xs"
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                    <div className="flex flex-col items-start gap-0.5">
                                      {isChosenRow && (
                                        <span className="rounded bg-amber-400/35 px-1 py-0.5 text-[9px] font-bold leading-none text-amber-100">
                                          YOU·北
                                        </span>
                                      )}
                                      <span className="rounded border border-amber-400/50 bg-amber-400/20 px-1 py-0.5 text-[9px] font-extrabold leading-none text-amber-200">
                                        {t('mahjong:kita_short')}
                                      </span>
                                    </div>
                                  </div>
                                </td>
                                <td className="py-1.5 pe-2 font-bold">
                                  {kita.ev_computed ? GRADE_SYMBOLS[kita.grade] : '—'}
                                </td>
                                <td className="py-1.5 pe-2 text-right font-semibold">
                                  {kita.ev_computed ? (
                                    <div>
                                      <div>{Math.round(kita.expected_score).toLocaleString()}</div>
                                      {kita.ev_loss >= 1 && (
                                        <div className="text-[10px] text-rose-300">
                                          -{Math.round(kita.ev_loss)}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {kita.ev_computed ? `${(kita.win_prob * 100).toFixed(1)}%` : '—'}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {kita.ev_computed && kita.tenpai_prob > 0 ? (
                                    <TenpaiWaitPopover
                                      tenpaiProb={kita.tenpai_prob}
                                      action="kita"
                                      tile={{ kind: TILE_NORTH, is_red: false }}
                                      cacheKey={`${reviewExplainContextKey}:kita:30`}
                                      loadBreakdown={() =>
                                        explainReviewTurnYaku(
                                          'kita',
                                          { kind: TILE_NORTH, is_red: false },
                                          null,
                                        )
                                      }
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                  ) : kita.ev_computed ? (
                                    '0.0%'
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {kita.ev_computed && kita.avg_win_score > 0 ? (
                                    <AvgWinPopover
                                      avgWinScore={kita.avg_win_score}
                                      action="kita"
                                      tile={{ kind: TILE_NORTH, is_red: false }}
                                      cacheKey={`${reviewExplainContextKey}:kita:30`}
                                      loadBreakdown={() =>
                                        explainReviewTurnYaku(
                                          'kita',
                                          { kind: TILE_NORTH, is_red: false },
                                          null,
                                        )
                                      }
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 text-[11px] opacity-80">
                                  {t('mahjong:kita_ukeire_note')}
                                </td>
                              </tr>
                            );
                          }

                          if (row.kind === 'ankan') {
                            const { ankan } = row;
                            const isChosenRow =
                              Boolean(currentTurn.called_ankan) &&
                              currentTurn.chosen_discard.kind === ankan.tile.kind;
                            const isBestRow = idx === 0 && ankan.ev_computed;
                            const rowBg = isChosenRow
                              ? chosenIsOptimal
                                ? 'bg-emerald-500/20'
                                : 'bg-rose-500/20'
                              : isBestRow
                                ? 'bg-violet-500/20'
                                : 'bg-violet-500/5';
                            return (
                              <tr key={row.key} className={rowBg}>
                                <td className="py-1.5 pe-2">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <TileView
                                      tile={ankan.tile}
                                      size="xs"
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                    <div className="flex flex-col items-start gap-0.5">
                                      {isChosenRow && (
                                        <span className="rounded bg-violet-500/35 px-1 py-0.5 text-[9px] font-bold leading-none text-violet-100">
                                          YOU·槓
                                        </span>
                                      )}
                                      <span className="rounded border border-violet-400/50 bg-violet-500/20 px-1 py-0.5 text-[9px] font-extrabold leading-none text-violet-200">
                                        {t('mahjong:ankan_badge')}
                                      </span>
                                    </div>
                                  </div>
                                </td>
                                <td className="py-1.5 pe-2 font-bold">
                                  {ankan.ev_computed ? GRADE_SYMBOLS[ankan.grade] : '—'}
                                </td>
                                <td className="py-1.5 pe-2 text-right font-semibold">
                                  {ankan.ev_computed ? (
                                    <div>
                                      <div>{Math.round(ankan.expected_score).toLocaleString()}</div>
                                      {ankan.ev_loss >= 1 && (
                                        <div className="text-[10px] text-rose-300">
                                          -{Math.round(ankan.ev_loss)}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {ankan.ev_computed
                                    ? `${(ankan.win_prob * 100).toFixed(1)}%`
                                    : '—'}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {ankan.ev_computed && ankan.tenpai_prob > 0 ? (
                                    <TenpaiWaitPopover
                                      tenpaiProb={ankan.tenpai_prob}
                                      action="ankan"
                                      tile={ankan.tile}
                                      cacheKey={`${reviewExplainContextKey}:ankan:${ankan.tile.kind}`}
                                      loadBreakdown={() =>
                                        explainReviewTurnYaku('ankan', ankan.tile, null)
                                      }
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                  ) : ankan.ev_computed ? (
                                    '0.0%'
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 pe-2 text-right">
                                  {ankan.ev_computed && ankan.avg_win_score > 0 ? (
                                    <AvgWinPopover
                                      avgWinScore={ankan.avg_win_score}
                                      action="ankan"
                                      tile={ankan.tile}
                                      cacheKey={`${reviewExplainContextKey}:ankan:${ankan.tile.kind}`}
                                      loadBreakdown={() =>
                                        explainReviewTurnYaku('ankan', ankan.tile, null)
                                      }
                                      theme={settings.theme}
                                      tileSet={settings.tileSet}
                                      indicesMode={settings.tileIndices}
                                      colorblindMarkers={settings.colorblindMarkers}
                                    />
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="py-1.5 text-[11px] opacity-80">
                                  {t('mahjong:ankan_ukeire_note')}
                                </td>
                              </tr>
                            );
                          }

                          const { item } = row;
                          const { cand, riichiDecision: rd, recommendedAction } = item;
                          const isChosenRow =
                            !currentTurn.called_kita &&
                            !currentTurn.called_ankan &&
                            cand.discard.kind === currentTurn.chosen_discard.kind &&
                            cand.discard.is_red === currentTurn.chosen_discard.is_red;
                          const isBestRow = idx === 0 && cand.ev_computed;
                          const chosenRowOptimal = isChosenRow && chosenIsOptimal;
                          const rowBg = isChosenRow
                            ? chosenRowOptimal
                              ? 'bg-emerald-500/20'
                              : 'bg-rose-500/20'
                            : isBestRow
                              ? 'bg-emerald-500/10'
                              : '';
                          const chosenStanceDiffers =
                            isChosenRow &&
                            rd !== null &&
                            recommendedAction !== 'discard' &&
                            yourAction !== recommendedAction &&
                            Math.abs(rd.ev_diff) >= 1;

                          return (
                            <tr key={row.key} className={rowBg}>
                              <td className="py-1.5 pe-2">
                                <div className="flex flex-wrap items-center gap-1">
                                  <TileView
                                    tile={cand.discard}
                                    size="xs"
                                    theme={settings.theme}
                                    tileSet={settings.tileSet}
                                    indicesMode={settings.tileIndices}
                                    colorblindMarkers={settings.colorblindMarkers}
                                    rotated={isChosenRow && currentTurn.declared_riichi}
                                  />
                                  <div className="flex flex-col items-start gap-0.5">
                                    {isChosenRow && (
                                      <span
                                        className={`rounded px-1 py-0.5 text-[9px] font-bold leading-none ${
                                          yourAction === 'riichi'
                                            ? 'bg-rose-500/35 text-rose-100'
                                            : yourAction === 'dama'
                                              ? 'bg-sky-500/30 text-sky-100'
                                              : 'bg-white/15'
                                        }`}
                                        title={
                                          yourAction === 'riichi'
                                            ? t('mahjong:review_your_play_riichi', {
                                                riichi: riichiLabel,
                                              })
                                            : yourAction === 'dama'
                                              ? t('mahjong:review_your_play_dama')
                                              : t('mahjong:review_your_discard')
                                        }
                                      >
                                        {yourAction === 'riichi'
                                          ? currentTurnDoubleRiichi
                                            ? 'YOU·DR'
                                            : 'YOU·R'
                                          : yourAction === 'dama'
                                            ? 'YOU·D'
                                            : 'YOU'}
                                      </span>
                                    )}
                                    {rd && recommendedAction !== 'discard' && (
                                      <span
                                        className={`whitespace-nowrap rounded px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                                          recommendedAction === 'riichi'
                                            ? currentTurnDoubleRiichi
                                              ? 'border border-amber-400/60 bg-amber-500/20 text-amber-200'
                                              : 'border border-rose-400/50 bg-rose-500/20 text-rose-200'
                                            : 'border border-sky-400/50 bg-sky-500/20 text-sky-200'
                                        }`}
                                        title={`${riichiLabel}: ${Math.round(rd.riichi_ev).toLocaleString()} pts vs ${t('mahjong:ev_dama_badge')}: ${Math.round(rd.dama_ev).toLocaleString()} pts`}
                                      >
                                        {recommendedAction === 'riichi'
                                          ? riichiLabel
                                          : t('mahjong:ev_dama_badge')}
                                      </span>
                                    )}
                                  </div>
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
                                          title={t('mahjong:furiten_guaranteed_tooltip')}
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
                                          title={t('mahjong:furiten_likely_tooltip', { pct })}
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
                                      <div className="text-[10px] text-rose-300">
                                        -{Math.round(item.effectiveEvLoss)}
                                      </div>
                                    )}
                                    {chosenStanceDiffers && currentEnriched.chosenEv !== null && (
                                      <div className="text-[10px] text-amber-300">
                                        {yourAction === 'riichi'
                                          ? riichiLabel
                                          : t('mahjong:ev_dama_badge')}
                                        : {Math.round(currentEnriched.chosenEv).toLocaleString()}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="py-1.5 pe-2 text-right">
                                {cand.ev_computed
                                  ? `${(item.effectiveWinProb * 100).toFixed(1)}%`
                                  : '—'}
                              </td>
                              <td className="py-1.5 pe-2 text-right">
                                {cand.ev_computed && cand.tenpai_prob > 0 ? (
                                  <TenpaiWaitPopover
                                    tenpaiProb={cand.tenpai_prob}
                                    action="discard"
                                    tile={cand.discard}
                                    cacheKey={`${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:${
                                      rd ? (rd.recommend_riichi ? 'r' : 'd') : 'auto'
                                    }`}
                                    loadBreakdown={() =>
                                      explainReviewTurnYaku(
                                        'discard',
                                        cand.discard,
                                        rd ? !rd.recommend_riichi : null,
                                      )
                                    }
                                    stanceComparison={
                                      rd
                                        ? {
                                            riichiLabel,
                                            riichiValue: rd.riichi_avg_win_score,
                                            damaValue: rd.dama_avg_win_score,
                                            riichiCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:r`,
                                            damaCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:d`,
                                            loadRiichi: () =>
                                              explainReviewTurnYaku('discard', cand.discard, false),
                                            loadDama: () =>
                                              explainReviewTurnYaku('discard', cand.discard, true),
                                            ...(hasPureDamaDivergence(rd)
                                              ? {
                                                  pureDamaValue: rd.pure_dama_avg_win_score ?? 0,
                                                  pureDamaCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:pd`,
                                                  loadPureDama: () =>
                                                    explainReviewTurnYaku(
                                                      'discard',
                                                      cand.discard,
                                                      true,
                                                      true,
                                                    ),
                                                }
                                              : {}),
                                          }
                                        : undefined
                                    }
                                    theme={settings.theme}
                                    tileSet={settings.tileSet}
                                    indicesMode={settings.tileIndices}
                                    colorblindMarkers={settings.colorblindMarkers}
                                  />
                                ) : cand.ev_computed ? (
                                  '0.0%'
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="py-1.5 pe-2 text-right">
                                {cand.ev_computed && item.effectiveAvgWinScore > 0 ? (
                                  <AvgWinPopover
                                    avgWinScore={item.effectiveAvgWinScore}
                                    action="discard"
                                    tile={cand.discard}
                                    cacheKey={`${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:${
                                      rd ? (rd.recommend_riichi ? 'r' : 'd') : 'auto'
                                    }`}
                                    loadBreakdown={() =>
                                      explainReviewTurnYaku(
                                        'discard',
                                        cand.discard,
                                        rd ? !rd.recommend_riichi : null,
                                      )
                                    }
                                    stanceComparison={
                                      rd
                                        ? {
                                            riichiLabel,
                                            riichiValue: rd.riichi_avg_win_score,
                                            damaValue: rd.dama_avg_win_score,
                                            riichiCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:r`,
                                            damaCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:d`,
                                            loadRiichi: () =>
                                              explainReviewTurnYaku('discard', cand.discard, false),
                                            loadDama: () =>
                                              explainReviewTurnYaku('discard', cand.discard, true),
                                            ...(hasPureDamaDivergence(rd)
                                              ? {
                                                  pureDamaValue: rd.pure_dama_avg_win_score ?? 0,
                                                  pureDamaCacheKey: `${reviewExplainContextKey}:discard:${tileKey(cand.discard)}:pd`,
                                                  loadPureDama: () =>
                                                    explainReviewTurnYaku(
                                                      'discard',
                                                      cand.discard,
                                                      true,
                                                      true,
                                                    ),
                                                }
                                              : {}),
                                          }
                                        : undefined
                                    }
                                    theme={settings.theme}
                                    tileSet={settings.tileSet}
                                    indicesMode={settings.tileIndices}
                                    colorblindMarkers={settings.colorblindMarkers}
                                  />
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="py-1.5">
                                <UkeirePopover
                                  discard={cand.discard}
                                  shantenAfter={cand.shanten}
                                  ukeireCount={cand.ukeire_count}
                                  ukeireTiles={cand.ukeire_tiles}
                                  isFuriten={cand.is_furiten}
                                  remainingByKind={reviewRemainingByKind}
                                  maxInline={5}
                                  theme={settings.theme}
                                  tileSet={settings.tileSet}
                                  indicesMode={settings.tileIndices}
                                  colorblindMarkers={settings.colorblindMarkers}
                                />
                              </td>
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Final Outcome View (Tsumo Win or Exhaustive Draw) */}
      {isResultStep && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Left: Winning / Final Hand Snapshot */}
          <div className="futari-table rounded-2xl border border-white/15 p-3 sm:p-5 shadow-2xl xl:col-span-7 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {localRecord.won ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/50 bg-emerald-500/25 px-3 py-1 text-xs font-extrabold text-emerald-100 tabular-nums">
                    <Trophy className="h-3.5 w-3.5 text-emerald-300" />
                    {t('mahjong:review_result_tsumo_banner', { turn: finalOutcome.finalTurn })}
                  </span>
                ) : (
                  <span className="rounded-full border border-white/20 bg-black/40 px-3 py-1 text-xs font-bold tabular-nums">
                    {t('mahjong:review_result_draw_banner', { turn: finalOutcome.finalTurn })}
                  </span>
                )}
                {!localRecord.won && (
                  <span className="rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 text-xs font-semibold">
                    {localRecord.tenpai
                      ? t('mahjong:review_tenpai_short')
                      : t('mahjong:review_result_noten_label', {
                          shanten: localRecord.ending_shanten,
                        })}
                  </span>
                )}
                {localRecord.riichi && (
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                      handDeclaredDoubleRiichi
                        ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                        : 'bg-rose-500/30 border-rose-400/40 text-rose-200'
                    }`}
                  >
                    {handDeclaredDoubleRiichi
                      ? t('mahjong:ev_double_riichi_badge')
                      : t('mahjong:ev_riichi_badge')}
                  </span>
                )}
                <TableWindBadge
                  roundWind={reviewRules.round_wind}
                  seatWind={reviewRules.seat_wind}
                />
              </div>

              <div
                className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-xl bg-black/30 px-3 py-1.5"
                dir="ltr"
              >
                <span className="text-[11px] opacity-75">
                  <Term
                    id="dora"
                    label={t('mahjong:dora_indicator')}
                    showTooltip={settings.glossaryTooltips}
                  />
                  :
                </span>
                {finalOutcome.doraIndicators.map((dInd, dIdx) => (
                  <TileView
                    key={`res-dora-${dIdx}-${dInd.kind}-${dInd.is_red}`}
                    tile={dInd}
                    size="xs"
                    theme={settings.theme}
                    tileSet={settings.tileSet}
                    indicesMode={settings.tileIndices}
                    colorblindMarkers={settings.colorblindMarkers}
                  />
                ))}
                {finalOutcome.uradoraIndicators.length > 0 && (
                  <>
                    <span className="text-[11px] opacity-75">
                      <Term
                        id="uradora"
                        label={t('mahjong:uradora_indicator')}
                        showTooltip={settings.glossaryTooltips}
                      />
                      :
                    </span>
                    {finalOutcome.uradoraIndicators.map((uInd, uIdx) => (
                      <TileView
                        key={`res-ura-${uIdx}-${uInd.kind}-${uInd.is_red}`}
                        tile={uInd}
                        faceDown={!(localRecord.won && localRecord.riichi)}
                        size="xs"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        tileBack={settings.tileBack}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                    ))}
                  </>
                )}
              </div>
            </div>

            {/* Full Discard River */}
            <div className="min-h-[96px] rounded-xl bg-black/20 p-3" dir="ltr">
              <div className="mb-1 text-[11px] opacity-60">
                {t('mahjong:review_result_final_discards', {
                  count: finalOutcome.discards.length,
                })}
              </div>
              <div className="flex flex-col gap-1.5">
                {[0, 6, 12, 18].map((start) => {
                  const row = finalOutcome.discards.slice(start, start + 6);
                  if (row.length === 0 && start > 0) return null;
                  return (
                    <div key={start} className="flex flex-wrap items-center gap-1">
                      {row.map((d, idx) => (
                        <TileView
                          key={`res-r-${start}-${idx}-${d.tile.kind}`}
                          tile={d.tile}
                          size="xs"
                          theme={settings.theme}
                          tileSet={settings.tileSet}
                          indicesMode={settings.tileIndices}
                          colorblindMarkers={settings.colorblindMarkers}
                          rotated={d.isRiichi}
                        />
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Final Hand + Highlighted Winning Tile */}
            <div className="pb-2 pt-5" dir="ltr">
              <div className="mx-auto flex w-full flex-nowrap items-end justify-center gap-0.5 sm:gap-1 max-[460px]:flex-wrap max-[460px]:gap-y-6">
                {finalOutcome.standing.map((tile, idx) => (
                  <div
                    key={`res-h-${idx}-${tile.kind}-${tile.is_red}`}
                    className="relative inline-flex flex-1 min-w-0 max-w-[3.4rem] max-[460px]:flex-none max-[460px]:w-[calc((100%-20px)/7)]"
                  >
                    <div className="w-full">
                      <TileView
                        tile={tile}
                        size="fill"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                    </div>
                  </div>
                ))}
                {finalOutcome.winTile && (
                  <div className="relative inline-flex flex-1 min-w-0 max-w-[3.4rem] ms-2 sm:ms-3.5 max-[460px]:ms-0 max-[460px]:flex-none max-[460px]:w-[calc((100%-20px)/7)]">
                    <span className="pointer-events-none absolute -top-5 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded bg-emerald-500 px-1.5 py-0.5 text-[9px] font-black leading-none text-slate-950 shadow">
                      {t('mahjong:review_result_win_tile_badge')}
                    </span>
                    <div className="w-full rounded-lg ring-2 ring-emerald-400 shadow-lg shadow-emerald-500/30">
                      <TileView
                        tile={finalOutcome.winTile}
                        size="fill"
                        theme={settings.theme}
                        tileSet={settings.tileSet}
                        indicesMode={settings.tileIndices}
                        colorblindMarkers={settings.colorblindMarkers}
                      />
                    </div>
                  </div>
                )}
              </div>

              {(finalOutcome.ankans.length > 0 || finalOutcome.kitaCount > 0) && (
                <div className="mt-3 flex flex-wrap items-center justify-center gap-3 border-t border-white/10 pt-2.5">
                  {finalOutcome.ankans.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                        {t('mahjong:ankan_badge')}:
                      </span>
                      {finalOutcome.ankans.map((quad, qIdx) => (
                        <div
                          key={`res-ak-${qIdx}-${quad[0].kind}`}
                          className="inline-flex items-center gap-0.5 rounded-md border border-violet-400/35 bg-black/25 px-1.5 py-0.5"
                        >
                          {quad.map((qt, tIdx) => (
                            <TileView
                              key={`res-ak-t-${qIdx}-${tIdx}-${qt.is_red}`}
                              tile={qt}
                              faceDown={tIdx === 0 || tIdx === 3}
                              size="xs"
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
                  {finalOutcome.kitaCount > 0 && (
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                        {t('mahjong:kita_zone_label')}:
                      </span>
                      {Array.from({ length: finalOutcome.kitaCount }).map((_, kIdx) => (
                        <TileView
                          key={`res-kita-${kIdx}`}
                          tile={{ kind: TILE_NORTH, is_red: false }}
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
            </div>
          </div>

          {/* Right: Win / Draw Summary Card */}
          <div className="futari-panel flex flex-col gap-4 p-4 xl:col-span-5">
            <div>
              <h3 className="text-sm font-bold">{t('mahjong:review_result_summary_title')}</h3>
              <p className="text-[11px] opacity-70">
                {localRecord.won
                  ? t('mahjong:review_result_tsumo_banner', { turn: finalOutcome.finalTurn })
                  : t('mahjong:review_result_draw_banner', { turn: finalOutcome.finalTurn })}
              </p>
            </div>

            {localRecord.won ? (
              <div className="space-y-3 rounded-xl border border-emerald-400/35 bg-emerald-500/10 p-4">
                <div className="flex items-baseline justify-between gap-3 tabular-nums">
                  <div className="text-2xl font-extrabold text-emerald-300">
                    {localRecord.score.toLocaleString()}{' '}
                    <span className="text-sm font-semibold opacity-80">pts</span>
                  </div>
                  <div className="text-xs font-bold opacity-85">
                    {localRecord.han} Han · {localRecord.fu} Fu
                  </div>
                </div>

                {/* Yaku list */}
                {localRecord.yaku.length > 0 && (
                  <div className="space-y-1.5 border-t border-white/10 pt-2.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                      {t('mahjong:review_result_yaku_heading')}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {localRecord.yaku.map((y) => (
                        <span
                          key={y}
                          className="rounded-md border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 text-xs font-semibold text-emerald-100"
                        >
                          {t(`yaku:${y}`, { defaultValue: y })}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Dora / Red 5 / Uradora / Kita badges */}
                {(localRecord.dora > 0 ||
                  localRecord.akadora > 0 ||
                  localRecord.uradora > 0 ||
                  finalOutcome.kitaCount > 0) && (
                  <div className="flex flex-wrap gap-1.5 border-t border-white/10 pt-2.5 text-[11px] font-semibold tabular-nums">
                    {localRecord.dora > 0 && (
                      <span className="rounded-md border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-amber-200">
                        {t('yaku:dora')} ×{localRecord.dora}
                      </span>
                    )}
                    {localRecord.akadora > 0 && (
                      <span className="rounded-md border border-rose-400/35 bg-rose-500/15 px-2 py-0.5 text-rose-200">
                        {t('yaku:akadora')} ×{localRecord.akadora}
                      </span>
                    )}
                    {localRecord.uradora > 0 && (
                      <span className="rounded-md border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-violet-200">
                        {t('yaku:uradora')} ×{localRecord.uradora}
                      </span>
                    )}
                    {finalOutcome.kitaCount > 0 && (
                      <span className="rounded-md border border-sky-400/35 bg-sky-500/15 px-2 py-0.5 text-sky-200">
                        {t('mahjong:kita_short')} ×{finalOutcome.kitaCount}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-white/15 bg-black/25 p-4 space-y-1">
                <div className="text-base font-extrabold">
                  {localRecord.tenpai
                    ? t('mahjong:review_draw_tenpai')
                    : t('mahjong:review_draw_shanten', { shanten: localRecord.ending_shanten })}
                </div>
                <p className="text-xs opacity-70">
                  {t('mahjong:review_meta_summary', { shanten: localRecord.starting_shanten })}
                </p>
              </div>
            )}

            {/* Decision Review Recap */}
            <div className="rounded-xl border border-white/10 bg-black/20 p-3.5 space-y-2.5">
              <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                {t('mahjong:review_result_ev_heading')}
              </div>
              <div className="text-xs tabular-nums">
                {analyzedTurnsCount === 0
                  ? analyzableTurnsCount === 0
                    ? t('mahjong:review_no_3sh_turns')
                    : t('mahjong:review_not_analyzed')
                  : t('mahjong:review_mistakes_summary', {
                      count: mistakeIndices.length,
                      loss: Math.round(totalEvLoss),
                    })}
                {analyzedTurnsCount > 0 && analyzedTurnsCount < analyzableTurnsCount && (
                  <span className="ms-1 opacity-70">
                    ({analyzedTurnsCount}/{analyzableTurnsCount})
                  </span>
                )}
              </div>
              {mistakeIndices.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTurnIdx(mistakeIndices[0])}
                  className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-amber-200"
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {t('mahjong:review_result_jump_first_mistake')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
