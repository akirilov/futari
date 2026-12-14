/**
 * 7-tab statistical analytics dashboard (Overview, Shanten, Winning Yaku, Winning Score,
 * Tile Analysis, Yaku Analysis, Run History & Review) with Player vs. COM Benchmark comparison,
 * multi-dimensional filtering, and JSON/CSV export.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, History, Play, Trash2 } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import {
  ALL_YAKU_KEYS,
  kindToMpsz,
  type AnalysisFilter,
  type CustomScenario,
  type DetailedAnalysisReport,
  type HandRecord,
  type PracticeMode,
  type YakuFilterLogic,
} from '../engine/types';
import { countMistakesInTurns, hasEvAnalysis } from '../engine/handUtils';
import {
  clearProfileHands,
  exportHandsToCsv,
  loadComBenchmark,
  loadProfileHands,
  type AppSettings,
} from '../storage/db';
import { TileView } from '../components/TileView';

interface DetailedAnalysisViewProps {
  settings: AppSettings;
  initialSource?: 'player' | 'com';
  refreshToken: number;
  onReplayHand: (scenario: CustomScenario) => void;
  onReviewRecord: (record: HandRecord) => void;
  onHistoryCleared?: () => void;
  onNotify: (msg: string) => void;
}

type AnalysisTab =
  'overview' | 'shanten' | 'win_yaku' | 'score' | 'tiles' | 'yaku_detail' | 'blunders';

const DEFAULT_FILTER: AnalysisFilter = {
  recent_n: null,
  mode: null,
  sanma: null,
  min_start_shanten: null,
  max_start_shanten: null,
  min_end_shanten: null,
  max_end_shanten: null,
  riichi: null,
  required_yaku: [],
  yaku_logic: 'and',
};

function matchesAnalysisFilter(records: HandRecord[], filter: AnalysisFilter): HandRecord[] {
  let filtered = records.filter((r) => {
    if (filter.mode !== null && r.mode !== filter.mode) return false;
    if (filter.sanma !== null && filter.sanma !== undefined && Boolean(r.sanma) !== filter.sanma)
      return false;
    if (filter.min_start_shanten !== null && r.starting_shanten < filter.min_start_shanten)
      return false;
    if (filter.max_start_shanten !== null && r.starting_shanten > filter.max_start_shanten)
      return false;
    if (filter.min_end_shanten !== null && r.ending_shanten < filter.min_end_shanten) return false;
    if (filter.max_end_shanten !== null && r.ending_shanten > filter.max_end_shanten) return false;
    if (filter.riichi !== null && r.riichi !== filter.riichi) return false;
    if (filter.required_yaku.length > 0) {
      const logic = filter.yaku_logic ?? 'and';
      const matched =
        logic === 'and'
          ? filter.required_yaku.every((y) => r.yaku.includes(y))
          : filter.required_yaku.some((y) => r.yaku.includes(y));
      if (!matched) return false;
    }
    return true;
  });
  if (filter.recent_n !== null && filtered.length > filter.recent_n) {
    filtered = filtered.slice(filtered.length - filter.recent_n);
  }
  return filtered;
}

export const DetailedAnalysisView: React.FC<DetailedAnalysisViewProps> = ({
  settings,
  initialSource = 'player',
  refreshToken,
  onReplayHand,
  onReviewRecord,
  onHistoryCleared,
  onNotify,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);
  const engine = useMemo(() => getEngine(), []);

  const [source, setSource] = useState<'player' | 'com'>(initialSource);
  const [tab, setTab] = useState<AnalysisTab>('overview');
  const [filter, setFilter] = useState<AnalysisFilter>(DEFAULT_FILTER);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'mistakes'>('all');

  const [playerHands, setPlayerHands] = useState<HandRecord[]>([]);
  const [comHands, setComHands] = useState<HandRecord[]>([]);
  const [report, setReport] = useState<DetailedAnalysisReport | null>(null);
  const [comBaseline, setComBaseline] = useState<DetailedAnalysisReport | null>(null);

  useEffect(() => {
    setSource(initialSource);
  }, [initialSource]);

  const benchmarkSanma =
    filter.sanma !== null && filter.sanma !== undefined
      ? filter.sanma
      : Boolean(settings.rules.sanma);

  useEffect(() => {
    let active = true;
    const benchmarkMode = filter.mode ?? settings.rules.mode;
    void (async () => {
      const [pHands, bench] = await Promise.all([
        loadProfileHands(settings.activeProfileId),
        loadComBenchmark(settings.rules.preset, benchmarkMode, benchmarkSanma),
      ]);
      if (!active) return;
      setPlayerHands(pHands);
      setComHands(bench?.records ?? []);
    })();
    return () => {
      active = false;
    };
  }, [
    settings.activeProfileId,
    settings.rules.preset,
    settings.rules.mode,
    filter.mode,
    benchmarkSanma,
    refreshToken,
  ]);

  const activeRecords = source === 'player' ? playerHands : comHands;

  useEffect(() => {
    let active = true;
    const stripLog = (arr: HandRecord[]): HandRecord[] =>
      arr.map(
        ({
          turn_log: _tl,
          dora_indicator_tile: _dt,
          uradora_indicator_tile: _ut,
          winning_tile_obj: _wto,
          final_hand13: _fh,
          final_discards: _fd,
          final_ankans: _fa,
          final_dora_indicators: _fdi,
          final_uradora_indicators: _fui,
          ev_model: _em,
          seed: _s,
          round_wind: _rw,
          seat_wind: _sw,
          ...rest
        }) => rest,
      );
    void (async () => {
      try {
        const rep = await engine.computeDetailedAnalysis(stripLog(activeRecords), filter);
        const comRep =
          source === 'com'
            ? rep
            : comHands.length > 0
              ? await engine.computeDetailedAnalysis(stripLog(comHands), filter)
              : null;
        if (!active) return;
        setReport(rep);
        setComBaseline(comRep);
      } catch {
        if (active) {
          setReport(null);
          setComBaseline(null);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [activeRecords, comHands, engine, filter, source]);

  const downloadBlob = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toggleYakuFilter = (yakuKey: string) => {
    setFilter((f) => {
      const exists = f.required_yaku.includes(yakuKey);
      return {
        ...f,
        required_yaku: exists
          ? f.required_yaku.filter((k) => k !== yakuKey)
          : [...f.required_yaku, yakuKey],
      };
    });
  };

  const isLight = settings.theme === 'light';
  const filteredPlayerHands = useMemo(
    () => matchesAnalysisFilter(playerHands, filter),
    [filter, playerHands],
  );
  const filteredActiveHands = useMemo(
    () => matchesAnalysisFilter(activeRecords, filter),
    [activeRecords, filter],
  );

  const effectiveHistoryFilter = source === 'player' ? historyFilter : 'all';

  const savedRunList = useMemo(() => {
    if (effectiveHistoryFilter === 'mistakes') {
      return [...filteredActiveHands]
        .filter((h) => h.total_ev_loss >= 15)
        .sort((a, b) => b.total_ev_loss - a.total_ev_loss)
        .slice(0, 60);
    }
    return [...filteredActiveHands].reverse().slice(0, 60);
  }, [effectiveHistoryFilter, filteredActiveHands]);

  const playerEvStats = useMemo(() => {
    const analyzed = filteredPlayerHands.filter(hasEvAnalysis);
    const avgEvLoss =
      analyzed.length > 0
        ? analyzed.reduce((acc, h) => acc + h.total_ev_loss, 0) / analyzed.length
        : null;
    return {
      totalCount: filteredPlayerHands.length,
      analyzedCount: analyzed.length,
      avgEvLoss,
    };
  }, [filteredPlayerHands]);

  const handleReplay = async (rec: HandRecord) => {
    try {
      const tiles = await engine.parseMpsz(rec.initial_mpsz);
      const initialAnkans = rec.turn_log?.[0]?.ankans_before;
      const minExpectedTiles = Math.max(1, 13 - 3 * (initialAnkans?.length ?? 0));
      if (tiles.length < minExpectedTiles) {
        onNotify(t('mahjong:analysis_err_replay_parse'));
        return;
      }
      const initialDoras = rec.turn_log?.[0]?.dora_indicators_before;
      onReplayHand({
        hand: tiles,
        dora_indicators:
          initialDoras && initialDoras.length > 0
            ? initialDoras
            : [rec.dora_indicator_tile ?? { kind: rec.dora_indicator, is_red: false }],
        discards: [],
        turn: 1,
        mode: rec.mode,
        ev_model: rec.ev_model,
        sanma: Boolean(rec.sanma),
        kita_count: rec.turn_log?.[0]?.kita_count_before,
        ankans: initialAnkans,
        round_wind: rec.round_wind,
        seat_wind: rec.seat_wind,
      });
    } catch {
      onNotify(t('mahjong:analysis_err_replay_parse'));
    }
  };

  const handleClearHistory = async () => {
    if (!window.confirm(t('mahjong:analysis_confirm_clear_history'))) return;
    await clearProfileHands(settings.activeProfileId);
    setPlayerHands([]);
    onHistoryCleared?.();
    onNotify(t('mahjong:analysis_toast_history_cleared'));
  };

  const fmtPct = (v: number) => `${(v * 100).toFixed(2)}%`;

  const localizeScoreBucket = (label: string) =>
    label
      .replace('(Mangan)', `(${t('mahjong:tier_mangan')})`)
      .replace('(Haneman)', `(${t('mahjong:tier_haneman')})`)
      .replace('(Baiman)', `(${t('mahjong:tier_baiman')})`)
      .replace(
        '(Sanbaiman / Yakuman)',
        `(${t('mahjong:tier_sanbaiman')} / ${t('mahjong:tier_yakuman')})`,
      );

  const deltaBadge = (val: number, base?: number, isPct = false) => {
    if (
      source !== 'player' ||
      !comBaseline ||
      comBaseline.hands_played === 0 ||
      base === undefined
    ) {
      return null;
    }
    const d = val - base;
    const sign = d >= 0 ? '+' : '';
    const txt = isPct ? `${sign}${(d * 100).toFixed(1)}%` : `${sign}${Math.round(d)}`;
    return (
      <span
        className={`ms-1.5 text-[11px] font-semibold ${
          d >= 0
            ? isLight
              ? 'text-emerald-700'
              : 'text-emerald-300'
            : isLight
              ? 'text-rose-700'
              : 'text-rose-300'
        }`}
      >
        ({t('mahjong:analysis_delta_vs_com', { delta: txt })})
      </span>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left Filter Pane (HMR 詳細解析 Left Column) */}
      <aside className="futari-panel space-y-4 p-4 lg:col-span-3">
        <div>
          <h2 className="text-sm font-bold">
            {source === 'player'
              ? t('mahjong:analysis_title_player')
              : t('mahjong:analysis_title_com')}
          </h2>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setSource('player')}
              className={`rounded-lg py-1.5 text-xs font-semibold ${
                source === 'player'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-[var(--input-bg)] hover:opacity-90'
              }`}
            >
              {t('mahjong:analysis_source_player')} ({playerHands.length})
            </button>
            <button
              type="button"
              onClick={() => setSource('com')}
              className={`rounded-lg py-1.5 text-xs font-semibold ${
                source === 'com'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-[var(--input-bg)] hover:opacity-90'
              }`}
            >
              {t('mahjong:analysis_source_com')} ({comHands.length})
            </button>
          </div>
        </div>

        <div className="space-y-3 text-xs">
          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:filter_recent_n')}</span>
            <input
              type="number"
              min={1}
              placeholder={t('mahjong:filter_players_all')}
              value={filter.recent_n ?? ''}
              onChange={(e) =>
                setFilter((f) => ({
                  ...f,
                  recent_n: e.target.value ? Math.max(1, Number(e.target.value)) : null,
                }))
              }
              className="futari-input w-full py-1 tabular-nums"
            />
          </label>

          <div>
            <span className="mb-1 block opacity-75">{t('mahjong:filter_players')}</span>
            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  { id: 'all', val: null, label: t('mahjong:filter_players_all') },
                  { id: '4p', val: false, label: '4P' },
                  { id: '3p', val: true, label: '3P' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilter((f) => ({ ...f, sanma: opt.val }))}
                  className={`rounded-lg py-1 text-xs font-semibold transition cursor-pointer ${
                    (filter.sanma ?? null) === opt.val
                      ? opt.id === '3p'
                        ? 'bg-amber-400 text-slate-950'
                        : 'bg-emerald-500 text-slate-950'
                      : 'bg-[var(--input-bg)] hover:opacity-90'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:filter_mode')}</span>
            <select
              value={filter.mode ?? ''}
              onChange={(e) =>
                setFilter((f) => ({
                  ...f,
                  mode: (e.target.value || null) as PracticeMode | null,
                }))
              }
              className="futari-select w-full py-1"
            >
              <option value="">{t('mahjong:filter_mode_all')}</option>
              <option value="normal">{t('mahjong:mode_normal')}</option>
              <option value="chinitsu">{t('mahjong:mode_chinitsu')}</option>
              <option value="honitsu">{t('mahjong:mode_honitsu')}</option>
              <option value="kokushi">{t('mahjong:mode_kokushi')}</option>
            </select>
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="mb-1 block opacity-75">
                {t('mahjong:filter_start_shanten')} ({t('mahjong:filter_min')})
              </span>
              <select
                value={filter.min_start_shanten ?? ''}
                onChange={(e) =>
                  setFilter((f) => ({
                    ...f,
                    min_start_shanten: e.target.value === '' ? null : Number(e.target.value),
                  }))
                }
                className="futari-select w-full py-1"
              >
                <option value="">{t('mahjong:filter_any')}</option>
                {[-1, 0, 1, 2, 3, 4, 5, 6].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:filter_max')}</span>
              <select
                value={filter.max_start_shanten ?? ''}
                onChange={(e) =>
                  setFilter((f) => ({
                    ...f,
                    max_start_shanten: e.target.value === '' ? null : Number(e.target.value),
                  }))
                }
                className="futari-select w-full py-1"
              >
                <option value="">{t('mahjong:filter_any')}</option>
                {[-1, 0, 1, 2, 3, 4, 5, 6].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="mb-1 block opacity-75">
                {t('mahjong:filter_end_shanten')} ({t('mahjong:filter_min')})
              </span>
              <select
                value={filter.min_end_shanten ?? ''}
                onChange={(e) =>
                  setFilter((f) => ({
                    ...f,
                    min_end_shanten: e.target.value === '' ? null : Number(e.target.value),
                  }))
                }
                className="futari-select w-full py-1"
              >
                <option value="">{t('mahjong:filter_any')}</option>
                {[-1, 0, 1, 2, 3, 4, 5, 6].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:filter_max')}</span>
              <select
                value={filter.max_end_shanten ?? ''}
                onChange={(e) =>
                  setFilter((f) => ({
                    ...f,
                    max_end_shanten: e.target.value === '' ? null : Number(e.target.value),
                  }))
                }
                className="futari-select w-full py-1"
              >
                <option value="">{t('mahjong:filter_any')}</option>
                {[-1, 0, 1, 2, 3, 4, 5, 6].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:filter_riichi')}</span>
            <select
              value={filter.riichi === null ? '' : filter.riichi ? 'yes' : 'no'}
              onChange={(e) =>
                setFilter((f) => ({
                  ...f,
                  riichi: e.target.value === '' ? null : e.target.value === 'yes',
                }))
              }
              className="futari-select w-full py-1"
            >
              <option value="">{t('mahjong:filter_riichi_any')}</option>
              <option value="yes">{t('mahjong:filter_riichi_yes')}</option>
              <option value="no">{t('mahjong:filter_riichi_no')}</option>
            </select>
          </label>

          {/* Winning Yaku Filter (AND / OR) */}
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="opacity-75">{t('mahjong:filter_yaku_logic')}</span>
              <select
                value={filter.yaku_logic ?? 'and'}
                onChange={(e) =>
                  setFilter((f) => ({
                    ...f,
                    yaku_logic: e.target.value as YakuFilterLogic,
                  }))
                }
                className="futari-select py-0.5 text-[11px]"
              >
                <option value="and">{t('mahjong:filter_logic_and')}</option>
                <option value="or">{t('mahjong:filter_logic_or')}</option>
              </select>
            </div>
            <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--input-bg)] p-2 space-y-1">
              {ALL_YAKU_KEYS.map((yk) => (
                <label key={yk} className="flex cursor-pointer items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={filter.required_yaku.includes(yk)}
                    onChange={() => toggleYakuFilter(yk)}
                    className="rounded accent-emerald-500"
                  />
                  <span>{t(`yaku:${yk}`, { defaultValue: yk })}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5 pt-2">
            <button
              type="button"
              onClick={() => setFilter(DEFAULT_FILTER)}
              className="futari-btn-secondary flex-1 py-1.5 text-xs"
            >
              {t('common:btn_reset')}
            </button>
            <button
              type="button"
              onClick={() =>
                downloadBlob(
                  JSON.stringify(activeRecords, null, 2),
                  `futari-${source}-hands.json`,
                  'application/json',
                )
              }
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              {t('common:btn_export_json')}
            </button>
            <button
              type="button"
              onClick={() =>
                downloadBlob(
                  exportHandsToCsv(activeRecords),
                  `futari-${source}-hands.csv`,
                  'text/csv',
                )
              }
              className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              {t('common:btn_export_csv')}
            </button>
          </div>

          {source === 'player' && playerHands.length > 0 && (
            <button
              type="button"
              onClick={() => void handleClearHistory()}
              className={`flex w-full items-center justify-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 py-1.5 text-xs hover:bg-rose-500/20 ${
                isLight ? 'text-rose-700' : 'text-rose-300'
              }`}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t('mahjong:analysis_clear_history')}
            </button>
          )}
        </div>
      </aside>

      {/* Right Result Tabs (All 6 HMR Tabs + Blunder Review) */}
      <section className="futari-panel p-4 lg:col-span-9">
        <div className="mb-4 flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] pb-3">
          {(
            [
              'overview',
              'shanten',
              'win_yaku',
              'score',
              'tiles',
              'yaku_detail',
              'blunders',
            ] as AnalysisTab[]
          ).map((tk) => (
            <button
              key={tk}
              type="button"
              onClick={() => setTab(tk)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === tk
                  ? 'bg-emerald-500 text-slate-950 shadow'
                  : 'bg-[var(--input-bg)] hover:opacity-85'
              }`}
            >
              {t(`mahjong:analysis_tab_${tk}`)}
            </button>
          ))}
        </div>

        {!report || report.hands_played === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-10 text-center text-sm opacity-70">
            {source === 'com'
              ? t('mahjong:analysis_empty_com')
              : t('mahjong:analysis_empty_player')}
          </div>
        ) : (
          <div className="space-y-4 tabular-nums">
            {/* TAB 1: OVERVIEW */}
            {tab === 'overview' && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {(
                  [
                    { label: t('mahjong:metric_hands'), val: report.hands_played.toLocaleString() },
                    {
                      label: t('mahjong:metric_ev'),
                      val: `${Math.round(report.expected_value).toLocaleString()} ${t('mahjong:unit_pts')}`,
                      delta: deltaBadge(report.expected_value, comBaseline?.expected_value),
                    },
                    {
                      label: t('mahjong:metric_avg_score'),
                      val: `${Math.round(report.avg_win_score).toLocaleString()} ${t('mahjong:unit_pts')}`,
                      delta: deltaBadge(report.avg_win_score, comBaseline?.avg_win_score),
                    },
                    {
                      label: t('mahjong:metric_win_rate'),
                      val: fmtPct(report.win_rate),
                      delta: deltaBadge(report.win_rate, comBaseline?.win_rate, true),
                    },
                    {
                      label: t('mahjong:metric_tenpai_rate'),
                      val: fmtPct(report.tenpai_rate),
                      delta: deltaBadge(report.tenpai_rate, comBaseline?.tenpai_rate, true),
                    },
                    { label: t('mahjong:metric_noten_rate'), val: fmtPct(report.noten_rate) },
                    { label: t('mahjong:metric_riichi_rate'), val: fmtPct(report.riichi_rate) },
                    {
                      label: t('mahjong:metric_riichi_success'),
                      val: fmtPct(report.riichi_success_rate),
                    },
                    {
                      label: t('mahjong:metric_avg_riichi_turn'),
                      val: report.avg_riichi_turn.toFixed(2),
                    },
                    {
                      label: t('mahjong:metric_avg_tenpai_turn'),
                      val: report.avg_tenpai_turn.toFixed(2),
                    },
                    {
                      label: t('mahjong:metric_avg_win_turn'),
                      val: report.avg_win_turn.toFixed(2),
                    },
                    {
                      label: t('mahjong:metric_avg_ev_loss'),
                      ...(source === 'player'
                        ? playerEvStats.analyzedCount === 0
                          ? {
                              val: !settings.assistEnabled
                                ? t('mahjong:review_disabled_short')
                                : t('mahjong:review_not_analyzed'),
                              muted: true,
                            }
                          : {
                              val: `${Math.round(playerEvStats.avgEvLoss ?? 0) > 0 ? `-${Math.round(playerEvStats.avgEvLoss ?? 0).toLocaleString()}` : '0'} ${t('mahjong:unit_pts')}`,
                              subnote:
                                playerEvStats.analyzedCount < playerEvStats.totalCount
                                  ? t('mahjong:analysis_analyzed_fraction', {
                                      analyzed: playerEvStats.analyzedCount,
                                      total: playerEvStats.totalCount,
                                    })
                                  : undefined,
                            }
                        : {
                            val: `${Math.round(report.avg_ev_loss_per_hand) > 0 ? `-${Math.round(report.avg_ev_loss_per_hand).toLocaleString()}` : '0'} ${t('mahjong:unit_pts')}`,
                          }),
                    },
                  ] as Array<{
                    label: string;
                    val: string;
                    delta?: React.ReactNode;
                    muted?: boolean;
                    subnote?: string;
                  }>
                ).map((kpi) => (
                  <div
                    key={kpi.label}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-3"
                  >
                    <div className="text-[11px] opacity-70">{kpi.label}</div>
                    <div
                      className={`mt-1 ${
                        kpi.muted ? 'text-sm font-semibold opacity-65' : 'text-lg font-extrabold'
                      }`}
                    >
                      {kpi.val}
                      {kpi.delta}
                    </div>
                    {kpi.subnote && (
                      <div className="mt-0.5 text-[10px] opacity-60">{kpi.subnote}</div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* TAB 2: SHANTEN PROGRESSION & DISTRIBUTIONS */}
            {tab === 'shanten' && (
              <div className="space-y-4">
                <div
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-4"
                  dir="ltr"
                >
                  <h3 className="mb-2 text-xs font-bold opacity-80">
                    {t('mahjong:analysis_shanten_chart')}
                  </h3>
                  <svg viewBox="0 0 600 180" className="h-44 w-full">
                    {[0, 1, 2, 3, 4].map((val) => {
                      const y = 155 - (val / 4) * 135;
                      return (
                        <g key={val}>
                          <line
                            x1="36"
                            y1={y}
                            x2="585"
                            y2={y}
                            stroke={isLight ? 'rgba(15,23,42,0.14)' : 'rgba(255,255,255,0.1)'}
                          />
                          <text
                            x="8"
                            y={y + 4}
                            fill={isLight ? 'rgba(15,23,42,0.65)' : 'rgba(255,255,255,0.55)'}
                            fontSize="10"
                          >
                            {val}
                          </text>
                        </g>
                      );
                    })}
                    <polyline
                      fill="none"
                      stroke={isLight ? '#059669' : '#34d399'}
                      strokeWidth="2.5"
                      points={report.avg_shanten_by_turn
                        .map((v, i) => {
                          const xDenom = Math.max(1, report.avg_shanten_by_turn.length - 1);
                          const x = 40 + (i / xDenom) * 540;
                          const y = 155 - (Math.max(-0.5, Math.min(4, v)) / 4) * 135;
                          return `${x},${y}`;
                        })
                        .join(' ')}
                    />
                    {report.avg_shanten_by_turn.map((v, i) => {
                      const xDenom = Math.max(1, report.avg_shanten_by_turn.length - 1);
                      const x = 40 + (i / xDenom) * 540;
                      const y = 155 - (Math.max(-0.5, Math.min(4, v)) / 4) * 135;
                      return (
                        <g key={i}>
                          <circle cx={x} cy={y} r="3" fill={isLight ? '#059669' : '#34d399'} />
                          <text
                            x={x}
                            y="174"
                            textAnchor="middle"
                            fill={isLight ? 'rgba(15,23,42,0.6)' : 'rgba(255,255,255,0.5)'}
                            fontSize="9"
                          >
                            {i + 1}
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {[
                    { title: t('mahjong:analysis_start_dist'), data: report.start_shanten_dist },
                    { title: t('mahjong:analysis_end_dist'), data: report.end_shanten_dist },
                  ].map((box) => (
                    <div
                      key={box.title}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-3"
                    >
                      <h4 className="mb-2 text-xs font-bold opacity-80">{box.title}</h4>
                      <div className="space-y-1.5 text-xs">
                        {Object.entries(box.data)
                          .sort(([a], [b]) => Number(a) - Number(b))
                          .map(([sh, cnt]) => {
                            const pct = (cnt / report.hands_played) * 100;
                            return (
                              <div key={sh} className="flex items-center gap-2">
                                <span className="w-16 shrink-0 font-semibold">
                                  {sh === '-1'
                                    ? t('mahjong:analysis_shanten_win')
                                    : sh === '0'
                                      ? t('mahjong:review_tenpai_short')
                                      : t('mahjong:status_shanten', { count: Number(sh) })}
                                </span>
                                <div
                                  className={`h-2.5 flex-1 overflow-hidden rounded ${isLight ? 'bg-slate-900/10' : 'bg-white/10'}`}
                                >
                                  <div
                                    className="h-full bg-emerald-400"
                                    style={{ width: `${Math.min(100, pct)}%` }}
                                  />
                                </div>
                                <span className="w-20 shrink-0 text-right opacity-80">
                                  {cnt} ({pct.toFixed(1)}%)
                                </span>
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* TAB 3: WINNING YAKU % */}
            {tab === 'win_yaku' && (
              <div className="space-y-2 text-xs">
                {report.yaku_stats.length === 0 ? (
                  <p className="opacity-60">{t('mahjong:analysis_no_wins')}</p>
                ) : (
                  report.yaku_stats.map((row) => (
                    <div key={row.yaku} className="flex items-center gap-2 sm:gap-3">
                      <span className="w-28 shrink-0 truncate font-medium sm:w-40">
                        {t(`yaku:${row.yaku}`, { defaultValue: row.yaku })}
                      </span>
                      <div
                        className={`h-3 flex-1 overflow-hidden rounded ${isLight ? 'bg-slate-900/10' : 'bg-white/10'}`}
                      >
                        <div
                          className="h-full bg-emerald-400"
                          style={{ width: `${Math.min(100, row.pct_of_wins)}%` }}
                        />
                      </div>
                      <span className="w-20 shrink-0 text-right font-semibold sm:w-24">
                        {row.pct_of_wins.toFixed(1)}% ({row.count})
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* TAB 4: WINNING SCORE DISTRIBUTION */}
            {tab === 'score' && (
              <div className="space-y-2 text-xs">
                {report.score_buckets.map((b) => (
                  <div key={b.label} className="flex items-center gap-2 sm:gap-3">
                    <span className="w-28 shrink-0 truncate font-medium sm:w-52">
                      {localizeScoreBucket(b.label)}
                    </span>
                    <div
                      className={`h-3.5 flex-1 overflow-hidden rounded ${isLight ? 'bg-slate-900/10' : 'bg-white/10'}`}
                    >
                      <div
                        className="h-full bg-amber-400"
                        style={{ width: `${Math.min(100, b.pct_of_wins)}%` }}
                      />
                    </div>
                    <span className="w-20 shrink-0 text-right font-semibold sm:w-24">
                      {b.count} ({b.pct_of_wins.toFixed(1)}%)
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* TAB 5: TILE ANALYSIS (34-TILE FREQUENCY) */}
            {tab === 'tiles' && (
              <div className="overflow-x-auto" dir="ltr">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] opacity-70">
                      <th className="py-1.5">{t('mahjong:analysis_col_tile')}</th>
                      <th className="py-1.5">{t('mahjong:analysis_col_code')}</th>
                      <th className="py-1.5 text-right">{t('mahjong:analysis_col_in_tenpai')}</th>
                      <th className="py-1.5 text-right">{t('mahjong:analysis_col_in_wins')}</th>
                      <th className="py-1.5 text-right">
                        {t('mahjong:analysis_col_winning_tile')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {report.tile_stats.map((row) => (
                      <tr key={row.kind} className="hover:bg-[var(--input-bg)]">
                        <td className="py-1">
                          <TileView
                            tile={{ kind: row.kind, is_red: false }}
                            size="xs"
                            theme={settings.theme}
                            tileSet={settings.tileSet}
                          />
                        </td>
                        <td className="py-1 font-mono opacity-80">{kindToMpsz(row.kind)}</td>
                        <td className="py-1 text-right">{row.in_tenpai_count}</td>
                        <td className="py-1 text-right">{row.in_win_count}</td>
                        <td
                          className={`py-1 text-right font-bold ${isLight ? 'text-emerald-700' : 'text-emerald-300'}`}
                        >
                          {row.winning_tile_count}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* TAB 6: DETAILED YAKU ANALYSIS */}
            {tab === 'yaku_detail' && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] opacity-70">
                      <th className="py-1.5">{t('mahjong:analysis_col_yaku')}</th>
                      <th className="py-1.5 text-right">{t('mahjong:analysis_col_count')}</th>
                      <th className="py-1.5 text-right">{t('mahjong:analysis_col_pct_wins')}</th>
                      <th className="py-1.5 text-right">{t('mahjong:analysis_col_pct_all')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {report.yaku_stats.map((row) => (
                      <tr key={row.yaku} className="hover:bg-[var(--input-bg)]">
                        <td className="py-1.5 font-medium">
                          {t(`yaku:${row.yaku}`, { defaultValue: row.yaku })}
                        </td>
                        <td className="py-1.5 text-right">{row.count}</td>
                        <td
                          className={`py-1.5 text-right font-semibold ${isLight ? 'text-emerald-700' : 'text-emerald-300'}`}
                        >
                          {row.pct_of_wins.toFixed(2)}%
                        </td>
                        <td className="py-1.5 text-right opacity-80">
                          {row.pct_of_all_hands.toFixed(2)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* TAB 7: RUN HISTORY & TURN-BY-TURN REVIEW */}
            {tab === 'blunders' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setHistoryFilter('all')}
                      className={`rounded-lg px-3 py-1 text-xs font-semibold ${
                        effectiveHistoryFilter === 'all'
                          ? 'bg-emerald-500 text-slate-950'
                          : 'bg-[var(--input-bg)]'
                      }`}
                    >
                      {t('mahjong:review_filter_all')} ({filteredActiveHands.length})
                    </button>
                    {source === 'player' && (
                      <button
                        type="button"
                        onClick={() => setHistoryFilter('mistakes')}
                        className={`rounded-lg px-3 py-1 text-xs font-semibold ${
                          effectiveHistoryFilter === 'mistakes'
                            ? 'bg-amber-400 text-slate-950'
                            : 'bg-[var(--input-bg)]'
                        }`}
                      >
                        {t('mahjong:review_filter_mistakes')}
                      </button>
                    )}
                  </div>
                </div>

                {savedRunList.length === 0 ? (
                  <p className="text-sm opacity-65">
                    {effectiveHistoryFilter === 'mistakes'
                      ? t('mahjong:analysis_empty_mistakes')
                      : t('mahjong:analysis_empty_runs')}
                  </p>
                ) : (
                  savedRunList.map((rec, idx) => {
                    const turnLog = rec.turn_log ?? [];
                    const hasLog = turnLog.length > 0;
                    const canReview = source === 'player' && (hasLog || rec.won);
                    const analyzedTurns = turnLog.filter((tr) => tr.ev_computed).length;
                    const analyzableTurns = turnLog.filter(
                      (tr) =>
                        (!tr.was_riichi_locked && tr.shanten_before <= 3) ||
                        (tr.was_riichi_locked && (tr.called_ankan || tr.ev_computed)),
                    ).length;
                    const mistakeCount = hasLog ? countMistakesInTurns(turnLog) : 0;

                    return (
                      <div
                        key={rec.id ?? idx}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] px-3.5 py-2.5 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`font-mono font-bold ${isLight ? 'text-emerald-800' : 'text-emerald-200'}`}
                            >
                              {rec.initial_mpsz}
                            </span>
                            {rec.sanma && (
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-extrabold ${
                                  isLight
                                    ? 'border-amber-600/40 bg-amber-100 text-amber-900'
                                    : 'border-amber-400/40 bg-amber-400/20 text-amber-200'
                                }`}
                              >
                                3P
                                {(rec.kita_count ?? 0) > 0
                                  ? ` · ${t('mahjong:kita_short')} ×${rec.kita_count}`
                                  : ''}
                              </span>
                            )}
                            {rec.timestamp_ms > 0 && (
                              <span className="text-[10px] opacity-55">
                                {new Date(rec.timestamp_ms).toLocaleString()}
                              </span>
                            )}
                          </div>
                          <div className="opacity-75">
                            {t(`mahjong:mode_${rec.mode}`, { defaultValue: rec.mode })} ·{' '}
                            {rec.won
                              ? t('mahjong:analysis_run_summary_win', {
                                  start: rec.starting_shanten,
                                  score: rec.score.toLocaleString(),
                                  han: rec.han,
                                  fu: rec.fu,
                                })
                              : rec.tenpai
                                ? t('mahjong:analysis_run_summary_draw_tenpai', {
                                    start: rec.starting_shanten,
                                  })
                                : t('mahjong:analysis_run_summary_draw', {
                                    start: rec.starting_shanten,
                                    end: rec.ending_shanten,
                                  })}{' '}
                            {hasLog &&
                              `· ${t('mahjong:analysis_run_turns', { count: turnLog.length })}`}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {source === 'player' &&
                            (hasLog && analyzedTurns === 0 ? (
                              <span className="font-semibold opacity-60">
                                {analyzableTurns === 0
                                  ? t('mahjong:review_no_3sh_turns')
                                  : t('mahjong:review_not_analyzed')}
                              </span>
                            ) : (
                              <span
                                className={`font-bold ${
                                  rec.total_ev_loss >= 15
                                    ? isLight
                                      ? 'text-rose-700'
                                      : 'text-rose-300'
                                    : isLight
                                      ? 'text-emerald-700'
                                      : 'text-emerald-300'
                                }`}
                              >
                                {mistakeCount > 0
                                  ? t('mahjong:analysis_mistakes_ev_loss', {
                                      count: mistakeCount,
                                      loss: Math.round(rec.total_ev_loss),
                                    })
                                  : rec.total_ev_loss >= 1
                                    ? `-${Math.round(rec.total_ev_loss)} EV`
                                    : t('mahjong:review_zero_ev_loss')}
                                {hasLog && analyzedTurns < analyzableTurns && (
                                  <span className="ms-1 font-normal opacity-65">
                                    ({analyzedTurns}/{analyzableTurns})
                                  </span>
                                )}
                              </span>
                            ))}
                          {canReview && (
                            <button
                              type="button"
                              onClick={() => onReviewRecord(rec)}
                              className="futari-btn-primary inline-flex items-center gap-1 px-3 py-1 text-xs"
                            >
                              <History className="h-3 w-3" />
                              {t('mahjong:analysis_btn_review')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleReplay(rec)}
                            className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
                          >
                            <Play className="h-3 w-3" />
                            {t('mahjong:analysis_btn_replay')}
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
