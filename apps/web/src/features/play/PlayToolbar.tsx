/**
 * Top control bar for `PlayView`: 4P/3P selector, 4 Deck Modes, Classic/Realistic engine switch
 * with contextual help popovers, Undo/Redo, MPSZ/Position/Quiz share buttons, and Next Hand.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Copy,
  HelpCircle,
  History,
  Link2,
  RotateCcw,
  RotateCw,
  Share2,
  SkipForward,
  X,
} from 'lucide-react';
import { getWindSequence, type HandRecord } from '../../engine/types';
import { effectiveEvModel, type AppSettings } from '../../storage/db';

export type ModeHelpId = 'normal' | 'realistic_4p' | 'chinitsu' | 'honitsu' | 'kokushi';

interface PlayToolbarProps {
  settings: AppSettings;
  openModeHelp: ModeHelpId | null;
  canUndo: boolean;
  canRedo: boolean;
  lastSavedRecord: HandRecord | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onOpenModeHelp: (id: ModeHelpId) => void;
  onScheduleCloseModeHelp: () => void;
  onCancelCloseModeHelp: () => void;
  onToggleModeHelp: (id: ModeHelpId) => void;
  onCloseModeHelp: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onCopyMpsz: () => void;
  onSharePosition: () => void;
  onShareQuiz: () => void;
  onReviewRecord: (record: HandRecord) => void;
  onNextHand: () => void;
}

export const PlayToolbar: React.FC<PlayToolbarProps> = ({
  settings,
  openModeHelp,
  canUndo,
  canRedo,
  lastSavedRecord,
  onUpdateSettings,
  onOpenModeHelp,
  onScheduleCloseModeHelp,
  onCancelCloseModeHelp,
  onToggleModeHelp,
  onCloseModeHelp,
  onUndo,
  onRedo,
  onCopyMpsz,
  onSharePosition,
  onShareQuiz,
  onReviewRecord,
  onNextHand,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const isSanma = Boolean(settings.rules.sanma);
  const isNormalMode = settings.rules.mode === 'normal';
  const activeEvModel = effectiveEvModel(settings);
  const isRealisticActive = activeEvModel === 'realistic_4p';

  const handleSetSanma = (nextSanma: boolean) => {
    if (nextSanma === isSanma) return;
    const nextSeatWind =
      nextSanma && settings.rules.seat_wind === 'north' ? 'west' : settings.rules.seat_wind;
    const nextSeq = getWindSequence(settings.windMode, nextSanma);
    const nextKyokuIndex = nextSeq
      ? Math.min(settings.windKyokuIndex, nextSeq.length - 1)
      : settings.windKyokuIndex;
    const nextSlot = nextSeq ? nextSeq[nextKyokuIndex] : null;
    onUpdateSettings({
      windKyokuIndex: nextKyokuIndex,
      rules: {
        ...settings.rules,
        sanma: nextSanma,
        round_wind: nextSlot ? nextSlot.roundWind : settings.rules.round_wind,
        seat_wind: nextSlot ? nextSlot.seatWind : nextSeatWind,
      },
    });
  };

  const modeItems: {
    id: Exclude<ModeHelpId, 'realistic_4p'>;
    label: string;
    active: boolean;
    onSelect: () => void;
  }[] = [
    {
      id: 'normal',
      label: isSanma ? t('mahjong:mode_normal_3p') : t('mahjong:mode_normal'),
      active: settings.rules.mode === 'normal',
      onSelect: () =>
        onUpdateSettings({
          rules: { ...settings.rules, mode: 'normal' },
        }),
    },
    {
      id: 'chinitsu',
      label: t('mahjong:mode_chinitsu'),
      active: settings.rules.mode === 'chinitsu',
      onSelect: () =>
        onUpdateSettings({
          rules: { ...settings.rules, mode: 'chinitsu' },
        }),
    },
    {
      id: 'honitsu',
      label: t('mahjong:mode_honitsu'),
      active: settings.rules.mode === 'honitsu',
      onSelect: () =>
        onUpdateSettings({
          rules: { ...settings.rules, mode: 'honitsu' },
        }),
    },
    {
      id: 'kokushi',
      label: t('mahjong:mode_kokushi'),
      active: settings.rules.mode === 'kokushi',
      onSelect: () =>
        onUpdateSettings({
          rules: { ...settings.rules, mode: 'kokushi' },
        }),
    },
  ];

  const isLight = settings.theme === 'light';

  return (
    <div className="futari-panel relative z-30 flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {/* 4P | 3P Player-Count Segmented Toggle */}
        <div
          role="group"
          aria-label={t('mahjong:players_toggle_label')}
          className={`inline-flex h-7 items-stretch overflow-hidden rounded-lg border p-0.5 ${
            isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
          }`}
        >
          <button
            type="button"
            aria-pressed={!isSanma}
            onClick={() => handleSetSanma(false)}
            title={t('mahjong:players_4p_title')}
            className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
              !isSanma
                ? 'bg-emerald-400 text-slate-950 shadow-sm'
                : isLight
                  ? 'text-slate-700 hover:bg-slate-900/10'
                  : 'text-slate-200/80 hover:bg-white/10'
            }`}
          >
            4P
          </button>
          <button
            type="button"
            aria-pressed={isSanma}
            onClick={() => handleSetSanma(true)}
            title={t('mahjong:players_3p_title')}
            className={`inline-flex items-center rounded-md px-2 text-xs font-extrabold leading-none transition cursor-pointer ${
              isSanma
                ? 'bg-amber-400 text-slate-950 shadow-sm'
                : isLight
                  ? 'text-slate-700 hover:bg-slate-900/10'
                  : 'text-slate-200/80 hover:bg-white/10'
            }`}
          >
            3P
          </button>
        </div>

        <span
          className={`mx-0.5 h-5 w-px ${isLight ? 'bg-slate-900/15' : 'bg-white/15'}`}
          aria-hidden="true"
        />

        {modeItems.map((item) => (
          <div key={item.id} className="inline-flex h-7 items-stretch" data-mode-help>
            <button
              type="button"
              onClick={item.onSelect}
              className={`inline-flex h-full items-center rounded-l-lg px-2.5 text-xs font-semibold leading-none transition cursor-pointer ${
                item.active
                  ? 'bg-emerald-500 text-slate-950 shadow'
                  : isLight
                    ? 'bg-slate-900/6 hover:bg-slate-900/12'
                    : 'bg-white/5 hover:bg-white/15'
              }`}
            >
              {item.label}
            </button>
            <button
              type="button"
              aria-label={t('mahjong:mode_about_aria', { label: item.label })}
              aria-expanded={openModeHelp === item.id}
              onPointerEnter={(e) => {
                if (e.pointerType !== 'touch') {
                  onOpenModeHelp(item.id);
                }
              }}
              onPointerLeave={(e) => {
                if (e.pointerType !== 'touch') {
                  onScheduleCloseModeHelp();
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                onToggleModeHelp(item.id);
              }}
              className={`inline-flex h-full items-center justify-center rounded-r-lg border-l border-black/15 px-1.5 text-xs font-bold leading-none transition cursor-pointer ${
                item.active
                  ? 'bg-emerald-600/90 text-slate-950 hover:bg-emerald-400'
                  : isLight
                    ? 'bg-slate-900/10 hover:bg-slate-900/18'
                    : 'bg-white/10 hover:bg-white/20'
              }`}
            >
              <HelpCircle className="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
        ))}

        <span
          className={`mx-0.5 h-5 w-px ${isLight ? 'bg-slate-900/15' : 'bg-white/15'}`}
          aria-hidden="true"
        />

        {/* Realistic | Classic Analysis Engine Segmented Toggle */}
        <div className="inline-flex h-7 items-stretch" data-mode-help>
          <div
            role="group"
            aria-label={t('mahjong:analysis_toggle_label')}
            className={`inline-flex h-full items-stretch overflow-hidden rounded-l-lg border p-0.5 ${
              isLight ? 'border-slate-900/15 bg-slate-900/5' : 'border-white/15 bg-black/25'
            }`}
          >
            <button
              type="button"
              aria-pressed={isRealisticActive}
              disabled={!isNormalMode}
              onClick={() => onUpdateSettings({ evModel: 'realistic_4p' })}
              title={
                isNormalMode
                  ? isSanma
                    ? t('mahjong:mode_help_realistic_3p_title')
                    : t('mahjong:mode_help_realistic_4p_title')
                  : t('mahjong:analysis_realistic_normal_only')
              }
              className={`inline-flex items-center rounded-md px-2 text-xs font-bold leading-none transition ${
                isRealisticActive
                  ? 'bg-sky-400 text-slate-950 shadow-sm cursor-pointer'
                  : isNormalMode
                    ? isLight
                      ? 'text-slate-700 hover:bg-slate-900/10 cursor-pointer'
                      : 'text-slate-200/80 hover:bg-white/10 cursor-pointer'
                    : isLight
                      ? 'text-slate-400 cursor-not-allowed'
                      : 'text-slate-400/45 cursor-not-allowed'
              }`}
            >
              {t('mahjong:analysis_realistic_short')}
            </button>
            <button
              type="button"
              aria-pressed={!isRealisticActive}
              onClick={() => onUpdateSettings({ evModel: 'solo' })}
              title={t('mahjong:mode_help_normal_title')}
              className={`inline-flex items-center rounded-md px-2 text-xs font-bold leading-none transition cursor-pointer ${
                !isRealisticActive
                  ? 'bg-emerald-500 text-slate-950 shadow-sm'
                  : isLight
                    ? 'text-slate-700 hover:bg-slate-900/10'
                    : 'text-slate-200/80 hover:bg-white/10'
              }`}
            >
              {t('mahjong:analysis_classic_short')}
            </button>
          </div>
          <button
            type="button"
            aria-label={t('mahjong:analysis_toggle_label')}
            aria-expanded={openModeHelp === 'realistic_4p'}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'touch') {
                onOpenModeHelp('realistic_4p');
              }
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'touch') {
                onScheduleCloseModeHelp();
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              onToggleModeHelp('realistic_4p');
            }}
            className={`inline-flex h-full items-center justify-center rounded-r-lg border border-l-0 px-1.5 text-xs font-bold leading-none transition cursor-pointer ${
              isLight ? 'border-slate-900/15' : 'border-white/15'
            } ${
              isRealisticActive
                ? 'bg-sky-500/85 text-slate-950 hover:bg-sky-400'
                : isLight
                  ? 'bg-slate-900/10 hover:bg-slate-900/18'
                  : 'bg-white/10 hover:bg-white/20'
            }`}
          >
            <HelpCircle className="h-3.5 w-3.5 shrink-0" />
          </button>
        </div>
      </div>

      {openModeHelp && (
        <div
          role="tooltip"
          data-mode-help
          onMouseEnter={onCancelCloseModeHelp}
          onMouseLeave={onScheduleCloseModeHelp}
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
              {isSanma && openModeHelp === 'realistic_4p'
                ? t('mahjong:mode_help_realistic_3p_title')
                : t(`mahjong:mode_help_${openModeHelp}_title`)}
            </span>
            <button
              type="button"
              onClick={onCloseModeHelp}
              aria-label={t('common:btn_close')}
              className="rounded p-0.5 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="leading-relaxed text-slate-200/95">
            {isSanma && openModeHelp === 'realistic_4p'
              ? t('mahjong:mode_help_realistic_3p_body')
              : isSanma &&
                  (openModeHelp === 'normal' ||
                    openModeHelp === 'chinitsu' ||
                    openModeHelp === 'honitsu')
                ? t(`mahjong:mode_help_${openModeHelp}_3p_body`)
                : t(`mahjong:mode_help_${openModeHelp}_body`)}
          </p>
          {openModeHelp === 'realistic_4p' &&
            isRealisticActive &&
            settings.realisticBannerDismissed && (
              <button
                type="button"
                onClick={() => {
                  onUpdateSettings({ realisticBannerDismissed: false });
                  onCloseModeHelp();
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
          onClick={onUndo}
          disabled={!canUndo}
          title={t('mahjong:play_prev_turn_tooltip')}
          className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('common:btn_undo')}
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          title={t('mahjong:play_next_turn_tooltip')}
          className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs disabled:opacity-40"
        >
          <RotateCw className="h-3.5 w-3.5" />
          {t('common:btn_redo')}
        </button>
        <button
          type="button"
          onClick={onCopyMpsz}
          className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
        >
          <Copy className="h-3.5 w-3.5" />
          {t('common:btn_copy_mpsz')}
        </button>
        <button
          type="button"
          onClick={onSharePosition}
          className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
        >
          <Link2 className="h-3.5 w-3.5" />
          {t('common:btn_share_position')}
        </button>
        <button
          type="button"
          onClick={onShareQuiz}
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
          onClick={onNextHand}
          className="futari-btn-primary inline-flex items-center gap-1 px-3 py-1 text-xs"
        >
          <SkipForward className="h-3.5 w-3.5" />
          {t('common:btn_new_hand')} (F2)
        </button>
      </div>
    </div>
  );
};
