import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Crown, X } from 'lucide-react';
import type { ThemeId, TileIndicesMode, Wind } from '../engine/types';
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
  onClick?: () => void;
}

export const TableWindBadge: React.FC<TableWindBadgeProps> = ({
  roundWind,
  seatWind,
  onClick,
}) => {
  const { t } = useTranslation(['mahjong']);
  const isDealer = seatWind === 'east';
  const isDoubleWind = roundWind === seatWind;
  const roundMeta = WIND_META[roundWind];
  const seatMeta = WIND_META[seatWind];

  const roundName = t(`mahjong:wind_${roundWind}`);
  const seatName = t(`mahjong:wind_${seatWind}`);

  const content = (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 sm:gap-x-2">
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
              isDealer
                ? 'bg-amber-300 text-slate-950'
                : 'bg-sky-200 text-slate-950'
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
              title={`${roundName} triplet is worth 2 Han (Round + Seat)`}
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
  theme: ThemeId;
  indicesMode: TileIndicesMode;
  colorblindMarkers: boolean;
  onChange: (next: { round_wind: Wind; seat_wind: Wind }) => void;
  onClose: () => void;
}

export const TableWindModal: React.FC<TableWindModalProps> = ({
  roundWind,
  seatWind,
  theme,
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="futari-wind-modal-title"
      onClick={onClose}
    >
      <div
        className="futari-panel w-full max-w-md space-y-5 p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 id="futari-wind-modal-title" className="text-base font-bold">
              {t('mahjong:wind_modal_title')}
            </h3>
            <p className="text-xs opacity-70">
              Updates EV &amp; scoring immediately without resetting your hand.
            </p>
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

        {/* Round Wind Picker */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider opacity-75">
              {t('mahjong:rule_round_wind')}
            </span>
            <span className="text-[11px] opacity-60">Prevalent / Table Wind (+1 Han)</span>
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
                  onClick={() => onChange({ round_wind: w, seat_wind: seatWind })}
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
                    indicesMode={indicesMode}
                    colorblindMarkers={colorblindMarkers}
                  />
                  <div>
                    <div className="text-sm font-bold">{t(`mahjong:wind_${w}`)}</div>
                    <div className="text-[11px] opacity-70">
                      {w === 'east' ? 'Tonpuusen / E1–E4' : 'Hanchan / S1–S4'}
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
            <span className="text-[11px] opacity-60">Your Wind (+1 Han)</span>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {SEAT_WIND_OPTIONS.map((w) => {
              const selected = seatWind === w;
              const dealer = w === 'east';
              const meta = WIND_META[w];
              return (
                <button
                  key={w}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onChange({ round_wind: roundWind, seat_wind: w })}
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
                    <span className="text-[10px] opacity-65">
                      {t('mahjong:wind_non_dealer')}
                    </span>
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
              {isDealer ? `${t('mahjong:wind_dealer')}, 1.5× pts` : t('mahjong:wind_non_dealer')})
            </span>
          </div>
          <div className="text-[11px] opacity-75">
            {isDoubleWind
              ? `${t('mahjong:wind_double_badge')}: ${roundName} (${WIND_META[roundWind].kanji}) triplet scores 2 Han.`
              : `Yakuhai winds: ${roundName} (${WIND_META[roundWind].kanji}) and ${seatName} (${WIND_META[seatWind].kanji}) each score 1 Han.`}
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
