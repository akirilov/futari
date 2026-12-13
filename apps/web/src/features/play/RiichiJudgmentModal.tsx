/**
 * Dedicated Riichi (or Double Riichi) vs. Optimal Dama / Pure Dama comparison modal
 * invoked from the PlayView "Riichi?" action button.
 */

import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { RiichiDecisionResult, ThemeId } from '../../engine/types';
import { hasPureDamaDivergence } from '../../engine/riichiAnalysis';

interface RiichiJudgmentModalProps {
  decision: RiichiDecisionResult;
  isDoubleRiichi?: boolean;
  showFuritenBadges?: boolean;
  theme?: ThemeId;
  onClose: () => void;
}

export const RiichiJudgmentModal: React.FC<RiichiJudgmentModalProps> = ({
  decision,
  isDoubleRiichi = false,
  showFuritenBadges = true,
  theme = 'dark',
  onClose,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const isLight = theme === 'light';
  const bestEv = Math.max(decision.riichi_ev, decision.dama_ev);
  const diffPts = Math.round(Math.abs(decision.ev_diff));
  const pureDamaLoss = Math.round(Math.max(0, bestEv - (decision.pure_dama_ev ?? 0)));

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        isDoubleRiichi ? t('mahjong:riichi_modal_title_double') : t('mahjong:riichi_modal_title')
      }
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="futari-panel w-full max-w-lg p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-bold">
              {isDoubleRiichi
                ? t('mahjong:riichi_modal_title_double')
                : t('mahjong:riichi_modal_title')}
            </h3>
            {showFuritenBadges && decision.is_furiten && (
              <span className="rounded-full border border-amber-400/60 bg-amber-400 px-2 py-0.5 text-[10px] font-extrabold tracking-wide text-slate-950">
                {t('mahjong:furiten_badge')}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="futari-btn-secondary px-2 py-1 text-xs"
          >
            {t('common:btn_close')}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 tabular-nums">
          <div
            className={`min-w-0 rounded-xl border p-3.5 ${
              decision.recommend_riichi
                ? isLight
                  ? 'border-emerald-600/50 bg-emerald-500/12'
                  : 'border-emerald-400 bg-emerald-500/15'
                : 'border-[var(--border-subtle)] bg-[var(--input-bg)]'
            }`}
          >
            <div className="text-xs font-bold uppercase opacity-75">
              {isDoubleRiichi
                ? t('mahjong:riichi_option_double_riichi')
                : t('mahjong:riichi_option_riichi')}
            </div>
            <div
              className={`mt-1 text-2xl font-black ${
                isLight ? 'text-emerald-700' : 'text-emerald-300'
              }`}
            >
              {Math.round(decision.riichi_ev).toLocaleString()} {t('mahjong:unit_pts')}
            </div>
            {!decision.recommend_riichi && diffPts >= 1 && (
              <div
                className={`text-xs font-semibold ${isLight ? 'text-rose-700' : 'text-rose-400'}`}
              >
                -{diffPts.toLocaleString()} EV
              </div>
            )}
            <div className="mt-2 space-y-1 text-xs opacity-85">
              <div>
                {t('mahjong:col_win_prob')}: {(decision.riichi_win_prob * 100).toFixed(2)}%
              </div>
              <div>
                {t('mahjong:col_avg_score')}:{' '}
                {Math.round(decision.riichi_avg_win_score).toLocaleString()}
              </div>
              {Math.round(decision.riichi_stick_cost ?? 0) >= 1 && (
                <div className={isLight ? 'text-rose-700' : 'text-rose-300'}>
                  {t('mahjong:riichi_stick_cost_line', {
                    cost: Math.round(decision.riichi_stick_cost ?? 0).toLocaleString(),
                  })}
                </div>
              )}
            </div>
          </div>

          <div
            className={`min-w-0 rounded-xl border p-3.5 ${
              !decision.recommend_riichi
                ? isLight
                  ? 'border-emerald-600/50 bg-emerald-500/12'
                  : 'border-emerald-400 bg-emerald-500/15'
                : 'border-[var(--border-subtle)] bg-[var(--input-bg)]'
            }`}
          >
            <div className="text-xs font-bold uppercase opacity-75">
              {t('mahjong:riichi_option_dama')}
            </div>
            <div
              className={`mt-1 text-2xl font-black ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
            >
              {Math.round(decision.dama_ev).toLocaleString()} {t('mahjong:unit_pts')}
            </div>
            {decision.recommend_riichi && diffPts >= 1 && (
              <div
                className={`text-xs font-semibold ${isLight ? 'text-rose-700' : 'text-rose-400'}`}
              >
                -{diffPts.toLocaleString()} EV
              </div>
            )}
            <div className="mt-2 space-y-1 text-xs opacity-85">
              <div>
                {t('mahjong:col_win_prob')}: {(decision.dama_win_prob * 100).toFixed(2)}%
              </div>
              <div>
                {t('mahjong:col_avg_score')}:{' '}
                {Math.round(decision.dama_avg_win_score).toLocaleString()}
              </div>
              {Math.round(decision.dama_stick_cost ?? 0) >= 1 && (
                <div
                  title={t('mahjong:dama_future_stick_tooltip')}
                  className={isLight ? 'text-rose-700' : 'text-rose-300'}
                >
                  {t('mahjong:riichi_stick_cost_line', {
                    cost: Math.round(decision.dama_stick_cost ?? 0).toLocaleString(),
                  })}
                </div>
              )}
              {hasPureDamaDivergence(decision) && (
                <div className="mt-2 border-t border-[var(--border-subtle)] pt-2 text-[11px] opacity-85">
                  <div className="flex items-start justify-between gap-2">
                    <span title={t('mahjong:pure_dama_tooltip')} className="font-semibold">
                      {t('mahjong:pure_dama_label')}
                    </span>
                    <div className="text-right leading-tight">
                      <div className={`font-bold ${isLight ? 'text-sky-800' : 'text-sky-200'}`}>
                        {Math.round(decision.pure_dama_ev ?? 0).toLocaleString()}{' '}
                        {t('mahjong:unit_pts')}
                      </div>
                      {pureDamaLoss >= 1 ? (
                        <div
                          className={`text-[10px] font-semibold ${
                            isLight ? 'text-rose-700' : 'text-rose-400'
                          }`}
                        >
                          -{pureDamaLoss.toLocaleString()} EV
                        </div>
                      ) : (
                        <div className="text-[10px] font-semibold opacity-65">±0 EV</div>
                      )}
                    </div>
                  </div>
                  <div className="mt-0.5 text-[10px] opacity-80">
                    {t('mahjong:riichi_win_short', {
                      win: ((decision.pure_dama_win_prob ?? 0) * 100).toFixed(1),
                    })}{' '}
                    ·{' '}
                    {t('mahjong:riichi_avg_short', {
                      avg:
                        (decision.pure_dama_avg_win_score ?? 0) > 0
                          ? Math.round(decision.pure_dama_avg_win_score ?? 0).toLocaleString()
                          : '—',
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <div
          className={`mt-4 rounded-lg px-3 py-2 text-center text-sm font-bold ${
            isLight
              ? 'border border-amber-500/40 bg-amber-100/80 text-amber-950'
              : 'bg-white/10 text-amber-200'
          }`}
        >
          {decision.recommend_riichi
            ? t(
                isDoubleRiichi
                  ? 'mahjong:riichi_recommend_double_riichi'
                  : 'mahjong:riichi_recommend_riichi',
                {
                  diff: Math.round(Math.abs(decision.ev_diff)),
                },
              )
            : t('mahjong:riichi_recommend_dama', {
                diff: Math.round(Math.abs(decision.ev_diff)),
              })}
        </div>
      </div>
    </div>
  );
};
