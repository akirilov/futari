/**
 * Right-hand "What to Discard?" analytical EV table panel rendered inside `PlayView`,
 * showing ranked discard, Kita, and Ankan rows with hoverable Avg Win, Tenpai Wait, and Ukeire popovers.
 */

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Flame, Loader2 } from 'lucide-react';
import {
  classifyFuritenRisk,
  effectiveRealisticKRiichi,
  GRADE_SYMBOLS,
  kindToMpsz,
  tileKey,
  type AnkanAnalysis,
  type DiscardYakuBreakdown,
  type ExplainActionKind,
  type KitaAnalysis,
  type Tile,
} from '../../engine/types';
import {
  hasPureDamaDivergence,
  type EnrichedDiscardCandidate,
  type EnrichedHandAnalysis,
} from '../../engine/riichiAnalysis';
import { effectiveEvModel, type AppSettings } from '../../storage/db';
import { getModeCapabilities } from '../../engine/modeCapabilities';
import { TileView } from '../../components/TileView';
import { UkeirePopover } from '../../components/UkeirePopover';
import { AvgWinPopover } from '../../components/AvgWinPopover';
import { TenpaiWaitPopover } from '../../components/TenpaiWaitPopover';
import { Term } from '../../i18n/Term';

interface DiscardTablePanelProps {
  settings: AppSettings;
  analyzing: boolean;
  /** True while a new turn's analysis is in flight or about to start on the next effect tick. */
  isPending?: boolean;
  quizLocked: boolean;
  showEvPanel: boolean;
  currentEnriched: EnrichedHandAnalysis | null;
  currentRemainingByKind?: number[];
  showFuritenBadges?: boolean;
  isDoubleRiichiEligible?: boolean;
  explainContextKey?: string;
  onExplainYaku?: (
    action: ExplainActionKind,
    tile: Tile,
    forceDama?: boolean | null,
    pureDama?: boolean,
  ) => Promise<DiscardYakuBreakdown>;
  onToggleShowEvPanel: () => void;
  onToggleOpenEvStats?: () => void;
  onSelectDiscard: (tile: Tile) => void;
  onCallKita?: () => void;
  onCallAnkan?: (kind: number) => void;
}

export const DiscardTablePanel: React.FC<DiscardTablePanelProps> = ({
  settings,
  analyzing,
  isPending,
  quizLocked,
  showEvPanel,
  currentEnriched,
  currentRemainingByKind,
  showFuritenBadges,
  isDoubleRiichiEligible = false,
  explainContextKey = '',
  onExplainYaku,
  onToggleShowEvPanel,
  onToggleOpenEvStats,
  onSelectDiscard,
  onCallKita,
  onCallAnkan,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const effectivePending = isPending ?? analyzing;
  // Stale-while-revalidate snapshot so discarding a tile never empties the EV table
  // (collapsing document height, flickering scrollbars, and jumping window.scrollY).
  const [retainedSnapshot, setRetainedSnapshot] = useState<{
    enriched: EnrichedHandAnalysis;
    remainingByKind?: number[];
  } | null>(null);

  useEffect(() => {
    if (currentEnriched && !quizLocked && showEvPanel) {
      setRetainedSnapshot({
        enriched: currentEnriched,
        remainingByKind: currentRemainingByKind,
      });
    } else if (quizLocked || !showEvPanel || !effectivePending) {
      setRetainedSnapshot(null);
    }
  }, [currentEnriched, currentRemainingByKind, effectivePending, quizLocked, showEvPanel]);

  const displayEnriched =
    currentEnriched ??
    (effectivePending && !quizLocked && showEvPanel ? (retainedSnapshot?.enriched ?? null) : null);
  const displayRemainingByKind = currentEnriched
    ? currentRemainingByKind
    : retainedSnapshot?.remainingByKind;
  const isShowingStale = Boolean(!currentEnriched && displayEnriched);
  const currentAnalysis = currentEnriched?.analysis ?? null;
  const displayAnalysis = displayEnriched?.analysis ?? null;
  const furitenBadgesEnabled = showFuritenBadges ?? getModeCapabilities(settings).showFuritenBadges;
  const isLight = settings.theme === 'light';
  const isRealisticModel = effectiveEvModel(settings) === 'realistic_4p';
  const anyOpenEv = Boolean(
    isRealisticModel &&
    settings.showOpenEvStats !== false &&
    displayEnriched?.candidates.some((c) => c.cand.open_ev_computed),
  );
  const riichiBadgeLabel = isDoubleRiichiEligible
    ? t('mahjong:ev_double_riichi_badge')
    : t('mahjong:ev_riichi_badge');
  const isSanma = Boolean(settings.rules.sanma);
  const isDealer = settings.rules.seat_wind === 'east';
  const effKRiichi = effectiveRealisticKRiichi(
    settings.realisticKRiichi,
    isSanma,
    isDealer,
    settings.realisticSeatAdjustments,
  );

  type TableRow =
    | {
        kind: 'discard';
        item: EnrichedDiscardCandidate;
        key: string;
        sortEv: number;
        hasEv: boolean;
      }
    | { kind: 'kita'; kita: KitaAnalysis; key: string; sortEv: number; hasEv: boolean }
    | { kind: 'ankan'; ankan: AnkanAnalysis; key: string; sortEv: number; hasEv: boolean };

  const tableRows: TableRow[] = [];
  if (displayEnriched) {
    for (const [idx, item] of displayEnriched.candidates.entries()) {
      tableRows.push({
        kind: 'discard',
        item,
        key: `${tileKey(item.cand.discard)}-${idx}`,
        sortEv: item.effectiveEv,
        hasEv: item.cand.ev_computed,
      });
    }
    if (displayEnriched.kitaCandidate) {
      tableRows.push({
        kind: 'kita',
        kita: displayEnriched.kitaCandidate,
        key: 'kita-north',
        sortEv: displayEnriched.kitaCandidate.expected_score,
        hasEv: displayEnriched.kitaCandidate.ev_computed,
      });
    }
    for (const ak of displayEnriched.ankanCandidates) {
      tableRows.push({
        kind: 'ankan',
        ankan: ak,
        key: `ankan-${ak.tile.kind}`,
        sortEv: ak.expected_score,
        hasEv: ak.ev_computed,
      });
    }
    tableRows.sort((a, b) => {
      if (a.hasEv !== b.hasEv) return a.hasEv ? -1 : 1;
      if (a.hasEv && Math.abs(b.sortEv - a.sortEv) > 1e-4) return b.sortEv - a.sortEv;
      return 0;
    });
  }

  return (
    <div
      className="futari-panel flex flex-col p-4 xl:col-span-5 xl:sticky xl:top-16 xl:self-start xl:max-h-[calc(100dvh-6.75rem)] xl:min-h-[min(34rem,calc(100dvh-6.75rem))] xl:overflow-hidden"
      aria-busy={effectivePending || undefined}
    >
      <div className="mb-3 space-y-1">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-1.5 text-sm font-bold tracking-wide">
            <span className="truncate">
              {t('mahjong:btn_what_to_discard')} —{' '}
              <Term id="ev" showTooltip={settings.glossaryTooltips} />
            </span>
            {effectivePending && (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin opacity-65" aria-hidden="true" />
            )}
          </h2>
          <div className="flex shrink-0 items-center gap-1.5">
            {isRealisticModel && onToggleOpenEvStats && showEvPanel && !quizLocked && (
              <button
                type="button"
                aria-pressed={settings.showOpenEvStats !== false}
                onClick={onToggleOpenEvStats}
                title={t('mahjong:open_ev_toggle_tooltip')}
                className={`rounded-lg border px-2 py-1 text-[11px] font-bold transition cursor-pointer ${
                  settings.showOpenEvStats !== false
                    ? isLight
                      ? 'border-teal-600/50 bg-teal-100 text-teal-900'
                      : 'border-teal-400/55 bg-teal-500/20 text-teal-200'
                    : 'futari-btn-secondary opacity-75'
                }`}
              >
                {t('mahjong:open_ev_toggle_label')}
              </button>
            )}
            <button
              type="button"
              onClick={onToggleShowEvPanel}
              className="futari-btn-secondary shrink-0 px-2 py-1 text-xs"
            >
              {showEvPanel ? t('mahjong:btn_hide_ev') : t('mahjong:btn_show_ev')}
            </button>
          </div>
        </div>
        <p
          className={`min-h-[2.25rem] text-[11px] leading-[1.125rem] transition-opacity ${
            isShowingStale ? 'opacity-45' : 'opacity-70'
          }`}
        >
          {quizLocked
            ? t('mahjong:ev_panel_quiz_locked_sub')
            : !showEvPanel
              ? analyzing
                ? t('mahjong:ev_panel_hidden_precomputing')
                : settings.assistEnabled && currentAnalysis
                  ? t('mahjong:ev_panel_hidden_ready')
                  : settings.assistEnabled
                    ? t('mahjong:ev_panel_hidden_auto_on')
                    : t('mahjong:ev_panel_hidden_auto_off')
              : displayEnriched && displayAnalysis
                ? `${
                    displayEnriched.candidates.some((c) => c.cand.ev_computed) ||
                    displayEnriched.kitaCandidate?.ev_computed ||
                    displayEnriched.ankanCandidates.some((a) => a.ev_computed)
                      ? `${t('mahjong:ev_states_best_summary', {
                          states: displayAnalysis.states_visited.toLocaleString(),
                          ev: Math.round(displayEnriched.bestEv).toLocaleString(),
                        })}${
                          displayEnriched.bestIsKita
                            ? ` (${t('mahjong:kita_short')})`
                            : displayEnriched.bestAnkan
                              ? ` (${t('mahjong:ankan_badge')} ${kindToMpsz(displayEnriched.bestAnkan.tile.kind, false)})`
                              : displayEnriched.bestCandidate?.recommendedAction === 'riichi'
                                ? ` (${riichiBadgeLabel})`
                                : displayEnriched.bestCandidate?.recommendedAction === 'dama'
                                  ? ` (${t('mahjong:ev_dama_badge')})`
                                  : ''
                        }`
                      : `${displayAnalysis.states_visited.toLocaleString()} DP · ${
                          !settings.assistEnabled
                            ? t('mahjong:ev_panel_assist_off')
                            : t('mahjong:ev_panel_above_shanten', {
                                shanten: settings.assistShantenThreshold,
                              })
                        }`
                  }${
                    effectiveEvModel(settings) === 'realistic_4p'
                      ? ` · ${
                          isSanma ? t('mahjong:mode_realistic_3p') : t('mahjong:mode_realistic_4p')
                        } (${[
                          settings.realisticRon
                            ? `Ron k=${effKRiichi.toFixed(1)}`
                            : t('mahjong:ev_tsumo_only'),
                          settings.realisticFuriten ? t('mahjong:realistic_opt_furiten') : null,
                          settings.realisticCutoff ? t('mahjong:realistic_opt_cutoff') : null,
                        ]
                          .filter(Boolean)
                          .join(', ')})`
                      : settings.furitenAware
                        ? ` · Furiten k=${settings.furitenK.toFixed(1)}`
                        : ''
                  }${settings.deepTegawari ? ` · ${t('mahjong:tegawari_toggle')}` : ''}`
                : effectivePending
                  ? t('mahjong:engine_computing')
                  : t('mahjong:ev_panel_prompt')}
        </p>
      </div>

      {quizLocked ? (
        <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm opacity-75">
          {t('mahjong:editor_quiz_banner')}
        </div>
      ) : !showEvPanel ? (
        <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-sm opacity-65">
          {settings.assistEnabled
            ? t('mahjong:ev_panel_hidden_precompute_body')
            : t('mahjong:ev_panel_hidden')}
        </div>
      ) : (
        <div
          className="min-h-0 flex-1 space-y-2.5 xl:overflow-x-hidden xl:overflow-y-auto xl:pe-1"
          style={{ overflowAnchor: 'none', scrollbarGutter: 'stable' }}
        >
          {/* Compact Riichi vs. Dama Recommendation Strip for Top Tenpai Candidate */}
          {displayEnriched?.bestCandidate?.riichiDecision &&
            (() => {
              const bestItem = displayEnriched.bestCandidate;
              const rd = bestItem.riichiDecision!;
              const bestStanceEv = Math.max(rd.riichi_ev, rd.dama_ev);
              const diffPts = Math.round(Math.abs(rd.ev_diff));
              const pureDamaLoss = Math.round(Math.max(0, bestStanceEv - (rd.pure_dama_ev ?? 0)));
              const riichiStick = Math.round(rd.riichi_stick_cost ?? 0);
              const damaStick = Math.round(rd.dama_stick_cost ?? 0);
              return (
                <div
                  className={`space-y-2 rounded-xl border px-3 py-2 text-xs tabular-nums transition-opacity ${
                    isShowingStale ? 'pointer-events-none select-none opacity-50' : ''
                  } ${
                    isLight
                      ? 'border-slate-300 bg-slate-100/80 text-slate-900'
                      : 'border-white/15 bg-black/25 text-slate-100'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Flame
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isLight ? 'text-rose-600' : 'text-rose-400'
                        }`}
                      />
                      <span className="font-bold">
                        {t('mahjong:ev_best_strip', {
                          tile: kindToMpsz(
                            bestItem.cand.discard.kind,
                            bestItem.cand.discard.is_red,
                          ),
                        })}
                      </span>
                    </div>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-extrabold ${
                        rd.recommend_riichi
                          ? isDoubleRiichiEligible
                            ? isLight
                              ? 'border-amber-600/50 bg-amber-100 text-amber-900'
                              : 'border-amber-400/60 bg-amber-500/25 text-amber-200'
                            : isLight
                              ? 'border-rose-600/35 bg-rose-100 text-rose-800'
                              : 'border-rose-400/50 bg-rose-500/25 text-rose-200'
                          : isLight
                            ? 'border-sky-600/35 bg-sky-100 text-sky-800'
                            : 'border-sky-400/50 bg-sky-500/25 text-sky-200'
                      }`}
                    >
                      {rd.recommend_riichi
                        ? `${riichiBadgeLabel} (+${diffPts.toLocaleString()} EV)`
                        : `${t('mahjong:ev_dama_badge')} (+${diffPts.toLocaleString()} EV)`}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <div
                      className={`min-w-0 rounded-lg border px-2 py-1.5 ${
                        rd.recommend_riichi
                          ? isLight
                            ? 'border-emerald-600/40 bg-emerald-500/12'
                            : 'border-emerald-400/45 bg-emerald-500/15'
                          : isLight
                            ? 'border-slate-300/80 bg-white/60'
                            : 'border-white/10 bg-white/5'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span className="text-[10px] font-bold uppercase opacity-75">
                          {riichiBadgeLabel}
                        </span>
                        <div className="text-right leading-tight">
                          <div
                            className={`font-extrabold ${
                              isLight ? 'text-rose-700' : 'text-rose-200'
                            }`}
                          >
                            {Math.round(rd.riichi_ev).toLocaleString()} pts
                          </div>
                          {!rd.recommend_riichi && diffPts >= 1 && (
                            <div
                              className={`text-[10px] font-semibold ${
                                isLight ? 'text-rose-600' : 'text-rose-400'
                              }`}
                            >
                              -{diffPts.toLocaleString()} EV
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[10px] opacity-75">
                        <span>
                          {t('mahjong:riichi_win_short', {
                            win: (rd.riichi_win_prob * 100).toFixed(1),
                          })}
                        </span>
                        <span>·</span>
                        {onExplainYaku && rd.riichi_avg_win_score > 0 ? (
                          <AvgWinPopover
                            avgWinScore={rd.riichi_avg_win_score}
                            action="discard"
                            tile={bestItem.cand.discard}
                            cacheKey={`${explainContextKey}:discard:${tileKey(bestItem.cand.discard)}:r`}
                            loadBreakdown={() =>
                              onExplainYaku('discard', bestItem.cand.discard, false)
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
                        {riichiStick >= 1 && (
                          <span className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                            ·{' '}
                            {t('mahjong:riichi_stick_cost_short', {
                              cost: riichiStick.toLocaleString(),
                            })}
                          </span>
                        )}
                      </div>
                    </div>
                    <div
                      className={`min-w-0 rounded-lg border px-2 py-1.5 ${
                        !rd.recommend_riichi
                          ? isLight
                            ? 'border-emerald-600/40 bg-emerald-500/12'
                            : 'border-emerald-400/45 bg-emerald-500/15'
                          : isLight
                            ? 'border-slate-300/80 bg-white/60'
                            : 'border-white/10 bg-white/5'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span className="text-[10px] font-bold uppercase opacity-75">
                          {t('mahjong:ev_dama_badge')}
                        </span>
                        <div className="text-right leading-tight">
                          <div
                            className={`font-extrabold ${isLight ? 'text-sky-700' : 'text-sky-200'}`}
                          >
                            {Math.round(rd.dama_ev).toLocaleString()} pts
                          </div>
                          {rd.recommend_riichi && diffPts >= 1 && (
                            <div
                              className={`text-[10px] font-semibold ${
                                isLight ? 'text-rose-600' : 'text-rose-400'
                              }`}
                            >
                              -{diffPts.toLocaleString()} EV
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[10px] opacity-75">
                        <span>
                          {t('mahjong:riichi_win_short', {
                            win: (rd.dama_win_prob * 100).toFixed(1),
                          })}
                        </span>
                        <span>·</span>
                        {onExplainYaku && rd.dama_avg_win_score > 0 ? (
                          <AvgWinPopover
                            avgWinScore={rd.dama_avg_win_score}
                            action="discard"
                            tile={bestItem.cand.discard}
                            cacheKey={`${explainContextKey}:discard:${tileKey(bestItem.cand.discard)}:d`}
                            loadBreakdown={() =>
                              onExplainYaku('discard', bestItem.cand.discard, true)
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
                        {damaStick >= 1 && (
                          <span
                            title={t('mahjong:dama_future_stick_tooltip')}
                            className={isLight ? 'text-rose-700' : 'text-rose-300'}
                          >
                            ·{' '}
                            {t('mahjong:riichi_stick_cost_short', {
                              cost: damaStick.toLocaleString(),
                            })}
                          </span>
                        )}
                      </div>
                      {hasPureDamaDivergence(rd) && (
                        <div
                          className={`mt-1.5 border-t pt-1 text-[10px] opacity-80 ${
                            isLight ? 'border-slate-300/70' : 'border-white/10'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-1">
                            <span
                              title={t('mahjong:pure_dama_tooltip')}
                              className="font-semibold opacity-80"
                            >
                              {t('mahjong:pure_dama_label')}
                            </span>
                            <div className="text-right leading-tight">
                              <div
                                className={`font-bold ${isLight ? 'text-sky-700' : 'text-sky-200'}`}
                              >
                                {Math.round(rd.pure_dama_ev ?? 0).toLocaleString()} pts
                              </div>
                              {pureDamaLoss >= 1 ? (
                                <div
                                  className={`text-[10px] font-semibold ${
                                    isLight ? 'text-rose-600' : 'text-rose-400'
                                  }`}
                                >
                                  -{pureDamaLoss.toLocaleString()} EV
                                </div>
                              ) : (
                                <div className="text-[10px] font-semibold opacity-65">±0 EV</div>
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
                            {onExplainYaku && (rd.pure_dama_avg_win_score ?? 0) > 0 ? (
                              <AvgWinPopover
                                avgWinScore={rd.pure_dama_avg_win_score ?? 0}
                                action="discard"
                                tile={bestItem.cand.discard}
                                cacheKey={`${explainContextKey}:discard:${tileKey(bestItem.cand.discard)}:pd`}
                                loadBreakdown={() =>
                                  onExplainYaku('discard', bestItem.cand.discard, true, true)
                                }
                                triggerText={t('mahjong:riichi_avg_short', {
                                  avg: Math.round(rd.pure_dama_avg_win_score ?? 0).toLocaleString(),
                                })}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : (
                              <span>
                                {t('mahjong:riichi_avg_short', {
                                  avg:
                                    (rd.pure_dama_avg_win_score ?? 0) > 0
                                      ? Math.round(rd.pure_dama_avg_win_score ?? 0).toLocaleString()
                                      : '—',
                                })}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

          <div className="overflow-x-auto" dir="ltr">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[11px] opacity-70">
                  <th className="py-1.5 pe-2">{t('mahjong:col_discard')}</th>
                  <th className="py-1.5 pe-2">{t('mahjong:col_grade')}</th>
                  <th className="py-1.5 pe-2 text-right">
                    {anyOpenEv ? t('mahjong:col_ev_open') : t('mahjong:col_ev')}
                  </th>
                  <th className="py-1.5 pe-2 text-right">
                    {anyOpenEv ? t('mahjong:col_win_prob_open') : t('mahjong:col_win_prob')}
                  </th>
                  <th className="py-1.5 pe-2 text-right">
                    {anyOpenEv ? t('mahjong:col_tenpai_prob_open') : t('mahjong:col_tenpai_prob')}
                  </th>
                  <th className="py-1.5 pe-2 text-right">
                    {anyOpenEv ? t('mahjong:col_avg_score_open') : t('mahjong:col_avg_score')}
                  </th>
                  <th className="py-1.5 pe-1">
                    <Term id="ukeire" showTooltip={settings.glossaryTooltips} />
                  </th>
                </tr>
              </thead>
              <tbody
                className={`divide-y divide-[var(--border-subtle)] transition-opacity ${
                  isShowingStale
                    ? 'pointer-events-none select-none opacity-50'
                    : effectivePending
                      ? 'opacity-60'
                      : 'opacity-100'
                }`}
              >
                {tableRows.map((row, idx) => {
                  if (row.kind === 'ankan') {
                    const { ankan } = row;
                    return (
                      <tr
                        key={row.key}
                        onClick={() => onCallAnkan?.(ankan.tile.kind)}
                        className={`cursor-pointer transition ${
                          isLight
                            ? 'bg-violet-500/12 hover:bg-violet-500/20'
                            : 'bg-violet-400/12 hover:bg-violet-400/20'
                        }`}
                        title={t('mahjong:ankan_row_tooltip')}
                      >
                        <td className="py-1.5 pe-2">
                          <div className="flex items-center gap-1">
                            <TileView
                              tile={ankan.tile}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                            <span
                              className={`rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                                isLight
                                  ? 'border-violet-600/40 bg-violet-100 text-violet-900'
                                  : 'border-violet-400/50 bg-violet-400/20 text-violet-200'
                              }`}
                            >
                              {t('mahjong:ankan_badge')}
                            </span>
                          </div>
                        </td>
                        <td className="py-1.5 pe-2 font-bold">
                          {ankan.ev_computed ? GRADE_SYMBOLS[ankan.grade] : `S${ankan.shanten}`}
                        </td>
                        <td className="py-1.5 pe-2 text-right font-semibold">
                          {ankan.ev_computed ? (
                            <div>
                              <div>{Math.round(ankan.expected_score).toLocaleString()}</div>
                              {ankan.ev_loss >= 1 && (
                                <div
                                  className={`text-[10px] ${
                                    isLight ? 'text-rose-600' : 'text-rose-300'
                                  }`}
                                >
                                  -{Math.round(ankan.ev_loss)}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {ankan.ev_computed ? `${(ankan.win_prob * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {ankan.ev_computed && ankan.tenpai_prob > 0 ? (
                            onExplainYaku ? (
                              <TenpaiWaitPopover
                                tenpaiProb={ankan.tenpai_prob}
                                action="ankan"
                                tile={ankan.tile}
                                cacheKey={`${explainContextKey}:ankan:${ankan.tile.kind}`}
                                loadBreakdown={() => onExplainYaku('ankan', ankan.tile, null)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : (
                              `${(ankan.tenpai_prob * 100).toFixed(1)}%`
                            )
                          ) : ankan.ev_computed ? (
                            '0.0%'
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {ankan.ev_computed && ankan.avg_win_score > 0 ? (
                            onExplainYaku ? (
                              <AvgWinPopover
                                avgWinScore={ankan.avg_win_score}
                                action="ankan"
                                tile={ankan.tile}
                                cacheKey={`${explainContextKey}:ankan:${ankan.tile.kind}`}
                                loadBreakdown={() => onExplainYaku('ankan', ankan.tile, null)}
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : (
                              Math.round(ankan.avg_win_score).toLocaleString()
                            )
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-1.5 pe-1 text-[11px] opacity-80">
                          {t('mahjong:ankan_ukeire_note')}
                        </td>
                      </tr>
                    );
                  }

                  if (row.kind === 'kita') {
                    const { kita } = row;
                    return (
                      <tr
                        key={row.key}
                        onClick={() => onCallKita?.()}
                        className={`cursor-pointer transition ${
                          isLight
                            ? 'bg-amber-500/12 hover:bg-amber-500/20'
                            : 'bg-amber-400/12 hover:bg-amber-400/20'
                        }`}
                        title={t('mahjong:kita_row_tooltip')}
                      >
                        <td className="py-1.5 pe-2">
                          <div className="flex items-center gap-1">
                            <TileView
                              tile={{ kind: 30, is_red: false }}
                              size="xs"
                              theme={settings.theme}
                              tileSet={settings.tileSet}
                              indicesMode={settings.tileIndices}
                              colorblindMarkers={settings.colorblindMarkers}
                            />
                            <span
                              className={`rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                                isLight
                                  ? 'border-amber-600/40 bg-amber-100 text-amber-900'
                                  : 'border-amber-400/50 bg-amber-400/20 text-amber-200'
                              }`}
                            >
                              {t('mahjong:kita_short')}
                            </span>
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
                                <div
                                  className={`text-[10px] ${
                                    isLight ? 'text-rose-600' : 'text-rose-300'
                                  }`}
                                >
                                  -{Math.round(kita.ev_loss)}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="opacity-45">—</span>
                          )}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {kita.ev_computed ? `${(kita.win_prob * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {kita.ev_computed && kita.tenpai_prob > 0 ? (
                            onExplainYaku ? (
                              <TenpaiWaitPopover
                                tenpaiProb={kita.tenpai_prob}
                                action="kita"
                                tile={{ kind: 30, is_red: false }}
                                cacheKey={`${explainContextKey}:kita:30`}
                                loadBreakdown={() =>
                                  onExplainYaku('kita', { kind: 30, is_red: false }, null)
                                }
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : (
                              `${(kita.tenpai_prob * 100).toFixed(1)}%`
                            )
                          ) : kita.ev_computed ? (
                            '0.0%'
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-1.5 pe-2 text-right">
                          {kita.ev_computed && kita.avg_win_score > 0 ? (
                            onExplainYaku ? (
                              <AvgWinPopover
                                avgWinScore={kita.avg_win_score}
                                action="kita"
                                tile={{ kind: 30, is_red: false }}
                                cacheKey={`${explainContextKey}:kita:30`}
                                loadBreakdown={() =>
                                  onExplainYaku('kita', { kind: 30, is_red: false }, null)
                                }
                                theme={settings.theme}
                                tileSet={settings.tileSet}
                                indicesMode={settings.tileIndices}
                                colorblindMarkers={settings.colorblindMarkers}
                              />
                            ) : (
                              Math.round(kita.avg_win_score).toLocaleString()
                            )
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-1.5 pe-1 text-[11px] opacity-80">
                          {t('mahjong:kita_ukeire_note')}
                        </td>
                      </tr>
                    );
                  }

                  const { cand, riichiDecision: rd, recommendedAction } = row.item;
                  const item = row.item;
                  return (
                    <tr
                      key={row.key}
                      onClick={() => onSelectDiscard(cand.discard)}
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
                              className={`whitespace-nowrap rounded border px-1 py-0.5 text-[9px] font-extrabold leading-none ${
                                recommendedAction === 'riichi'
                                  ? isDoubleRiichiEligible
                                    ? isLight
                                      ? 'border-amber-600/50 bg-amber-100 text-amber-900'
                                      : 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                                    : isLight
                                      ? 'border-rose-600/35 bg-rose-100 text-rose-800'
                                      : 'border-rose-400/50 bg-rose-500/20 text-rose-200'
                                  : isLight
                                    ? 'border-sky-600/35 bg-sky-100 text-sky-800'
                                    : 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                              }`}
                              title={`${riichiBadgeLabel}: ${Math.round(rd.riichi_ev).toLocaleString()} pts vs ${t('mahjong:ev_dama_badge')}: ${Math.round(rd.dama_ev).toLocaleString()} pts`}
                            >
                              {recommendedAction === 'riichi'
                                ? riichiBadgeLabel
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
                          {furitenBadgesEnabled &&
                            (() => {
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
                            {anyOpenEv && cand.open_ev_computed && (
                              <div
                                title={t('mahjong:open_ev_value_tooltip')}
                                className={`text-[10px] font-bold ${
                                  (cand.open_expected_score ?? 0) > item.effectiveEv + 50
                                    ? isLight
                                      ? 'text-teal-700'
                                      : 'text-teal-300'
                                    : 'opacity-65'
                                }`}
                              >
                                ({Math.round(cand.open_expected_score ?? 0).toLocaleString()})
                              </div>
                            )}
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
                        {cand.ev_computed ? (
                          <div>
                            <div>{`${(item.effectiveWinProb * 100).toFixed(1)}%`}</div>
                            {anyOpenEv && cand.open_ev_computed && (
                              <div className="text-[10px] opacity-65">
                                ({((cand.open_win_prob ?? 0) * 100).toFixed(1)}%)
                              </div>
                            )}
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-1.5 pe-2 text-right">
                        <div>
                          {cand.ev_computed && cand.tenpai_prob > 0 ? (
                            onExplainYaku ? (
                              <TenpaiWaitPopover
                                tenpaiProb={cand.tenpai_prob}
                                action="discard"
                                tile={cand.discard}
                                cacheKey={`${explainContextKey}:discard:${tileKey(cand.discard)}:${
                                  rd ? (rd.recommend_riichi ? 'r' : 'd') : 'auto'
                                }`}
                                loadBreakdown={() =>
                                  onExplainYaku(
                                    'discard',
                                    cand.discard,
                                    rd ? !rd.recommend_riichi : null,
                                  )
                                }
                                stanceComparison={
                                  rd
                                    ? {
                                        riichiLabel: riichiBadgeLabel,
                                        riichiValue: rd.riichi_avg_win_score,
                                        damaValue: rd.dama_avg_win_score,
                                        riichiCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:r`,
                                        damaCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:d`,
                                        loadRiichi: () =>
                                          onExplainYaku('discard', cand.discard, false),
                                        loadDama: () =>
                                          onExplainYaku('discard', cand.discard, true),
                                        ...(hasPureDamaDivergence(rd)
                                          ? {
                                              pureDamaValue: rd.pure_dama_avg_win_score ?? 0,
                                              pureDamaCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:pd`,
                                              loadPureDama: () =>
                                                onExplainYaku('discard', cand.discard, true, true),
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
                              `${(cand.tenpai_prob * 100).toFixed(1)}%`
                            )
                          ) : cand.ev_computed ? (
                            '0.0%'
                          ) : (
                            '—'
                          )}
                          {anyOpenEv && cand.open_ev_computed && (
                            <div className="text-[10px] opacity-65">
                              ({((cand.open_tenpai_prob ?? 0) * 100).toFixed(1)}%)
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-1.5 pe-2 text-right">
                        <div>
                          {cand.ev_computed && item.effectiveAvgWinScore > 0 ? (
                            onExplainYaku ? (
                              <AvgWinPopover
                                avgWinScore={item.effectiveAvgWinScore}
                                action="discard"
                                tile={cand.discard}
                                cacheKey={`${explainContextKey}:discard:${tileKey(cand.discard)}:${
                                  rd ? (rd.recommend_riichi ? 'r' : 'd') : 'auto'
                                }`}
                                loadBreakdown={() =>
                                  onExplainYaku(
                                    'discard',
                                    cand.discard,
                                    rd ? !rd.recommend_riichi : null,
                                  )
                                }
                                stanceComparison={
                                  rd
                                    ? {
                                        riichiLabel: riichiBadgeLabel,
                                        riichiValue: rd.riichi_avg_win_score,
                                        damaValue: rd.dama_avg_win_score,
                                        riichiCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:r`,
                                        damaCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:d`,
                                        loadRiichi: () =>
                                          onExplainYaku('discard', cand.discard, false),
                                        loadDama: () =>
                                          onExplainYaku('discard', cand.discard, true),
                                        ...(hasPureDamaDivergence(rd)
                                          ? {
                                              pureDamaValue: rd.pure_dama_avg_win_score ?? 0,
                                              pureDamaCacheKey: `${explainContextKey}:discard:${tileKey(cand.discard)}:pd`,
                                              loadPureDama: () =>
                                                onExplainYaku('discard', cand.discard, true, true),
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
                              Math.round(item.effectiveAvgWinScore).toLocaleString()
                            )
                          ) : (
                            '—'
                          )}
                          {anyOpenEv &&
                            cand.open_ev_computed &&
                            (cand.open_avg_win_score ?? 0) > 0 && (
                              <div className="text-[10px] opacity-65">
                                ({Math.round(cand.open_avg_win_score ?? 0).toLocaleString()})
                              </div>
                            )}
                        </div>
                      </td>
                      <td className="py-1.5 pe-1">
                        <UkeirePopover
                          discard={cand.discard}
                          shantenAfter={cand.shanten}
                          ukeireCount={cand.ukeire_count}
                          ukeireTiles={cand.ukeire_tiles}
                          isFuriten={furitenBadgesEnabled && cand.is_furiten}
                          remainingByKind={displayRemainingByKind}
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
  );
};
