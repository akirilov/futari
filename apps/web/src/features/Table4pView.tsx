/**
 * Interactive 4-Player Riichi Mahjong Table (`Table4pView`) supporting live East-only / Hanchan
 * matches against `HououAnalyticalBot` or `FastBot`, plus branched what-if playouts launched
 * from `LogReviewView`.
 *
 * Includes a toggleable 4P Coach Panel powered by `get4pCoachAnalysis` (Phase 1 EV + Open EV +
 * Call Judgment + Phase 2 Bayesian Safety & Push/Fold).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  Eye,
  EyeOff,
  FastForward,
  GitBranch,
  Loader2,
  RefreshCw,
  Shield,
  Swords,
  Trophy,
} from 'lucide-react';
import { getEngine, isAnalysisCancelledError } from '../engine/adapter';
import {
  calledMeldToTiles,
  handCountsToTiles,
  kindToMpsz,
  tileKey,
  wall136DoraIndicators,
  wall136LiveRemaining,
  type BotKind,
  type CallAction4p,
  type CalledMeld,
  type Coach4pAnalysis,
  type Match4pStepOutput,
  type MatchLength,
  type MatchState4p,
  type RoundState4p,
  type SeatState4p,
  type TileSafety,
  type TurnAction4p,
  type Wind,
} from '../engine/types';
import type { AppSettings } from '../storage/db';
import { TileView } from '../components/TileView';

export interface BranchedRoundLaunch {
  round: RoundState4p;
  humanSeat: number;
  label: string;
  nonce: number;
}

interface Table4pViewProps {
  settings: AppSettings;
  isActive: boolean;
  branchedLaunch: BranchedRoundLaunch | null;
  onClearBranchedLaunch: () => void;
  onNotify: (msg: string) => void;
}

const WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

function seatWindFor(seat: number, dealer: number): Wind {
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + 4 - dealer) % 4];
}

function safetyBadgeStyle(safety: TileSafety, isLight: boolean): string {
  if (safety.category === 'genbutsu' || safety.deal_in_prob <= 0.0005) {
    return isLight
      ? 'bg-emerald-100 text-emerald-900 border-emerald-500/50'
      : 'bg-emerald-500/25 text-emerald-200 border-emerald-400/50';
  }
  if (safety.category === 'very_safe' || safety.category === 'safe') {
    return isLight
      ? 'bg-teal-100 text-teal-900 border-teal-500/40'
      : 'bg-teal-500/20 text-teal-200 border-teal-400/40';
  }
  if (safety.category === 'moderate') {
    return isLight
      ? 'bg-amber-100 text-amber-900 border-amber-500/50'
      : 'bg-amber-500/20 text-amber-200 border-amber-400/50';
  }
  return isLight
    ? 'bg-rose-100 text-rose-900 border-rose-500/50'
    : 'bg-rose-500/25 text-rose-200 border-rose-400/50';
}

function formatMeldLabel(meld: CalledMeld): string {
  if (meld.kind === 'chi') {
    return `${kindToMpsz(meld.start, false)}${kindToMpsz(meld.start + 1, false)}${kindToMpsz(meld.start + 2, false)}`;
  }
  return kindToMpsz(meld.tile, meld.red_count > 0);
}

export const Table4pView: React.FC<Table4pViewProps> = ({
  settings,
  isActive,
  branchedLaunch,
  onClearBranchedLaunch,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';

  const [matchLength, setMatchLength] = useState<MatchLength>('east_only');
  const [botKind, setBotKind] = useState<BotKind>('houou_analytical');
  const [humanSeat, setHumanSeat] = useState<number>(0);
  const [branchLabel, setBranchLabel] = useState<string | null>(null);

  const [stepData, setStepData] = useState<Match4pStepOutput | null>(null);
  const [riichiArmed, setRiichiArmed] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [showCoach, setShowCoach] = useState<boolean>(true);
  const [coach, setCoach] = useState<Coach4pAnalysis | null>(null);
  const [coachLoading, setCoachLoading] = useState<boolean>(false);

  const botTimerRef = useRef<number | null>(null);
  const lastBranchNonceRef = useRef<number>(0);
  const coachReqIdRef = useRef<number>(0);

  const startFreshMatch = useCallback(
    async (len = matchLength) => {
      setBusy(true);
      setRiichiArmed(false);
      setBranchLabel(null);
      onClearBranchedLaunch();
      try {
        const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
        const out = await engine.start4pMatch({
          length: len,
          rules: { ...settings.rules, sanma: false, mode: 'normal' },
          seed,
          human_seat: 0,
        });
        setHumanSeat(0);
        setStepData(out);
      } catch (err) {
        onNotify(String(err));
      } finally {
        setBusy(false);
      }
    },
    [engine, matchLength, onClearBranchedLaunch, onNotify, settings.rules],
  );

  // Boot initial match on first visit
  useEffect(() => {
    if (isActive && !stepData && !branchedLaunch) {
      void startFreshMatch(matchLength);
    }
  }, [branchedLaunch, isActive, matchLength, startFreshMatch, stepData]);

  // Accept branched round launched from LogReviewView
  useEffect(() => {
    if (!branchedLaunch || branchedLaunch.nonce === lastBranchNonceRef.current) return;
    lastBranchNonceRef.current = branchedLaunch.nonce;
    const hs = branchedLaunch.humanSeat % 4;
    const ms: MatchState4p = {
      length: 'east_only',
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
    setBranchLabel(branchedLaunch.label);
    setRiichiArmed(false);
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
  }, [botKind, branchedLaunch, engine, onNotify]);

  const matchState = stepData?.match_state ?? null;
  const round = matchState?.round ?? null;
  const phase = round?.phase ?? null;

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
  }, [botKind, busy, engine, humanSeat, matchState, needsBotStep, onNotify]);

  // Run 4P Coach whenever it is the human's decision (turn or call window)
  useEffect(() => {
    if (!isActive || !showCoach || !round || (!isHumanTurn && !isHumanCallWindow)) {
      if (!showCoach) setCoach(null);
      return;
    }
    const reqId = ++coachReqIdRef.current;
    setCoachLoading(true);
    void engine
      .get4pCoachAnalysis({
        round,
        seat: humanSeat,
        max_cache_states: 12_000,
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
  }, [engine, humanSeat, isActive, isHumanCallWindow, isHumanTurn, round, showCoach]);

  const handleTurnAction = async (action: TurnAction4p) => {
    if (!matchState || busy) return;
    setBusy(true);
    setRiichiArmed(false);
    try {
      const out = await engine.apply4pTurnAction({
        match_state: matchState,
        seat: humanSeat,
        action,
        human_seat: humanSeat,
      });
      setStepData(out);
    } catch (err) {
      onNotify(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCallAction = async (action: CallAction4p) => {
    if (!matchState || busy) return;
    setBusy(true);
    try {
      const out = await engine.resolve4pCalls({
        match_state: matchState,
        human_seat: humanSeat,
        human_action: action,
        bot_kind: botKind,
      });
      setStepData(out);
    } catch (err) {
      onNotify(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceRound = async () => {
    if (!matchState || busy) return;
    setBusy(true);
    try {
      const res = await engine.advance4pMatchRound({
        match_state: matchState,
        human_seat: humanSeat,
      });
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
  };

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

  const legalTurnActions = useMemo(
    () => stepData?.legal_turn_actions ?? [],
    [stepData?.legal_turn_actions],
  );
  const legalCallActions = stepData?.legal_call_actions ?? [];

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
  const canKyuushu = legalTurnActions.some((a) => a.action === 'kyuushu_kyuuhai');
  const ankanActions = legalTurnActions.filter(
    (a): a is Extract<TurnAction4p, { action: 'ankan' }> => a.action === 'ankan',
  );
  const kakanActions = legalTurnActions.filter(
    (a): a is Extract<TurnAction4p, { action: 'kakan' }> => a.action === 'kakan',
  );

  const renderOpponentSeat = (seatIdx: number, positionLabel: string) => {
    if (!round) return null;
    const st: SeatState4p = round.seats[seatIdx];
    const wind = seatWindFor(seatIdx, round.dealer);
    const isActiveSeat =
      (phase?.phase === 'awaiting_turn_action' && phase.seat === seatIdx) ||
      (phase?.phase === 'awaiting_calls' && phase.discarder === seatIdx);
    const threat = coach?.threats.find((th) => th.seat === seatIdx);

    return (
      <div
        className={`rounded-xl border p-2.5 transition ${
          isActiveSeat
            ? isLight
              ? 'border-emerald-600/60 bg-emerald-50/70'
              : 'border-emerald-400/60 bg-emerald-500/10'
            : isLight
              ? 'border-slate-300/80 bg-white/70'
              : 'border-white/10 bg-black/20'
        }`}
      >
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1 text-xs">
          <div className="flex items-center gap-1.5 font-bold">
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                seatIdx === round.dealer
                  ? isLight
                    ? 'border border-rose-500/40 bg-rose-100 text-rose-800'
                    : 'bg-rose-500/25 text-rose-200'
                  : isLight
                    ? 'bg-slate-200 text-slate-800'
                    : 'bg-white/10 text-slate-200'
              }`}
            >
              {t(WIND_KEYS[wind])}
            </span>
            <span className="opacity-80">{positionLabel}</span>
            {st.riichi_turn != null && (
              <span className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-black text-white">
                {t('mahjong:ev_riichi_badge')}
              </span>
            )}
          </div>
          <div className="font-mono text-xs font-extrabold tabular-nums">
            {st.score.toLocaleString()}
          </div>
        </div>

        {/* Threat summary chip when Coach is visible */}
        {showCoach && threat && (threat.is_riichi || threat.open_melds_count > 0) && (
          <div className="mb-1.5 flex flex-wrap gap-1 text-[10px]">
            <span
              className={`rounded border px-1.5 py-0.5 font-semibold ${
                threat.is_riichi
                  ? isLight
                    ? 'border-rose-500/40 bg-rose-100 text-rose-900'
                    : 'border-rose-400/40 bg-rose-500/20 text-rose-200'
                  : isLight
                    ? 'border-amber-500/40 bg-amber-100 text-amber-900'
                    : 'border-amber-400/40 bg-amber-500/20 text-amber-200'
              }`}
            >
              {t('mahjong:table4p_threat_tenpai', {
                pct: Math.round(threat.tenpai_prob * 100),
                cost: Math.round(threat.expected_win_cost).toLocaleString(),
              })}
            </span>
            {threat.is_riichi && (
              <span className="rounded border border-white/15 bg-black/20 px-1.5 py-0.5 opacity-80">
                {t('mahjong:table4p_suji_left', {
                  live: Math.round(threat.live_suji_count),
                  total: threat.total_suji_count,
                })}
              </span>
            )}
          </div>
        )}

        {/* Opponent Called Melds */}
        {st.melds.length > 0 && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            {st.melds.map((m, mi) => (
              <div
                key={mi}
                className="flex items-center gap-0.5 rounded border border-white/10 bg-black/15 px-1 py-0.5"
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
        )}

        {/* Opponent River */}
        <div className="flex flex-wrap gap-0.5">
          {st.river.length === 0 ? (
            <span className="text-[11px] opacity-40">—</span>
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
  const doraTiles = round ? wall136DoraIndicators(round.wall) : [];
  const liveRemaining = round ? wall136LiveRemaining(round.wall) : 0;

  return (
    <div className="space-y-4">
      {/* Top 4P Toolbar */}
      <div className="futari-panel flex flex-wrap items-center justify-between gap-2 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-sm font-bold">
            <Swords className="h-4 w-4 text-emerald-400" />
            <span>{t('mahjong:table4p_title')}</span>
          </div>

          {/* East Only / Hanchan */}
          <div
            className={`inline-flex rounded-lg border p-0.5 text-xs ${
              isLight ? 'border-slate-300 bg-slate-100' : 'border-white/15 bg-black/20'
            }`}
          >
            {(['east_only', 'hanchan'] as MatchLength[]).map((len) => (
              <button
                key={len}
                type="button"
                onClick={() => {
                  setMatchLength(len);
                  void startFreshMatch(len);
                }}
                className={`rounded-md px-2 py-1 font-bold transition cursor-pointer ${
                  matchLength === len
                    ? 'bg-emerald-400 text-slate-950'
                    : 'opacity-75 hover:opacity-100'
                }`}
              >
                {len === 'east_only'
                  ? t('mahjong:table4p_east_only')
                  : t('mahjong:table4p_hanchan')}
              </button>
            ))}
          </div>

          {/* Bot Selector */}
          <div
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs ${
              isLight ? 'border-slate-300 bg-slate-100' : 'border-white/15 bg-black/20'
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
            onClick={() => setShowCoach((v) => !v)}
            className="futari-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold"
          >
            {showCoach ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {showCoach ? t('mahjong:table4p_hide_coach') : t('mahjong:table4p_show_coach')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void startFreshMatch(matchLength)}
            className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
            {t('mahjong:table4p_new_match')}
          </button>
        </div>
      </div>

      {/* Main 4P Layout: Table (left) + Coach Panel (right) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* 4-Seat Table */}
        <div
          className={`futari-panel space-y-3 p-4 ${showCoach ? 'xl:col-span-7' : 'xl:col-span-12'}`}
        >
          {!round ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm opacity-75">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t('common:loading')}</span>
            </div>
          ) : (
            <>
              {/* Top Seat (Toimen) */}
              <div className="mx-auto max-w-xl">
                {renderOpponentSeat((humanSeat + 2) % 4, t('mahjong:seat_toimen'))}
              </div>

              {/* Middle Row: Kamicha | Center Compass | Shimocha */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>{renderOpponentSeat((humanSeat + 3) % 4, t('mahjong:seat_kamicha'))}</div>

                {/* Center Compass */}
                <div
                  className={`flex flex-col items-center justify-center gap-2 rounded-xl border p-3 text-center ${
                    isLight
                      ? 'border-emerald-700/25 bg-emerald-50/70'
                      : 'border-emerald-400/25 bg-black/35'
                  }`}
                >
                  <div className="text-base font-black tracking-wide">
                    {t(WIND_KEYS[round.round_wind])} {round.kyoku + 1}
                    {round.honba > 0 && (
                      <span className="ms-1.5 text-xs font-semibold opacity-80">
                        · {t('mahjong:table4p_honba', { count: round.honba })}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 text-xs opacity-85">
                    <span>{t('mahjong:table4p_live_left', { count: liveRemaining })}</span>
                    <span>·</span>
                    <span>
                      {t('mahjong:table4p_riichi_sticks', { count: round.riichi_sticks })}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="me-1 text-[10px] font-bold uppercase opacity-70">
                      {t('mahjong:dora_indicator_short')}
                    </span>
                    {doraTiles.map((dt, di) => (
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

                <div>{renderOpponentSeat((humanSeat + 1) % 4, t('mahjong:seat_shimocha'))}</div>
              </div>

              {/* Round Over Banner */}
              {phase?.phase === 'round_over' && phase.outcome && (
                <div
                  className={`rounded-xl border p-3.5 ${
                    isLight
                      ? 'border-amber-500/50 bg-amber-50'
                      : 'border-amber-400/45 bg-amber-500/15'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-sm font-black">
                        <Trophy className="h-4 w-4 text-amber-500" />
                        {phase.outcome.type === 'tsumo' &&
                          t('mahjong:table4p_outcome_tsumo', {
                            seat: t(WIND_KEYS[seatWindFor(phase.outcome.winner, round.dealer)]),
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
                              className={`rounded border px-1.5 py-0.5 font-semibold ${
                                isLight
                                  ? 'border-amber-600/35 bg-white text-slate-800'
                                  : 'border-white/15 bg-black/25 text-slate-100'
                              }`}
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
                              {t(WIND_KEYS[seatWindFor(w.seat, round.dealer)])} (
                              {w.score.points.toLocaleString()}):
                            </span>
                            {w.score.yaku.map((y, yi) => (
                              <span
                                key={yi}
                                className={`rounded border px-1.5 py-0.5 font-semibold ${
                                  isLight
                                    ? 'border-amber-600/35 bg-white text-slate-800'
                                    : 'border-white/15 bg-black/25 text-slate-100'
                                }`}
                              >
                                {t(`yaku:${y.yaku}`, { defaultValue: y.yaku })} ({y.han})
                              </span>
                            ))}
                          </div>
                        ))}
                      {'point_deltas' in phase.outcome && (
                        <div className="flex flex-wrap gap-3 text-xs font-mono">
                          {phase.outcome.point_deltas.map((d, sIdx) => (
                            <span
                              key={sIdx}
                              className={
                                d > 0
                                  ? isLight
                                    ? 'font-bold text-emerald-700'
                                    : 'font-bold text-emerald-400'
                                  : d < 0
                                    ? isLight
                                      ? 'font-bold text-rose-700'
                                      : 'font-bold text-rose-400'
                                    : 'opacity-70'
                              }
                            >
                              {t(WIND_KEYS[seatWindFor(sIdx, round.dealer)])}:{' '}
                              {d >= 0 ? `+${d.toLocaleString()}` : d.toLocaleString()}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {matchState?.match_over ? (
                      <button
                        type="button"
                        onClick={() => void startFreshMatch(matchLength)}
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
              )}

              {/* Human Player Area (River + Action Bar + Closed Hand & Melds) */}
              {humanSeatState && (
                <div
                  className={`rounded-xl border p-3 ${
                    isHumanTurn || isHumanCallWindow
                      ? isLight
                        ? 'border-emerald-600/60 bg-emerald-50/50'
                        : 'border-emerald-400/55 bg-emerald-500/10'
                      : isLight
                        ? 'border-slate-300/80 bg-white/70'
                        : 'border-white/15 bg-black/25'
                  }`}
                >
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 font-bold">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-black ${
                          humanSeat === round.dealer
                            ? isLight
                              ? 'border border-rose-500/40 bg-rose-100 text-rose-800'
                              : 'bg-rose-500/25 text-rose-200'
                            : isLight
                              ? 'bg-slate-200 text-slate-800'
                              : 'bg-white/10 text-slate-200'
                        }`}
                      >
                        {t(WIND_KEYS[seatWindFor(humanSeat, round.dealer)])}
                      </span>
                      <span>{t('mahjong:table4p_you')}</span>
                      {humanSeatState.riichi_turn != null && (
                        <span className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-black text-white">
                          {t('mahjong:ev_riichi_badge')}
                        </span>
                      )}
                      {humanSeatState.riichi_furiten || humanSeatState.temporary_furiten ? (
                        <span className="rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                          {t('mahjong:furiten_badge')}
                        </span>
                      ) : null}
                    </div>
                    <div className="font-mono text-sm font-extrabold tabular-nums">
                      {humanSeatState.score.toLocaleString()} pts
                    </div>
                  </div>

                  {/* Human River */}
                  <div className="mb-3 flex flex-wrap gap-0.5">
                    {humanSeatState.river.map((rt, ri) => (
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

                  {/* Call Prompt Bar */}
                  {isHumanCallWindow && phase?.phase === 'awaiting_calls' && (
                    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-400/50 bg-amber-500/15 p-2.5">
                      <div className="flex items-center gap-1.5 text-xs font-bold">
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
                          className="futari-btn-secondary px-3 py-1.5 text-xs font-bold"
                        >
                          {t('mahjong:action_pass')}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Turn Action Buttons */}
                  {isHumanTurn && (
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                      {canTsumo && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction({ action: 'tsumo' })}
                          className="rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-black text-white shadow hover:bg-rose-400 cursor-pointer"
                        >
                          {t('mahjong:btn_tsumo')}
                        </button>
                      )}
                      {riichiLegalTileKeys.size > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setRiichiArmed((v) => !v)}
                          className={`rounded-lg border px-3 py-1.5 text-xs font-black transition cursor-pointer ${
                            riichiArmed
                              ? 'border-rose-500 bg-rose-600 text-white'
                              : isLight
                                ? 'border-rose-600/50 bg-rose-100 text-rose-900 hover:bg-rose-200'
                                : 'border-rose-400/50 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
                          }`}
                        >
                          {riichiArmed ? t('mahjong:btn_riichi_armed') : t('mahjong:btn_riichi')}
                        </button>
                      )}
                      {ankanActions.map((ak) => (
                        <button
                          key={`ankan-${ak.kind}`}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction(ak)}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-bold cursor-pointer ${
                            isLight
                              ? 'border-violet-600/45 bg-violet-100 text-violet-900 hover:bg-violet-200'
                              : 'border-violet-400/50 bg-violet-500/20 text-violet-200 hover:bg-violet-500/30'
                          }`}
                        >
                          {t('mahjong:ankan_badge')} {kindToMpsz(ak.kind, false)}
                        </button>
                      ))}
                      {kakanActions.map((kk) => (
                        <button
                          key={`kakan-${kk.kind}`}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction(kk)}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-bold cursor-pointer ${
                            isLight
                              ? 'border-violet-600/45 bg-violet-100 text-violet-900 hover:bg-violet-200'
                              : 'border-violet-400/50 bg-violet-500/20 text-violet-200 hover:bg-violet-500/30'
                          }`}
                        >
                          {t('mahjong:action_kakan')} {kindToMpsz(kk.kind, false)}
                        </button>
                      ))}
                      {canKyuushu && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTurnAction({ action: 'kyuushu_kyuuhai' })}
                          className="futari-btn-secondary px-2.5 py-1.5 text-xs font-bold"
                        >
                          {t('mahjong:action_kyuushu')}
                        </button>
                      )}
                    </div>
                  )}

                  {/* Human Closed Hand + Called Melds */}
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="flex flex-wrap items-end gap-1">
                      {humanTiles.map((tile, idx) => {
                        const tk = tileKey(tile);
                        const isLastDrawn =
                          Boolean(humanSeatState.last_draw) && idx === humanTiles.length - 1;
                        const canClick =
                          isHumanTurn &&
                          (riichiArmed
                            ? riichiLegalTileKeys.has(tk)
                            : normalDiscardTileKeys.has(tk));
                        const safety = safetyByKind.get(tile.kind);
                        return (
                          <div
                            key={`${tk}-${idx}`}
                            className={`flex flex-col items-center gap-0.5 ${isLastDrawn ? 'ms-2' : ''}`}
                          >
                            {showCoach && hasActiveThreat && safety && (
                              <span
                                title={safety.reasons.join(' · ')}
                                className={`rounded border px-1 py-0.5 text-[9px] font-black leading-none tabular-nums ${safetyBadgeStyle(
                                  safety,
                                  isLight,
                                )}`}
                              >
                                {safety.deal_in_prob <= 0.0005
                                  ? '0%'
                                  : `${(safety.deal_in_prob * 100).toFixed(0)}%`}
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={!canClick || busy}
                              onClick={() =>
                                void handleTurnAction({
                                  action: 'discard',
                                  tile,
                                  declare_riichi: riichiArmed,
                                })
                              }
                              className={`transition ${
                                canClick
                                  ? 'cursor-pointer hover:-translate-y-1.5'
                                  : 'cursor-default opacity-65'
                              }`}
                            >
                              <TileView
                                tile={tile}
                                size="md"
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Human Called Melds */}
                    {humanSeatState.melds.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2">
                        {humanSeatState.melds.map((m, mi) => (
                          <div
                            key={mi}
                            className="flex items-center gap-0.5 rounded border border-white/15 bg-black/20 p-1"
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
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 4P Coach Side Panel */}
        {showCoach && (
          <div className="futari-panel flex flex-col gap-3 p-4 xl:col-span-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-bold">
                <Shield className="h-4 w-4 text-teal-400" />
                <span>{t('mahjong:table4p_coach_title')}</span>
                {coachLoading && <Loader2 className="h-3.5 w-3.5 animate-spin opacity-65" />}
              </h3>
              {coach && (
                <span className="rounded bg-white/10 px-2 py-0.5 text-[11px] font-bold">
                  {coach.shanten <= 0
                    ? t('mahjong:shanten_tenpai')
                    : t('mahjong:shanten_n', { n: coach.shanten })}
                </span>
              )}
            </div>

            {!coach ? (
              <p className="text-xs opacity-65">{t('mahjong:table4p_coach_waiting')}</p>
            ) : (
              <>
                {/* Push / Fold Verdict Banner */}
                {coach.push_fold && hasActiveThreat && (
                  <div
                    className={`rounded-xl border p-3 text-xs ${
                      coach.push_fold.verdict === 'push'
                        ? isLight
                          ? 'border-emerald-600/50 bg-emerald-50'
                          : 'border-emerald-400/50 bg-emerald-500/15'
                        : coach.push_fold.verdict === 'fold'
                          ? isLight
                            ? 'border-rose-600/50 bg-rose-50'
                            : 'border-rose-400/50 bg-rose-500/15'
                          : isLight
                            ? 'border-amber-600/50 bg-amber-50'
                            : 'border-amber-400/50 bg-amber-500/15'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-black uppercase">
                        {coach.push_fold.verdict === 'push'
                          ? t('mahjong:verdict_push')
                          : coach.push_fold.verdict === 'fold'
                            ? t('mahjong:verdict_fold')
                            : t('mahjong:verdict_borderline')}
                      </span>
                      <span className="font-mono font-bold">
                        {coach.push_fold.ev_diff >= 0
                          ? `+${Math.round(coach.push_fold.ev_diff).toLocaleString()}`
                          : Math.round(coach.push_fold.ev_diff).toLocaleString()}{' '}
                        EV
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] opacity-85">
                      <span>
                        {t('mahjong:coach_best_push', {
                          tile: kindToMpsz(coach.push_fold.best_push_discard, false),
                          ev: Math.round(coach.push_fold.best_push_ev).toLocaleString(),
                        })}
                      </span>
                      <span>
                        {t('mahjong:coach_best_fold', {
                          tile: kindToMpsz(coach.push_fold.best_fold_discard, false),
                          ev: Math.round(coach.push_fold.best_fold_ev).toLocaleString(),
                        })}
                      </span>
                    </div>
                  </div>
                )}

                {/* Call vs. Pass EV Comparison */}
                {coach.call_decision && (
                  <div className="space-y-1.5 rounded-xl border border-amber-400/40 bg-amber-500/10 p-3 text-xs">
                    <div className="flex items-center justify-between font-bold">
                      <span>{t('mahjong:coach_call_judgment')}</span>
                      <span
                        className={
                          coach.call_decision.recommend_call ? 'text-emerald-400' : 'text-amber-300'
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
                        className="flex items-center justify-between border-t border-white/10 pt-1 text-[11px]"
                      >
                        <span>
                          {opt.meld.kind.toUpperCase()} {formatMeldLabel(opt.meld)}
                          {opt.discard
                            ? ` → ${kindToMpsz(opt.discard.kind, opt.discard.is_red)}`
                            : ''}
                        </span>
                        <span
                          className={`font-mono font-bold ${
                            opt.ev_diff_vs_pass > 0 ? 'text-emerald-400' : 'text-rose-300'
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

                {/* Ranked Discard + Safety Table */}
                {(coach.discard_analysis || coach.open_discards.length > 0) && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs tabular-nums">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] text-[11px] opacity-70">
                          <th className="py-1 pe-2">{t('mahjong:col_discard')}</th>
                          <th className="py-1 pe-2 text-right">{t('mahjong:col_ev')}</th>
                          <th className="py-1 pe-2 text-right">{t('mahjong:col_win_prob')}</th>
                          <th className="py-1 pe-2 text-right">{t('mahjong:col_deal_in')}</th>
                          <th className="py-1">{t('mahjong:col_safety_reason')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]">
                        {coach.discard_analysis
                          ? coach.discard_analysis.candidates.slice(0, 8).map((c, ci) => {
                              const s = safetyByKind.get(c.discard.kind);
                              return (
                                <tr key={ci}>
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
                                        ({Math.round(c.open_expected_score ?? 0).toLocaleString()})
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
                              const s = safetyByKind.get(row.discard.kind);
                              return (
                                <tr key={ri}>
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
                                    {row.ev_computed ? `${(row.win_prob * 100).toFixed(1)}%` : '—'}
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
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
