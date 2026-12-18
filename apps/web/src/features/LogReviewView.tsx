/**
 * Full 4-Player & 3-Player (Sanma) Game Log Review & What-If Branching View (`LogReviewView`).
 *
 * Imports MJAI JSONL, Tenhou JSON (`tenhou.net/6` / Mahjong Soul converter exports), and
 * Tenhou `.mjlog` XML files strictly client-side, replays any kyoku turn-by-turn into exact
 * `RoundState4p` snapshots, overlays Futari's shared `TableCoachPanel` (100% Solo EV Trainer
 * parity + MoveComparisonPopover + table-aware EV + Call + Bayesian Safety & Push/Fold),
 * supports Fog-of-War study, branches directly into `Table4pView` (Original Wall vs Reshuffled),
 * and runs empirical Monte Carlo rollout comparisons via `rolloutLogBranch`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FileText,
  FlaskConical,
  GitBranch,
  History,
  Loader2,
  Pencil,
  Play,
  Trash2,
  Upload,
} from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import { buildHandTileAssistMap } from '../engine/tableCoachUtils';
import {
  calledMeldToTiles,
  handCountsToTiles,
  kindToMpsz,
  RULES_PRESETS,
  tileKey,
  wall136DoraIndicators,
  wall136LiveRemaining,
  type BranchRolloutReport,
  type Coach4pAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type ParsedGameLog,
  type ParsedKyoku,
  type RoundState4p,
  type Tile,
  type TurnSnapshot,
  type Wind,
} from '../engine/types';
import {
  buildTableEvOptions,
  deleteTableGame,
  listTableGames,
  type AppSettings,
  type StoredTableGame,
} from '../storage/db';
import { TileView } from '../components/TileView';
import { TableCoachPanel } from '../components/TableCoachPanel';

interface LogReviewViewProps {
  settings: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  isActive: boolean;
  externalLog?: {
    log: ParsedGameLog;
    kyokuIndex?: number;
    perspectiveSeat?: number;
    nonce: number;
  } | null;
  onBranchToTable: (round: RoundState4p, humanSeat: number, label: string) => void;
  onEditInEditor?: (round: RoundState4p, humanSeat: number, label: string) => void;
  onOpenSoloHistory?: () => void;
  onNotify: (msg: string) => void;
}

const WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

/**
 * Curated deterministic seeds for genuine HououAnalyticalBot demo rounds:
 * - 4P (`1002`): ~12 turns, 52 steps, 1 Riichi, 2 open calls, genuine Dealer Tsumo win.
 * - 3P (`3005`): 3-player Sanma round with Kita extractions and realistic win.
 */
const DEMO_ROUND_SEED_4P = 1002;
const DEMO_ROUND_SEED_3P = 3005;

function seatWindFor(seat: number, dealer: number, playerCount = 4): Wind {
  const n = playerCount === 3 ? 3 : 4;
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + n - (dealer % n)) % n];
}

function logToMjaiText(log: ParsedGameLog): string {
  return log.kyokus
    .flatMap((k) => k.events)
    .map((ev) => JSON.stringify(ev))
    .join('\n');
}

export const LogReviewView: React.FC<LogReviewViewProps> = ({
  settings,
  onUpdateSettings,
  isActive,
  externalLog,
  onBranchToTable,
  onEditInEditor,
  onOpenSoloHistory,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';

  const [savedGames, setSavedGames] = useState<StoredTableGame[]>([]);
  const [selectedGameId, setSelectedGameId] = useState<string | null>(null);
  const [rawInput, setRawInput] = useState<string>('');
  const [parsedLog, setParsedLog] = useState<ParsedGameLog | null>(null);
  const [selectedKyokuIdx, setSelectedKyokuIdx] = useState<number>(0);
  const [snapshots, setSnapshots] = useState<TurnSnapshot[]>([]);
  const [turnIdx, setTurnIdx] = useState<number>(0);
  const [perspectiveSeat, setPerspectiveSeat] = useState<number>(0);
  const [fogOfWar, setFogOfWar] = useState<boolean>(false);
  const [showCoach, setShowCoach] = useState<boolean>(true);
  const [reshuffleOnBranch, setReshuffleOnBranch] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(false);
  const [coach, setCoach] = useState<Coach4pAnalysis | null>(null);
  const [coachLoading, setCoachLoading] = useState<boolean>(false);
  const [rolloutLoading, setRolloutLoading] = useState<boolean>(false);
  const [rolloutActual, setRolloutActual] = useState<BranchRolloutReport | null>(null);
  const [rolloutAlt, setRolloutAlt] = useState<{
    label: string;
    report: BranchRolloutReport;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastExtNonceRef = useRef<number>(0);
  const coachReqRef = useRef<number>(0);

  const loadKyoku = useCallback(
    async (log: ParsedGameLog, idx: number) => {
      const kyoku: ParsedKyoku | undefined = log.kyokus[idx];
      if (!kyoku) return;
      setLoading(true);
      setRolloutActual(null);
      setRolloutAlt(null);
      try {
        const snaps = await engine.replayKyokuSnapshots(kyoku, log.rules);
        setSelectedKyokuIdx(idx);
        setSnapshots(snaps);
        setTurnIdx(0);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setLoading(false);
      }
    },
    [engine, onNotify],
  );

  // Refresh auto-saved vs. COM matches from IndexedDB whenever tab activates or profile changes
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    void listTableGames(settings.activeProfileId).then((games) => {
      if (!cancelled) setSavedGames(games);
    });
    return () => {
      cancelled = true;
    };
  }, [isActive, settings.activeProfileId]);

  // Load external log passed from vs. COM or 4P/3P Self-Play tab
  useEffect(() => {
    if (!externalLog || externalLog.nonce === lastExtNonceRef.current) return;
    lastExtNonceRef.current = externalLog.nonce;
    const targetKyoku = Math.max(
      0,
      Math.min(externalLog.kyokuIndex ?? 0, Math.max(0, externalLog.log.kyokus.length - 1)),
    );
    setSelectedGameId(null);
    setRawInput(logToMjaiText(externalLog.log));
    setParsedLog(externalLog.log);
    if (externalLog.perspectiveSeat !== undefined) {
      setPerspectiveSeat(externalLog.perspectiveSeat);
    }
    void loadKyoku(externalLog.log, targetKyoku);
  }, [externalLog, loadKyoku]);

  const handleOpenSavedGame = (game: StoredTableGame) => {
    setSelectedGameId(game.id);
    setRawInput(logToMjaiText(game.log));
    setParsedLog(game.log);
    setPerspectiveSeat(game.humanSeat);
    void loadKyoku(game.log, 0);
  };

  const handleDownloadSavedGame = (game: StoredTableGame) => {
    const content = logToMjaiText(game.log);
    const blob = new Blob([content], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `futari-${game.sanma ? '3p' : '4p'}-${game.id}.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDeleteSavedGame = async (gameId: string) => {
    await deleteTableGame(gameId);
    setSavedGames((prev) => prev.filter((g) => g.id !== gameId));
    if (selectedGameId === gameId) setSelectedGameId(null);
    onNotify(t('mahjong:log_saved_deleted'));
  };

  const handleImportText = async (text: string) => {
    if (!text.trim()) return;
    setLoading(true);
    try {
      const log = await engine.parseGameLog(text);
      setParsedLog(log);
      await loadKyoku(log, 0);
      onNotify(
        t('mahjong:log_import_success', {
          count: log.kyokus.length,
          format: log.format,
        }),
      );
    } catch (err) {
      onNotify(String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleLoadDemoRound = async (sanma = false) => {
    setLoading(true);
    try {
      const demoRules = {
        ...RULES_PRESETS.mahjong_soul,
        sanma,
        sanma_kita: true,
        mode: 'normal' as const,
      };
      const res = await engine.simulate4pChunk({
        rules: demoRules,
        mode: 'rounds',
        count: 1,
        bot_kind: 'houou_analytical',
        base_seed: sanma ? DEMO_ROUND_SEED_3P : DEMO_ROUND_SEED_4P,
        record_samples: 1,
      });
      const kyoku = res.sample_kyokus[0];
      if (!kyoku) {
        throw new Error('Demo round generation returned no kyoku');
      }
      const demoLog: ParsedGameLog = {
        format: 'futari_recorded',
        player_names: ['East', 'South', 'West', 'North'],
        rules: demoRules,
        kyokus: [kyoku],
      };
      const mjaiLines = kyoku.events.map((ev) => JSON.stringify(ev)).join('\n');
      setRawInput(mjaiLines);
      setParsedLog(demoLog);
      setPerspectiveSeat(0);
      await loadKyoku(demoLog, 0);
      onNotify(
        t('mahjong:log_import_success', {
          count: 1,
          format: 'mjai_jsonl',
        }),
      );
    } catch (err) {
      onNotify(String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setRawInput(content);
      void handleImportText(content);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const activeSnap = snapshots[turnIdx] ?? null;

  // Keyboard shortcuts: Left/Right turn scrubbing + `H` toggle Coach panel
  useEffect(() => {
    if (!isActive || snapshots.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setTurnIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setTurnIdx((i) => Math.min(snapshots.length - 1, i + 1));
      } else if (e.key.toLowerCase() === 'h') {
        e.preventDefault();
        setShowCoach((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, snapshots.length]);

  const coachOptionsSig = useMemo(
    () =>
      JSON.stringify([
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
      ]),
    [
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

  // Run 4P Coach at active snapshot (evaluates up to 3-shanten matching HandReviewView)
  useEffect(() => {
    if (!isActive || !showCoach || !activeSnap) {
      if (!showCoach || !activeSnap) setCoach(null);
      return;
    }
    const reqId = ++coachReqRef.current;
    setCoachLoading(true);
    setRolloutActual(null);
    setRolloutAlt(null);
    void engine
      .get4pCoachAnalysis({
        round: activeSnap.round_state,
        seat: activeSnap.actor,
        options: buildTableEvOptions(settings, 3),
      })
      .then((res) => {
        if (coachReqRef.current === reqId) {
          setCoach(res);
          setCoachLoading(false);
        }
      })
      .catch((err) => {
        if (!isAnalysisCancelledError(err) && coachReqRef.current === reqId) {
          setCoachLoading(false);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `coachOptionsSig` tracks every EV field read from `settings`
  }, [activeSnap, coachOptionsSig, engine, isActive, showCoach]);

  const handlePlayOutFromHere = async () => {
    if (!activeSnap) return;
    try {
      const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
      const branched = await engine.branchLogSnapshot({
        snapshot: activeSnap,
        reshuffle_unseen: reshuffleOnBranch,
        seed,
      });
      const label = t('mahjong:log_branch_badge', {
        turn: activeSnap.turn_index + 1,
        wall: reshuffleOnBranch ? t('mahjong:log_wall_reshuffled') : t('mahjong:log_wall_original'),
      });
      onBranchToTable(branched, activeSnap.actor, label);
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleCompareRollouts = async () => {
    if (!activeSnap) return;
    setRolloutLoading(true);
    try {
      const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
      const actualOverride =
        activeSnap.kind.kind === 'turn_decision' && activeSnap.actual_tile
          ? {
              action: 'discard' as const,
              tile: activeSnap.actual_tile,
              declare_riichi: activeSnap.actual_action_label.startsWith('Riichi'),
            }
          : null;

      const repActual = await engine.rolloutLogBranch({
        snapshot: activeSnap,
        actor: activeSnap.actor,
        override_turn: actualOverride,
        num_trials: 40,
        reshuffle_unseen: reshuffleOnBranch,
        bot_kind: 'fast',
        base_seed: seed,
      });
      setRolloutActual(repActual);

      // Compare against top Coach discard if different from actual
      const topCoachDiscard =
        coach?.discard_analysis?.candidates[0]?.discard ?? coach?.open_discards[0]?.discard ?? null;
      if (
        topCoachDiscard &&
        activeSnap.kind.kind === 'turn_decision' &&
        (!activeSnap.actual_tile || topCoachDiscard.kind !== activeSnap.actual_tile.kind)
      ) {
        const repAlt = await engine.rolloutLogBranch({
          snapshot: activeSnap,
          actor: activeSnap.actor,
          override_turn: {
            action: 'discard',
            tile: topCoachDiscard,
            declare_riichi: false,
          },
          num_trials: 40,
          reshuffle_unseen: reshuffleOnBranch,
          bot_kind: 'fast',
          base_seed: seed,
        });
        setRolloutAlt({
          label: `${t('mahjong:log_alt_discard')} ${kindToMpsz(topCoachDiscard.kind, topCoachDiscard.is_red)}`,
          report: repAlt,
        });
      } else {
        setRolloutAlt(null);
      }
    } catch (err) {
      onNotify(String(err));
    } finally {
      setRolloutLoading(false);
    }
  };

  const round = activeSnap?.round_state ?? null;
  const isSanmaLog = Boolean(round?.rules.sanma ?? parsedLog?.rules.sanma);
  const playerCount = isSanmaLog ? 3 : 4;

  const handleExplainCoachYaku = useCallback(
    async (
      action: ExplainActionKind,
      tile: Tile,
      forceDama?: boolean | null,
      pureDama?: boolean,
    ): Promise<DiscardYakuBreakdown> => {
      if (!activeSnap) throw new Error('No active snapshot');
      return engine.explain4pCoachYaku({
        round: activeSnap.round_state,
        seat: activeSnap.actor,
        action,
        tile,
        force_dama: forceDama ?? null,
        pure_dama: Boolean(pureDama),
        options: buildTableEvOptions(settings, 3),
      });
    },
    [activeSnap, engine, settings],
  );

  const coachContextKey = useMemo(() => {
    if (!activeSnap) return 'log-empty';
    return `log:${selectedKyokuIdx}:${activeSnap.turn_index}:${activeSnap.actor}:${activeSnap.kind.kind}:${coachOptionsSig}`;
  }, [activeSnap, coachOptionsSig, selectedKyokuIdx]);

  const activeActorAssistByTile = useMemo(
    () => (showCoach ? buildHandTileAssistMap(coach) : new Map()),
    [coach, showCoach],
  );

  return (
    <div className="space-y-4">
      {/* Auto-Saved vs. COM Game History */}
      <div className="futari-panel space-y-2.5 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-bold">{t('mahjong:log_saved_games_title')}</h2>
            {savedGames.length > 0 && (
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${
                  isLight ? 'bg-slate-200 text-slate-800' : 'bg-white/10 text-slate-200'
                }`}
              >
                {savedGames.length}
              </span>
            )}
          </div>
          {onOpenSoloHistory && (
            <button
              type="button"
              onClick={onOpenSoloHistory}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold"
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span>{t('mahjong:log_open_solo_history')}</span>
            </button>
          )}
        </div>

        {savedGames.length === 0 ? (
          <p className="text-xs opacity-70">{t('mahjong:log_saved_games_empty')}</p>
        ) : (
          <div className="max-h-56 space-y-1.5 overflow-y-auto pe-1">
            {savedGames.map((game) => {
              const isSelected = selectedGameId === game.id;
              const yourScore = game.finalScores[game.humanSeat] ?? 0;
              return (
                <div
                  key={game.id}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition ${
                    isSelected
                      ? isLight
                        ? 'border-emerald-600/60 bg-emerald-50/80'
                        : 'border-emerald-400/60 bg-emerald-500/15'
                      : isLight
                        ? 'border-slate-300/80 bg-white/70'
                        : 'border-white/10 bg-black/20'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                        game.sanma
                          ? isLight
                            ? 'bg-cyan-100 text-cyan-900'
                            : 'bg-cyan-500/20 text-cyan-200'
                          : isLight
                            ? 'bg-emerald-100 text-emerald-900'
                            : 'bg-emerald-500/20 text-emerald-200'
                      }`}
                    >
                      {game.sanma ? t('mahjong:mode_3p_short') : t('mahjong:mode_4p_short')}
                    </span>
                    <span className="font-bold">
                      {game.length === 'east_only'
                        ? t('mahjong:table4p_east_only')
                        : t('mahjong:table4p_hanchan')}
                    </span>
                    <span className="opacity-75">
                      {t('mahjong:log_saved_rounds', { count: game.log.kyokus.length })}
                    </span>
                    {!game.completed && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          isLight ? 'bg-amber-100 text-amber-900' : 'bg-amber-500/20 text-amber-200'
                        }`}
                      >
                        {t('mahjong:log_saved_in_progress')}
                      </span>
                    )}
                    <span className="font-mono font-bold tabular-nums">
                      {yourScore.toLocaleString()} pts
                    </span>
                    <span className="text-[11px] opacity-60">
                      {new Date(game.updatedAt).toLocaleString()}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => handleOpenSavedGame(game)}
                      className="futari-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold"
                    >
                      <Play className="h-3 w-3" />
                      <span>{t('mahjong:log_saved_open')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadSavedGame(game)}
                      title={t('mahjong:log_saved_export')}
                      aria-label={t('mahjong:log_saved_export')}
                      className="futari-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold"
                    >
                      <Download className="h-3 w-3" />
                      <span className="hidden sm:inline">{t('mahjong:log_saved_export')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteSavedGame(game.id)}
                      title={t('mahjong:log_saved_delete')}
                      aria-label={t('mahjong:log_saved_delete')}
                      className="futari-btn-secondary p-1 text-rose-400 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Importer Panel */}
      <div className="futari-panel space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold">
              <FileText className="h-4 w-4 text-emerald-400" />
              <span>{t('mahjong:log_review_title')}</span>
            </h2>
            <p className="text-xs opacity-75">{t('mahjong:log_review_subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.jsonl,.mjlog,.xml,.txt"
              onChange={handleFileUpload}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
            >
              <Upload className="h-3.5 w-3.5" />
              {t('mahjong:log_upload_file')}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleLoadDemoRound(false)}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {t('mahjong:log_load_demo_4p')}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void handleLoadDemoRound(true)}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {t('mahjong:log_load_demo_3p')}
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <textarea
            rows={2}
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            placeholder={t('mahjong:log_paste_placeholder')}
            className={`w-full rounded-lg border p-2 font-mono text-xs outline-none ${
              isLight
                ? 'border-slate-300 bg-white text-slate-900'
                : 'border-white/15 bg-black/30 text-slate-100'
            }`}
          />
          <button
            type="button"
            disabled={loading || !rawInput.trim()}
            onClick={() => void handleImportText(rawInput)}
            className="futari-btn-primary shrink-0 px-4 py-2 text-xs font-bold"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : t('mahjong:log_parse_btn')}
          </button>
        </div>
      </div>

      {/* Replayed Game Workspace */}
      {parsedLog && round && activeSnap && (
        <div className="space-y-4">
          {/* Round Selector & Scrubber Controls */}
          <div className="futari-panel space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {parsedLog.kyokus.map((k, ki) => (
                  <button
                    key={ki}
                    type="button"
                    onClick={() => void loadKyoku(parsedLog, ki)}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-bold transition cursor-pointer ${
                      ki === selectedKyokuIdx
                        ? 'border-emerald-400 bg-emerald-400 text-slate-950'
                        : 'border-white/15 bg-black/20 opacity-80 hover:opacity-100'
                    }`}
                  >
                    {t(WIND_KEYS[k.round_wind])} {k.kyoku_number}
                    {k.honba > 0 ? `-${k.honba}` : ''}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setFogOfWar((v) => !v)}
                  className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold"
                >
                  {fogOfWar ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {t('mahjong:log_fog_of_war')}
                </button>
                <select
                  aria-label={t('mahjong:log_perspective_label')}
                  value={perspectiveSeat % playerCount}
                  onChange={(e) => setPerspectiveSeat(Number(e.target.value))}
                  className={`rounded-lg border px-2 py-1 text-xs font-semibold outline-none ${
                    isLight
                      ? 'border-slate-300 bg-white text-slate-900'
                      : 'border-white/15 bg-black/25'
                  }`}
                >
                  {Array.from({ length: playerCount }, (_, s) => (
                    <option key={s} value={s} className="text-slate-900">
                      {parsedLog.player_names[s]} (
                      {t(WIND_KEYS[seatWindFor(s, round.dealer, playerCount)])})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Turn Scrubber Bar */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={turnIdx <= 0}
                onClick={() => setTurnIdx((i) => Math.max(0, i - 1))}
                className="futari-btn-secondary p-1.5 disabled:opacity-40"
                aria-label={t('common:prev')}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <input
                type="range"
                min={0}
                max={Math.max(0, snapshots.length - 1)}
                value={turnIdx}
                onChange={(e) => setTurnIdx(Number(e.target.value))}
                className="flex-1 accent-emerald-400"
              />
              <button
                type="button"
                disabled={turnIdx >= snapshots.length - 1}
                onClick={() => setTurnIdx((i) => Math.min(snapshots.length - 1, i + 1))}
                className="futari-btn-secondary p-1.5 disabled:opacity-40"
                aria-label={t('common:next')}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <span className="min-w-[8rem] text-right font-mono text-xs font-bold">
                {t('mahjong:log_step_counter', {
                  cur: turnIdx + 1,
                  total: snapshots.length,
                })}
              </span>
            </div>

            {/* Branching & Rollout Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-white/10 px-2 py-1 font-bold">
                  {parsedLog.player_names[activeSnap.actor]}: {activeSnap.actual_action_label}
                </span>
                <span className="opacity-70">
                  {t('mahjong:table4p_live_left', { count: wall136LiveRemaining(round.wall) })}
                </span>
                <div className="flex items-center gap-1">
                  {wall136DoraIndicators(round.wall).map((dt, di) => (
                    <TileView
                      key={di}
                      tile={dt}
                      size="xs"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    checked={reshuffleOnBranch}
                    onChange={(e) => setReshuffleOnBranch(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span>{t('mahjong:log_reshuffle_unseen')}</span>
                </label>
                <button
                  type="button"
                  disabled={rolloutLoading}
                  onClick={() => void handleCompareRollouts()}
                  className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                >
                  {rolloutLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FlaskConical className="h-3.5 w-3.5" />
                  )}
                  {t('mahjong:log_compare_rollouts')}
                </button>
                {onEditInEditor && (
                  <button
                    type="button"
                    onClick={() =>
                      onEditInEditor(
                        activeSnap.round_state,
                        activeSnap.actor,
                        t('mahjong:log_branch_badge', {
                          turn: activeSnap.turn_index + 1,
                          wall: t('mahjong:log_wall_reshuffled'),
                        }),
                      )
                    }
                    className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    {t('mahjong:log_edit_in_editor')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handlePlayOutFromHere()}
                  className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
                >
                  <GitBranch className="h-3.5 w-3.5" />
                  {t('mahjong:log_play_out_here')}
                </button>
              </div>
            </div>
          </div>

          {/* 4-Seat Snapshot (Green Felt) + Always-Mounted Sticky EV Panel */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12 xl:items-start">
            {/* 4-Seat / 3-Seat State Inspector on Signature Felt Table */}
            <div className="futari-table space-y-2.5 rounded-2xl border border-white/15 p-3 sm:p-4 shadow-2xl xl:col-span-7">
              {Array.from({ length: playerCount }, (_, s) => {
                const seatIdx = ((perspectiveSeat % playerCount) + s) % playerCount;
                const st = round.seats[seatIdx];
                const isActor = seatIdx === activeSnap.actor;
                const hideHand = fogOfWar && seatIdx !== perspectiveSeat % playerCount;
                const handTiles = handCountsToTiles(st.hand, st.last_draw);
                return (
                  <div
                    key={seatIdx}
                    className={`rounded-xl border p-2.5 ${
                      isActor
                        ? 'border-emerald-400/75 bg-emerald-500/15 shadow-sm'
                        : 'border-white/12 bg-black/25'
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between text-xs font-bold">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                            seatIdx === round.dealer
                              ? 'bg-rose-500/30 text-rose-100 ring-1 ring-rose-400/40'
                              : 'bg-white/12 text-slate-100'
                          }`}
                        >
                          {t(WIND_KEYS[seatWindFor(seatIdx, round.dealer, playerCount)])}
                        </span>
                        <span className="text-white">{parsedLog.player_names[seatIdx]}</span>
                        {st.riichi_turn != null && (
                          <span className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] text-white">
                            {t('mahjong:ev_riichi_badge')}
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-white">{st.score.toLocaleString()}</span>
                    </div>

                    {/* Hand + Melds + 3P Kita */}
                    <div className="mb-1.5 flex flex-wrap items-center gap-2">
                      {hideHand ? (
                        <span className="text-[11px] italic opacity-60">
                          {t('mahjong:log_hidden_hand', { count: handTiles.length })}
                        </span>
                      ) : (
                        <div
                          className={`flex flex-wrap gap-0.5 ${
                            isActor && showCoach && activeActorAssistByTile.size > 0
                              ? 'gap-y-3 pt-2.5'
                              : ''
                          }`}
                        >
                          {handTiles.map((ht, hi) => {
                            const assist =
                              isActor && showCoach
                                ? activeActorAssistByTile.get(tileKey(ht))
                                : undefined;
                            return (
                              <TileView
                                key={hi}
                                tile={ht}
                                size={isActor ? 'sm' : 'xs'}
                                assistGrade={assist?.grade}
                                assistEvLoss={assist?.evLoss}
                                assistBadgeStyle={settings.assistBadgeStyle}
                                furitenRisk={assist?.furitenRisk}
                                furitenProb={assist?.furitenProb}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            );
                          })}
                        </div>
                      )}
                      {st.melds.map((m, mi) => (
                        <div
                          key={mi}
                          className="flex items-center gap-0.5 rounded border border-white/15 bg-black/25 px-1 py-0.5"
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
                          <span className="me-0.5 text-[9px] font-bold">
                            {t('mahjong:action_kita')}
                          </span>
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

                    {/* River */}
                    <div className="flex flex-wrap gap-0.5">
                      {st.river.map((rt, ri) => (
                        <div
                          key={ri}
                          className={`${rt.was_called ? 'opacity-35' : ''} ${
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
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Unified Always-Mounted Sticky EV + Rollout Side Panel */}
            <div className="futari-panel flex flex-col space-y-3 p-4 xl:col-span-5 xl:sticky xl:top-16 xl:self-start xl:max-h-[calc(100dvh-6.75rem)] xl:min-h-[min(34rem,calc(100dvh-6.75rem))] xl:overflow-hidden">
              {showCoach && rolloutActual && (
                <div className="space-y-2 rounded-xl border border-sky-400/40 bg-sky-500/10 p-3 text-xs">
                  <div className="font-bold">
                    {t('mahjong:log_rollout_title', { trials: rolloutActual.trials })}
                  </div>
                  <div className="flex justify-between">
                    <span>{activeSnap.actual_action_label}</span>
                    <span className="font-mono font-bold">
                      {rolloutActual.avg_point_delta >= 0 ? '+' : ''}
                      {Math.round(rolloutActual.avg_point_delta)} pts ·{' '}
                      {(rolloutActual.win_rate * 100).toFixed(0)}% W /{' '}
                      {(rolloutActual.deal_in_rate * 100).toFixed(0)}% DI
                    </span>
                  </div>
                  {rolloutAlt && (
                    <div
                      className={`flex justify-between border-t pt-1.5 ${
                        isLight ? 'border-slate-300' : 'border-white/10'
                      }`}
                    >
                      <span>{rolloutAlt.label}</span>
                      <span
                        className={`font-mono font-bold ${
                          isLight ? 'text-emerald-700' : 'text-emerald-300'
                        }`}
                      >
                        {rolloutAlt.report.avg_point_delta >= 0 ? '+' : ''}
                        {Math.round(rolloutAlt.report.avg_point_delta)} pts ·{' '}
                        {(rolloutAlt.report.win_rate * 100).toFixed(0)}% W /{' '}
                        {(rolloutAlt.report.deal_in_rate * 100).toFixed(0)}% DI
                      </span>
                    </div>
                  )}
                </div>
              )}

              <TableCoachPanel
                settings={settings}
                coach={coach}
                loading={coachLoading}
                showEvPanel={showCoach}
                onToggleShowEvPanel={() => setShowCoach((v) => !v)}
                onUpdateSettings={onUpdateSettings}
                showInlineSolverOptions
                contextKey={coachContextKey}
                onExplainYaku={handleExplainCoachYaku}
                onToggleOpenEvStats={
                  onUpdateSettings
                    ? () =>
                        onUpdateSettings({ showOpenEvStats: settings.showOpenEvStats === false })
                    : undefined
                }
                actualPlayedTile={
                  activeSnap.kind.kind === 'turn_decision' ? activeSnap.actual_tile : null
                }
                actualActionLabel={activeSnap.actual_action_label}
                seatLabels={parsedLog.player_names}
                isSanma={isSanmaLog}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
