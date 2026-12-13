/**
 * Interactive round/seat wind indicator badge and table-wind progression modal
 * supporting Fixed, Random, Tonpuu (4P/3P), and Hanchan (4P/3P) match loops.
 */

import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Crown, RotateCcw, Shuffle, X } from 'lucide-react';
import {
  getKyokuSlot,
  getWindSequence,
  pickRandomWinds,
  type ThemeId,
  type TileIndicesMode,
  type TileSetId,
  type Wind,
  type WindProgressionMode,
} from '../engine/types';
import { TileView } from './TileView';

const WIND_META: Record<Wind, { kanji: string; tileKind: number }> = {
  east: { kanji: '東', tileKind: 27 },
  south: { kanji: '南', tileKind: 28 },
  west: { kanji: '西', tileKind: 29 },
  north: { kanji: '北', tileKind: 30 },
};

const ROUND_WIND_OPTIONS: Wind[] = ['east', 'south'];
const SEAT_WIND_OPTIONS: Wind[] = ['east', 'south', 'west', 'north'];

export interface TableWindBadgeProps {
  roundWind: Wind;
  seatWind: Wind;
  windMode?: WindProgressionMode;
  windKyokuIndex?: number;
  sanma?: boolean;
  onClick?: () => void;
}

export const TableWindBadge: React.FC<TableWindBadgeProps> = ({
  roundWind,
  seatWind,
  windMode = 'fixed',
  windKyokuIndex = 0,
  sanma = false,
  onClick,
}) => {
  const { t } = useTranslation(['mahjong']);
  const isDealer = seatWind === 'east';
  const isDoubleWind = roundWind === seatWind;
  const roundMeta = WIND_META[roundWind];
  const seatMeta = WIND_META[seatWind];
  const kyokuSlot = getKyokuSlot(windMode, windKyokuIndex, sanma);
  const seq = getWindSequence(windMode, sanma);
  const isAllLast = Boolean(seq && windKyokuIndex >= seq.length - 1);

  const roundName = t(`mahjong:wind_${roundWind}`);
  const seatName = t(`mahjong:wind_${seatWind}`);

  const content = (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 sm:gap-x-2">
        {windMode === 'random' && (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-violet-400/50 bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-bold text-violet-200"
            title={t('mahjong:wind_random_tooltip')}
          >
            <Shuffle className="h-2.5 w-2.5" aria-hidden="true" />
            {t('mahjong:wind_mode_random')}
          </span>
        )}
        {kyokuSlot && seq && (
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-extrabold tabular-nums ${
              isAllLast
                ? 'border-amber-400/60 bg-amber-500/25 text-amber-200'
                : 'border-emerald-400/45 bg-emerald-500/20 text-emerald-200'
            }`}
            title={
              windMode === 'tonpuu'
                ? t('mahjong:wind_tonpuu_tooltip', {
                    label: kyokuSlot.fullLabel,
                    index: windKyokuIndex + 1,
                    total: seq.length,
                  })
                : t('mahjong:wind_hanchan_tooltip', {
                    label: kyokuSlot.fullLabel,
                    index: windKyokuIndex + 1,
                    total: seq.length,
                  })
            }
          >
            <span>
              {windMode === 'tonpuu'
                ? t('mahjong:wind_tonpuu_short')
                : t('mahjong:wind_hanchan_short')}
            </span>
            <span>·</span>
            <span>{kyokuSlot.shortLabel}</span>
            {isAllLast && <span className="opacity-90">(AL)</span>}
          </span>
        )}
        {/* Round (Prevalent) Wind */}
        <div className="flex items-center gap-1 sm:gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-300/80">
            {t('mahjong:wind_round_short')}
          </span>
          <span
            className="inline-flex h-5 w-5 sm:h-6 sm:w-6 items-center justify-center rounded-md bg-slate-100 text-xs sm:text-sm font-black leading-none text-slate-900 shadow-sm ring-1 ring-black/20"
            aria-hidden="true"
          >
            {roundMeta.kanji}
          </span>
          <span className="text-xs font-bold text-white">{roundName}</span>
        </div>

        <span className="h-4 sm:h-5 w-px bg-white/15" aria-hidden="true" />

        {/* Seat (Player) Wind + Dealer / Non-Dealer Role */}
        <div className="flex items-center gap-1 sm:gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-300/80">
            {t('mahjong:wind_seat_short')}
          </span>
          <span
            className={`inline-flex h-5 w-5 sm:h-6 sm:w-6 items-center justify-center rounded-md text-xs sm:text-sm font-black leading-none shadow-sm ring-1 ring-black/20 ${
              isDealer ? 'bg-amber-300 text-slate-950' : 'bg-sky-200 text-slate-950'
            }`}
            aria-hidden="true"
          >
            {seatMeta.kanji}
          </span>
          <span className="text-xs font-bold text-white">{seatName}</span>
          {isDealer ? (
            <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-400/50 bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">
              <Crown className="h-2.5 w-2.5" aria-hidden="true" />
              {t('mahjong:wind_dealer')}
            </span>
          ) : (
            <span className="rounded-full border border-white/15 bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-slate-200">
              {t('mahjong:wind_non_dealer')}
            </span>
          )}
          {isDoubleWind && (
            <span
              className="rounded-full border border-emerald-400/40 bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200"
              title={t('mahjong:wind_double_tooltip', { wind: roundName })}
            >
              2×
            </span>
          )}
        </div>
      </div>

      {onClick && (
        <ChevronDown
          className="h-3.5 w-3.5 shrink-0 text-slate-300/75 transition-transform group-hover:translate-y-0.5 group-hover:text-emerald-300"
          aria-hidden="true"
        />
      )}
    </>
  );

  const label = `${t('mahjong:rule_round_wind')}: ${roundName}, ${t('mahjong:rule_seat_wind')}: ${seatName} (${
    isDealer ? t('mahjong:wind_dealer') : t('mahjong:wind_non_dealer')
  })${onClick ? ` — ${t('mahjong:wind_modal_hint')}` : ''}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={t('mahjong:wind_modal_hint')}
        aria-label={label}
        className="group inline-flex max-w-full items-center gap-1.5 sm:gap-2 rounded-xl border border-white/20 bg-black/35 px-2 sm:px-2.5 py-1.5 text-left shadow-sm transition hover:border-emerald-400/60 hover:bg-black/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 cursor-pointer"
      >
        {content}
      </button>
    );
  }

  return (
    <div
      aria-label={label}
      className="inline-flex max-w-full items-center gap-1.5 sm:gap-2 rounded-xl border border-white/15 bg-black/35 px-2 sm:px-2.5 py-1.5"
    >
      {content}
    </div>
  );
};

export interface TableWindModalProps {
  roundWind: Wind;
  seatWind: Wind;
  windMode: WindProgressionMode;
  windKyokuIndex: number;
  sanma?: boolean;
  theme: ThemeId;
  tileSet?: TileSetId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
  onChange: (next: {
    round_wind: Wind;
    seat_wind: Wind;
    windMode?: WindProgressionMode;
    windKyokuIndex?: number;
    resetMatch?: boolean;
  }) => void;
  onClose: () => void;
}

export const TableWindModal: React.FC<TableWindModalProps> = ({
  roundWind,
  seatWind,
  windMode,
  windKyokuIndex,
  sanma = false,
  theme,
  tileSet,
  indicesMode,
  colorblindMarkers,
  onChange,
  onClose,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const isDealer = seatWind === 'east';
  const isDoubleWind = roundWind === seatWind;
  const roundName = t(`mahjong:wind_${roundWind}`);
  const seatName = t(`mahjong:wind_${seatWind}`);
  const activeSeq = getWindSequence(windMode, sanma);
  const seatOptions: Wind[] = sanma ? ['east', 'south', 'west'] : SEAT_WIND_OPTIONS;

  const selectMode = (mode: WindProgressionMode, forceRestart = false) => {
    if (mode === 'fixed') {
      onChange({ round_wind: roundWind, seat_wind: seatWind, windMode: 'fixed' });
      return;
    }
    if (mode === 'random') {
      const rolled = pickRandomWinds(sanma);
      onChange({ ...rolled, windMode: 'random' });
      return;
    }
    if (windMode === mode && !forceRestart) {
      return;
    }
    const seq = getWindSequence(mode, sanma)!;
    const first = seq[0];
    onChange({
      round_wind: first.roundWind,
      seat_wind: first.seatWind,
      windMode: mode,
      windKyokuIndex: 0,
      resetMatch: true,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="futari-wind-modal-title"
      onClick={onClose}
    >
      <div
        className="futari-panel max-h-[92vh] w-full max-w-md space-y-4 overflow-y-auto p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 id="futari-wind-modal-title" className="text-base font-bold">
              {t('mahjong:wind_modal_title')}
            </h3>
            <p className="text-xs opacity-70">{t('mahjong:wind_modal_sub')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:btn_close')}
            className="futari-btn-secondary inline-flex h-8 w-8 items-center justify-center p-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Game Format / Progression Mode */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider opacity-75">
              {t('mahjong:wind_progression_label')}
            </span>
            {windMode === 'random' && (
              <button
                type="button"
                onClick={() => selectMode('random')}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold cursor-pointer ${
                  theme === 'light'
                    ? 'border-violet-600/35 bg-violet-100 text-violet-900 hover:bg-violet-200'
                    : 'border-violet-400/40 bg-violet-500/15 text-violet-200 hover:bg-violet-500/25'
                }`}
              >
                <Shuffle className="h-3 w-3" />
                {t('mahjong:wind_reroll')}
              </button>
            )}
            {activeSeq && windKyokuIndex > 0 && (
              <button
                type="button"
                onClick={() => selectMode(windMode, true)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--input-bg)] px-2 py-0.5 text-[11px] font-semibold hover:opacity-85 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                {t('mahjong:wind_restart_e1')}
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            {(
              [
                {
                  id: 'fixed' as const,
                  label: t('mahjong:wind_mode_fixed'),
                  sub: t('mahjong:wind_mode_fixed_sub'),
                },
                {
                  id: 'random' as const,
                  label: t('mahjong:wind_mode_random'),
                  sub: t('mahjong:wind_mode_random_sub'),
                },
                {
                  id: 'tonpuu' as const,
                  label: sanma ? t('mahjong:wind_mode_tonpuu_3p') : t('mahjong:wind_mode_tonpuu'),
                  sub: sanma
                    ? t('mahjong:wind_mode_tonpuu_3p_sub')
                    : t('mahjong:wind_mode_tonpuu_sub'),
                },
                {
                  id: 'hanchan' as const,
                  label: sanma ? t('mahjong:wind_mode_hanchan_3p') : t('mahjong:wind_mode_hanchan'),
                  sub: sanma
                    ? t('mahjong:wind_mode_hanchan_3p_sub')
                    : t('mahjong:wind_mode_hanchan_sub'),
                },
              ] as const
            ).map((opt) => {
              const active = windMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectMode(opt.id)}
                  className={`rounded-xl border px-3 py-2 text-left transition cursor-pointer ${
                    active
                      ? opt.id === 'random'
                        ? 'border-violet-400 bg-violet-500/20 ring-1 ring-violet-400/50'
                        : 'border-emerald-400 bg-emerald-500/20 ring-1 ring-emerald-400/50'
                      : 'border-[var(--border-subtle)] bg-[var(--input-bg)] hover:border-emerald-400/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-bold">
                    {opt.id === 'random' && (
                      <Shuffle
                        className={`h-3.5 w-3.5 ${theme === 'light' ? 'text-violet-700' : 'text-violet-300'}`}
                      />
                    )}
                    <span>{opt.label}</span>
                  </div>
                  <div className="mt-0.5 text-[10px] opacity-70">{opt.sub}</div>
                </button>
              );
            })}
          </div>

          {activeSeq && (
            <div className="flex flex-wrap gap-1 pt-0.5 tabular-nums">
              {activeSeq.map((slot, idx) => {
                const isCurrent = idx === windKyokuIndex;
                const isPast = idx < windKyokuIndex;
                return (
                  <button
                    key={slot.shortLabel}
                    type="button"
                    onClick={() =>
                      onChange({
                        round_wind: slot.roundWind,
                        seat_wind: slot.seatWind,
                        windMode,
                        windKyokuIndex: idx,
                      })
                    }
                    title={t('mahjong:wind_slot_tooltip', {
                      label: slot.fullLabel,
                      seat: t(`mahjong:wind_${slot.seatWind}`),
                    })}
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-bold transition cursor-pointer ${
                      isCurrent
                        ? 'border-emerald-400 bg-emerald-500 text-slate-950 shadow'
                        : isPast
                          ? theme === 'light'
                            ? 'border-emerald-600/30 bg-emerald-100 text-emerald-900'
                            : 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200/80'
                          : 'border-[var(--border-subtle)] bg-[var(--input-bg)] opacity-75 hover:opacity-100'
                    }`}
                  >
                    {slot.shortLabel}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Round Wind Picker */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider opacity-75">
              {t('mahjong:rule_round_wind')}
            </span>
            <span className="text-[11px] opacity-60">{t('mahjong:wind_round_hint')}</span>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            {ROUND_WIND_OPTIONS.map((w) => {
              const selected = roundWind === w;
              const meta = WIND_META[w];
              return (
                <button
                  key={w}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    onChange({ round_wind: w, seat_wind: seatWind, windMode: 'fixed' })
                  }
                  className={`flex items-center gap-3 rounded-xl border p-3 text-left transition cursor-pointer ${
                    selected
                      ? 'border-emerald-400 bg-emerald-500/20 ring-1 ring-emerald-400/50'
                      : 'border-[var(--border-subtle)] bg-[var(--input-bg)] hover:border-emerald-400/40'
                  }`}
                >
                  <TileView
                    tile={{ kind: meta.tileKind, is_red: false }}
                    size="sm"
                    theme={theme}
                    tileSet={tileSet}
                    indicesMode={indicesMode}
                    colorblindMarkers={colorblindMarkers}
                  />
                  <div>
                    <div className="text-sm font-bold">{t(`mahjong:wind_${w}`)}</div>
                    <div className="text-[11px] opacity-70">
                      {w === 'east'
                        ? sanma
                          ? 'Tonpuusen / E1–E3'
                          : 'Tonpuusen / E1–E4'
                        : sanma
                          ? 'Hanchan / S1–S3'
                          : 'Hanchan / S1–S4'}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Seat Wind Picker */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider opacity-75">
              {t('mahjong:rule_seat_wind')}
            </span>
            <span className="text-[11px] opacity-60">{t('mahjong:wind_seat_hint')}</span>
          </div>
          <div className={`grid gap-2.5 ${sanma ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4'}`}>
            {seatOptions.map((w) => {
              const selected = seatWind === w;
              const dealer = w === 'east';
              const meta = WIND_META[w];
              return (
                <button
                  key={w}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    onChange({ round_wind: roundWind, seat_wind: w, windMode: 'fixed' })
                  }
                  className={`flex flex-col items-center gap-1.5 rounded-xl border p-2.5 text-center transition cursor-pointer ${
                    selected
                      ? dealer
                        ? 'border-amber-400 bg-amber-500/20 ring-1 ring-amber-400/50'
                        : 'border-sky-400 bg-sky-500/20 ring-1 ring-sky-400/50'
                      : 'border-[var(--border-subtle)] bg-[var(--input-bg)] hover:border-emerald-400/40'
                  }`}
                >
                  <TileView
                    tile={{ kind: meta.tileKind, is_red: false }}
                    size="sm"
                    theme={theme}
                    tileSet={tileSet}
                    indicesMode={indicesMode}
                    colorblindMarkers={colorblindMarkers}
                  />
                  <div className="text-xs font-bold">{t(`mahjong:wind_${w}`)}</div>
                  {dealer ? (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">
                      <Crown className="h-2.5 w-2.5" aria-hidden="true" />
                      {t('mahjong:wind_dealer')}
                    </span>
                  ) : (
                    <span className="text-[10px] opacity-65">{t('mahjong:wind_non_dealer')}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Active Effect Summary */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] px-3.5 py-2.5 text-xs space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 font-semibold">
            <span>
              {roundName} {t('mahjong:wind_round_short')}
            </span>
            <span className="opacity-50">·</span>
            <span>
              {seatName} {t('mahjong:wind_seat_short')} (
              {isDealer
                ? `${t('mahjong:wind_dealer')}, 1.5× ${t('mahjong:unit_pts')}`
                : t('mahjong:wind_non_dealer')}
              )
            </span>
          </div>
          <div className="text-[11px] opacity-75">
            {isDoubleWind
              ? t('mahjong:wind_double_summary', {
                  wind: roundName,
                  kanji: WIND_META[roundWind].kanji,
                })
              : t('mahjong:wind_single_summary', {
                  round: roundName,
                  rKanji: WIND_META[roundWind].kanji,
                  seat: seatName,
                  sKanji: WIND_META[seatWind].kanji,
                })}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="futari-btn-primary px-4 py-1.5 text-xs"
          >
            {t('common:btn_close')}
          </button>
        </div>
      </div>
    </div>
  );
};
