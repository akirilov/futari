/**
 * Full 4-Player Game Log Review & What-If Branching View (`LogReviewView`).
 *
 * Imports MJAI JSONL, Tenhou JSON (`tenhou.net/6` / Mahjong Soul converter exports), and
 * Tenhou `.mjlog` XML files strictly client-side, replays any kyoku turn-by-turn into exact
 * `RoundState4p` snapshots, overlays Futari's 4P Coach (EV + Open EV + Call + Safety + Push/Fold),
 * supports Fog-of-War study, branches directly into `Table4pView` (Original Wall vs Reshuffled),
 * and runs empirical Monte Carlo rollout comparisons via `rolloutLogBranch`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  FlaskConical,
  GitBranch,
  Loader2,
  Play,
  Shield,
  Upload,
} from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import {
  calledMeldToTiles,
  handCountsToTiles,
  kindToMpsz,
  RULES_PRESETS,
  wall136DoraIndicators,
  wall136LiveRemaining,
  type BranchRolloutReport,
  type CalledMeld,
  type Coach4pAnalysis,
  type ParsedGameLog,
  type ParsedKyoku,
  type RoundState4p,
  type TileSafety,
  type TurnSnapshot,
  type Wind,
} from '../engine/types';
import type { AppSettings } from '../storage/db';
import { TileView } from '../components/TileView';

interface LogReviewViewProps {
  settings: AppSettings;
  isActive: boolean;
  externalLog?: { log: ParsedGameLog; nonce: number } | null;
  onBranchToTable: (round: RoundState4p, humanSeat: number, label: string) => void;
  onNotify: (msg: string) => void;
}

const WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

/**
 * Curated deterministic seed for a realistic 4-player HououAnalyticalBot demo round
 * (~12 turns, 52 steps, 1 Riichi, 2 open calls, genuine Dealer Tsumo win).
 */
const DEMO_ROUND_SEED = 1002;

function formatMeldLabel(meld: CalledMeld): string {
  if (meld.kind === 'chi') {
    return `${kindToMpsz(meld.start, false)}${kindToMpsz(meld.start + 1, false)}${kindToMpsz(meld.start + 2, false)}`;
  }
  return kindToMpsz(meld.tile, meld.red_count > 0);
}

function seatWindFor(seat: number, dealer: number): Wind {
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + 4 - dealer) % 4];
}

export const LogReviewView: React.FC<LogReviewViewProps> = ({
  settings,
  isActive,
  externalLog,
  onBranchToTable,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';

  const [rawInput, setRawInput] = useState<string>('');
  const [parsedLog, setParsedLog] = useState<ParsedGameLog | null>(null);
  const [selectedKyokuIdx, setSelectedKyokuIdx] = useState<number>(0);
  const [snapshots, setSnapshots] = useState<TurnSnapshot[]>([]);
  const [turnIdx, setTurnIdx] = useState<number>(0);
  const [perspectiveSeat, setPerspectiveSeat] = useState<number>(0);
  const [fogOfWar, setFogOfWar] = useState<boolean>(false);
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

  // Load external log passed from 4P Self-Play tab
  useEffect(() => {
    if (!externalLog || externalLog.nonce === lastExtNonceRef.current) return;
    lastExtNonceRef.current = externalLog.nonce;
    setParsedLog(externalLog.log);
    void loadKyoku(externalLog.log, 0);
  }, [externalLog, loadKyoku]);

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

  const handleLoadDemoRound = async () => {
    setLoading(true);
    try {
      const demoRules = { ...RULES_PRESETS.mahjong_soul, sanma: false, mode: 'normal' as const };
      const res = await engine.simulate4pChunk({
        rules: demoRules,
        mode: 'rounds',
        count: 1,
        bot_kind: 'houou_analytical',
        base_seed: DEMO_ROUND_SEED,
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

  // Keyboard arrow scrubbing
  useEffect(() => {
    if (!isActive || snapshots.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        setTurnIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        setTurnIdx((i) => Math.min(snapshots.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, snapshots.length]);

  // Run 4P Coach at active snapshot
  useEffect(() => {
    if (!isActive || !activeSnap) {
      setCoach(null);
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
        max_cache_states: 12_000,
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
  }, [activeSnap, engine, isActive]);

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

  return (
    <div className="space-y-4">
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
              onClick={() => void handleLoadDemoRound()}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {t('mahjong:log_load_demo')}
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
                  value={perspectiveSeat}
                  onChange={(e) => setPerspectiveSeat(Number(e.target.value))}
                  className={`rounded-lg border px-2 py-1 text-xs font-semibold outline-none ${
                    isLight
                      ? 'border-slate-300 bg-white text-slate-900'
                      : 'border-white/15 bg-black/25'
                  }`}
                >
                  {[0, 1, 2, 3].map((s) => (
                    <option key={s} value={s} className="text-slate-900">
                      {parsedLog.player_names[s]} ({t(WIND_KEYS[seatWindFor(s, round.dealer)])})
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

          {/* 4-Seat Snapshot + Coach Analysis */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            {/* 4-Seat State Inspector */}
            <div className="futari-panel space-y-2.5 p-4 xl:col-span-7">
              {[0, 1, 2, 3].map((s) => {
                const seatIdx = (perspectiveSeat + s) % 4;
                const st = round.seats[seatIdx];
                const isActor = seatIdx === activeSnap.actor;
                const hideHand = fogOfWar && seatIdx !== perspectiveSeat;
                const handTiles = handCountsToTiles(st.hand, st.last_draw);
                return (
                  <div
                    key={seatIdx}
                    className={`rounded-xl border p-2.5 ${
                      isActor
                        ? isLight
                          ? 'border-emerald-600/60 bg-emerald-50/70'
                          : 'border-emerald-400/55 bg-emerald-500/10'
                        : isLight
                          ? 'border-slate-300/75 bg-white/70'
                          : 'border-white/10 bg-black/20'
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between text-xs font-bold">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            isLight ? 'bg-slate-200 text-slate-800' : 'bg-white/10'
                          }`}
                        >
                          {t(WIND_KEYS[seatWindFor(seatIdx, round.dealer)])}
                        </span>
                        <span>{parsedLog.player_names[seatIdx]}</span>
                        {st.riichi_turn != null && (
                          <span className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] text-white">
                            {t('mahjong:ev_riichi_badge')}
                          </span>
                        )}
                      </div>
                      <span className="font-mono">{st.score.toLocaleString()}</span>
                    </div>

                    {/* Hand + Melds */}
                    <div className="mb-1.5 flex flex-wrap items-center gap-2">
                      {hideHand ? (
                        <span className="text-[11px] italic opacity-55">
                          {t('mahjong:log_hidden_hand', { count: handTiles.length })}
                        </span>
                      ) : (
                        <div className="flex flex-wrap gap-0.5">
                          {handTiles.map((ht, hi) => (
                            <TileView
                              key={hi}
                              tile={ht}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                          ))}
                        </div>
                      )}
                      {st.melds.map((m, mi) => (
                        <div
                          key={mi}
                          className="flex items-center gap-0.5 rounded border border-white/15 bg-black/20 px-1 py-0.5"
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

            {/* Coach & Rollout Comparison Side Panel */}
            <div className="futari-panel space-y-3 p-4 xl:col-span-5">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-sm font-bold">
                  <Shield className="h-4 w-4 text-teal-400" />
                  <span>{t('mahjong:table4p_coach_title')}</span>
                  {coachLoading && <Loader2 className="h-3.5 w-3.5 animate-spin opacity-65" />}
                </h3>
              </div>

              {rolloutActual && (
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

              {coach?.push_fold &&
                coach.threats.some((th) => th.is_riichi || th.tenpai_prob >= 0.45) && (
                  <div className="rounded-xl border border-amber-400/40 bg-amber-500/10 p-3 text-xs">
                    <div className="flex justify-between font-black uppercase">
                      <span>
                        {coach.push_fold.verdict === 'push'
                          ? t('mahjong:verdict_push')
                          : coach.push_fold.verdict === 'fold'
                            ? t('mahjong:verdict_fold')
                            : t('mahjong:verdict_borderline')}
                      </span>
                      <span className="font-mono">
                        {coach.push_fold.ev_diff >= 0 ? '+' : ''}
                        {Math.round(coach.push_fold.ev_diff)} EV
                      </span>
                    </div>
                  </div>
                )}

              {coach?.call_decision && (
                <div className="space-y-1.5 rounded-xl border border-amber-400/40 bg-amber-500/10 p-3 text-xs">
                  <div className="flex items-center justify-between font-bold">
                    <span>{t('mahjong:coach_call_judgment')}</span>
                    <span
                      className={
                        coach.call_decision.recommend_call
                          ? isLight
                            ? 'text-emerald-700'
                            : 'text-emerald-400'
                          : isLight
                            ? 'text-amber-800'
                            : 'text-amber-300'
                      }
                    >
                      {coach.call_decision.recommend_call
                        ? t('mahjong:coach_recommend_call')
                        : t('mahjong:coach_recommend_pass')}
                    </span>
                  </div>
                  <div className="flex justify-between text-[11px] opacity-85">
                    <span>{t('mahjong:action_pass')}</span>
                    <span className="font-mono font-bold">
                      {Math.round(coach.call_decision.pass_ev).toLocaleString()} pts (
                      {(coach.call_decision.pass_win_prob * 100).toFixed(1)}%)
                    </span>
                  </div>
                  {coach.call_decision.options.slice(0, 5).map((opt, oi) => (
                    <div
                      key={oi}
                      className={`flex items-center justify-between border-t pt-1 text-[11px] ${
                        isLight ? 'border-slate-300' : 'border-white/10'
                      }`}
                    >
                      <span>
                        {opt.meld.kind.toUpperCase()} {formatMeldLabel(opt.meld)}
                        {opt.discard
                          ? ` → ${kindToMpsz(opt.discard.kind, opt.discard.is_red)}`
                          : ''}
                      </span>
                      <span
                        className={`font-mono font-bold ${
                          opt.ev_diff_vs_pass > 0
                            ? isLight
                              ? 'text-emerald-700'
                              : 'text-emerald-400'
                            : isLight
                              ? 'text-rose-700'
                              : 'text-rose-300'
                        }`}
                      >
                        {Math.round(opt.net_ev).toLocaleString()} (
                        {opt.ev_diff_vs_pass >= 0 ? '+' : ''}
                        {Math.round(opt.ev_diff_vs_pass)})
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {(coach?.discard_analysis || (coach && coach.open_discards.length > 0)) &&
                (() => {
                  const safetyMap = new Map<number, TileSafety>();
                  for (const s of coach.tile_safeties) {
                    safetyMap.set(s.tile_kind, s);
                  }
                  return (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs tabular-nums">
                        <thead>
                          <tr className="border-b border-[var(--border-subtle)] text-[11px] opacity-70">
                            <th className="py-1 pe-2">{t('mahjong:col_discard')}</th>
                            <th className="py-1 pe-2 text-right">{t('mahjong:col_ev_open')}</th>
                            <th className="py-1 pe-2 text-right">{t('mahjong:col_win_prob')}</th>
                            <th className="py-1 pe-2 text-right">{t('mahjong:col_deal_in')}</th>
                            <th className="py-1">{t('mahjong:col_safety_reason')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subtle)]">
                          {coach.discard_analysis
                            ? coach.discard_analysis.candidates.slice(0, 8).map((c, ci) => {
                                const s = safetyMap.get(c.discard.kind);
                                return (
                                  <tr
                                    key={ci}
                                    className={
                                      activeSnap.actual_tile &&
                                      c.discard.kind === activeSnap.actual_tile.kind
                                        ? 'bg-sky-500/15'
                                        : ''
                                    }
                                  >
                                    <td className="py-1 pe-2">
                                      <TileView
                                        tile={c.discard}
                                        size="xs"
                                        theme={settings.theme}
                                        tileSet={settings.tileSet}
                                        indicesMode={settings.tileIndices}
                                        colorblindMarkers={settings.colorblindMarkers}
                                      />
                                    </td>
                                    <td className="py-1 pe-2 text-right font-semibold">
                                      {c.ev_computed
                                        ? Math.round(c.expected_score).toLocaleString()
                                        : `S${c.shanten}`}
                                      {c.open_ev_computed && (
                                        <span className="ms-1 text-[10px] opacity-65">
                                          ({Math.round(c.open_expected_score ?? 0).toLocaleString()}
                                          )
                                        </span>
                                      )}
                                    </td>
                                    <td className="py-1 pe-2 text-right">
                                      {c.ev_computed ? `${(c.win_prob * 100).toFixed(1)}%` : '—'}
                                    </td>
                                    <td className="py-1 pe-2 text-right font-semibold">
                                      {s ? `${(s.deal_in_prob * 100).toFixed(1)}%` : '—'}
                                    </td>
                                    <td className="py-1 text-[10px] opacity-75">
                                      {s?.reasons[0] ?? '—'}
                                    </td>
                                  </tr>
                                );
                              })
                            : coach.open_discards.slice(0, 8).map((row, ri) => {
                                const s = safetyMap.get(row.discard.kind);
                                return (
                                  <tr
                                    key={ri}
                                    className={
                                      activeSnap.actual_tile &&
                                      row.discard.kind === activeSnap.actual_tile.kind
                                        ? 'bg-sky-500/15'
                                        : ''
                                    }
                                  >
                                    <td className="py-1 pe-2">
                                      <TileView
                                        tile={row.discard}
                                        size="xs"
                                        theme={settings.theme}
                                        tileSet={settings.tileSet}
                                        indicesMode={settings.tileIndices}
                                        colorblindMarkers={settings.colorblindMarkers}
                                      />
                                    </td>
                                    <td className="py-1 pe-2 text-right font-semibold">
                                      {row.ev_computed
                                        ? Math.round(row.expected_score).toLocaleString()
                                        : `S${row.shanten}`}
                                    </td>
                                    <td className="py-1 pe-2 text-right">
                                      {row.ev_computed
                                        ? `${(row.win_prob * 100).toFixed(1)}%`
                                        : '—'}
                                    </td>
                                    <td className="py-1 pe-2 text-right font-semibold">
                                      {s ? `${(s.deal_in_prob * 100).toFixed(1)}%` : '—'}
                                    </td>
                                    <td className="py-1 text-[10px] opacity-75">
                                      {s?.reasons[0] ?? '—'}
                                    </td>
                                  </tr>
                                );
                              })}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
