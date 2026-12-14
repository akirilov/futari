/**
 * End-of-hand result overlay inside `PlayView` displaying Tsumo score/yaku breakdown or
 * exhaustive draw status, match summary (Tonpuu/Hanchan), EV loss recap, and Review / Next Hand actions.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { History, Trophy } from 'lucide-react';
import {
  countMistakesInTurns,
  isRiichiAnkanDecisionTurn,
  isTurnAnalyzable,
} from '../../engine/handUtils';
import {
  getKyokuSlot,
  getWindSequence,
  type HandRecord,
  type ScoreResult,
  type TurnLogEntry,
} from '../../engine/types';
import type { AppSettings } from '../../storage/db';

export interface MatchKyokuSummary {
  won: boolean;
  tenpai: boolean;
  score: number;
  evLoss: number;
  evAnalyzed: boolean;
}

interface HandCompletionBannerProps {
  finished: 'win' | 'draw';
  scoreResult: ScoreResult | null;
  currentShanten: number;
  turnLog: TurnLogEntry[];
  totalEvLoss: number;
  finishedRecord: HandRecord | null;
  matchResults: Record<number, MatchKyokuSummary>;
  settings: AppSettings;
  onReviewRecord: (record: HandRecord) => void;
  onNextHand: () => void;
}

export const HandCompletionBanner: React.FC<HandCompletionBannerProps> = ({
  finished,
  scoreResult,
  currentShanten,
  turnLog,
  totalEvLoss,
  finishedRecord,
  matchResults,
  settings,
  onReviewRecord,
  onNextHand,
}) => {
  const { t } = useTranslation(['mahjong', 'common', 'yaku']);

  const analyzedTurns = turnLog.filter(
    (tr) => (!tr.was_riichi_locked || isRiichiAnkanDecisionTurn(tr)) && tr.ev_computed,
  ).length;
  const analyzableTurns = turnLog.filter(
    (tr) => isTurnAnalyzable(tr) || isRiichiAnkanDecisionTurn(tr),
  ).length;
  const mistakeCount = countMistakesInTurns(turnLog);
  const roundedEvLoss = Math.round(totalEvLoss);
  const unanalyzedSummary = !settings.assistEnabled
    ? `${t('mahjong:review_analysis_disabled')}${
        finishedRecord && turnLog.length > 0 ? ` · ${t('mahjong:banner_open_review_hint')}` : ''
      }`
    : analyzableTurns === 0
      ? t('mahjong:banner_no_analyzable_turns')
      : t('mahjong:banner_not_ev_analyzed');

  const isSanma = Boolean(settings.rules.sanma);
  const activeSeq = getWindSequence(settings.windMode, isSanma);
  const isMatchMode = activeSeq !== null;
  const isFinalKyoku = Boolean(activeSeq && settings.windKyokuIndex >= activeSeq.length - 1);
  const nextKyokuSlot =
    activeSeq && !isFinalKyoku
      ? getKyokuSlot(settings.windMode, settings.windKyokuIndex + 1, isSanma)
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
              (
              {settings.windMode === 'tonpuu'
                ? isSanma
                  ? 'E1–E3'
                  : 'E1–E4'
                : isSanma
                  ? 'E1–S3'
                  : 'E1–S4'}
              )
            </span>
            <span className="font-semibold text-emerald-100 tabular-nums">
              {t('mahjong:banner_match_summary', {
                wins: matchWins,
                total: matchSummaryEntries.length || activeSeq.length,
                tenpai: matchTenpai,
                score: matchTotalScore.toLocaleString(),
              })}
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

      {finished === 'win' && scoreResult ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-lg font-extrabold text-amber-300">
              <Trophy className="h-5 w-5" />
              <span>{t('mahjong:status_agari')}</span>
            </div>
            <div className="text-right">
              <div className="text-2xl font-black text-emerald-300 tabular-nums">
                {scoreResult.points.toLocaleString()} {t('mahjong:unit_pts')}
              </div>
              <div className="text-xs text-slate-300 tabular-nums">
                {t('mahjong:banner_han_fu', { han: scoreResult.han, fu: scoreResult.fu })} ·{' '}
                {t(`mahjong:tier_${scoreResult.tier}`, {
                  defaultValue: scoreResult.tier.replace('_', ' ').toUpperCase(),
                })}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {scoreResult.yaku.map((y, idx) => (
              <span
                key={idx}
                className="rounded-md bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 text-xs font-medium text-emerald-200"
              >
                {t(`yaku:${y.yaku}`, { defaultValue: y.yaku })} ({y.han})
              </span>
            ))}
            {scoreResult.dora > 0 && (
              <span className="rounded-md bg-amber-500/20 border border-amber-400/30 px-2 py-0.5 text-xs font-medium text-amber-200">
                {t('yaku:dora')} ({scoreResult.dora})
              </span>
            )}
            {scoreResult.akadora > 0 && (
              <span className="rounded-md bg-rose-500/20 border border-rose-400/30 px-2 py-0.5 text-xs font-medium text-rose-200">
                {t('yaku:akadora')} ({scoreResult.akadora})
              </span>
            )}
            {scoreResult.uradora > 0 && (
              <span className="rounded-md bg-purple-500/20 border border-purple-400/30 px-2 py-0.5 text-xs font-medium text-purple-200">
                {t('yaku:uradora')} ({scoreResult.uradora})
              </span>
            )}
            {(scoreResult.kita_dora ?? 0) > 0 && (
              <span className="rounded-md bg-sky-500/20 border border-sky-400/35 px-2 py-0.5 text-xs font-medium text-sky-200">
                {t('mahjong:kita_dora_pill', { count: scoreResult.kita_dora })}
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
              : t('mahjong:banner_total_ev_loss', {
                  loss: roundedEvLoss > 0 ? `-${roundedEvLoss}` : '0',
                })}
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
                  (
                  {t('mahjong:banner_turns_analyzed', {
                    analyzed: analyzedTurns,
                    total: analyzableTurns,
                  })}
                  )
                </span>
              )}
            </>
          )}
        </span>
        <div className="flex flex-wrap gap-2">
          {finishedRecord && turnLog.length > 0 && (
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
            onClick={onNextHand}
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
};
