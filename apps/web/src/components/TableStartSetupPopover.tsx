/**
 * Popover modal for configuring `vs. COM` starting wind progression (`tonpuu | hanchan | random | fixed`)
 * and starting scores (`standard | simulated | custom`), independent of Solo Trainer's wind mode.
 */

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dices, RefreshCw, SlidersHorizontal, X } from 'lucide-react';
import { getEngine } from '../engine/adapter';
import type { TableScoreMode, Wind, WindProgressionMode } from '../engine/types';
import type { AppSettings } from '../storage/db';

interface TableStartSetupPopoverProps {
  settings: AppSettings;
  sanma: boolean;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onApplyAndDeal: (nextPatch: Partial<AppSettings>) => void;
  onClose: () => void;
}

const WIND_MODE_OPTIONS: { id: WindProgressionMode; labelKey: string }[] = [
  { id: 'tonpuu', labelKey: 'mahjong:wind_mode_tonpuu' },
  { id: 'hanchan', labelKey: 'mahjong:wind_mode_hanchan' },
  { id: 'random', labelKey: 'mahjong:wind_mode_random' },
  { id: 'fixed', labelKey: 'mahjong:wind_mode_fixed' },
];

const SCORE_MODE_OPTIONS: { id: TableScoreMode; labelKey: string }[] = [
  { id: 'standard', labelKey: 'mahjong:table4p_score_standard' },
  { id: 'simulated', labelKey: 'mahjong:table4p_score_simulated' },
  { id: 'custom', labelKey: 'mahjong:table4p_score_custom' },
];

const SEAT_WIND_KEYS: Record<Wind, string> = {
  east: 'mahjong:wind_east',
  south: 'mahjong:wind_south',
  west: 'mahjong:wind_west',
  north: 'mahjong:wind_north',
};

function seatWindForSeat(seat: number, dealer: number, playerCount: number): Wind {
  const winds: Wind[] = ['east', 'south', 'west', 'north'];
  return winds[(seat + playerCount - (dealer % playerCount)) % playerCount];
}

export const TableStartSetupPopover: React.FC<TableStartSetupPopoverProps> = ({
  settings,
  sanma,
  onUpdateSettings,
  onApplyAndDeal,
  onClose,
}) => {
  const { t } = useTranslation(['mahjong', 'common']);
  const engine = useMemo(() => getEngine(), []);
  const isLight = settings.theme === 'light';
  const n = sanma ? 3 : 4;
  const startPts = sanma ? 35_000 : 25_000;
  const expectedTotal = n * startPts;

  const [windMode, setWindMode] = useState<WindProgressionMode>(settings.table4pWindMode);
  const [scoreMode, setScoreMode] = useState<TableScoreMode>(settings.table4pScoreMode);
  const [roundWind, setRoundWind] = useState<'east' | 'south'>(settings.table4pFixedRoundWind);
  const [kyoku, setKyoku] = useState<number>(settings.table4pFixedKyoku % n);
  const [humanSeat, setHumanSeat] = useState<number>(settings.table4pFixedHumanSeat % n);
  const [honba, setHonba] = useState<number>(settings.table4pFixedHonba);
  const [riichiSticks, setRiichiSticks] = useState<number>(settings.table4pFixedRiichiSticks);
  const [customScores, setCustomScores] = useState<[number, number, number, number]>(() => {
    const raw = settings.table4pCustomScores;
    return [
      raw[0] ?? startPts,
      raw[1] ?? startPts,
      raw[2] ?? startPts,
      sanma ? 0 : (raw[3] ?? startPts),
    ];
  });
  const [rolling, setRolling] = useState(false);

  const activeSum = customScores.slice(0, n).reduce((acc, v) => acc + v, 0) + riichiSticks * 1_000;
  const scoreDiff = activeSum - expectedTotal;

  const handleSelectWindMode = (next: WindProgressionMode) => {
    setWindMode(next);
    if (next === 'random' && scoreMode === 'standard') {
      setScoreMode('simulated');
    } else if ((next === 'tonpuu' || next === 'hanchan') && scoreMode === 'simulated') {
      setScoreMode('standard');
    }
  };

  const applyScorePreset = (preset: 'even' | 'leading' | 'chasing' | 'all_last_4th') => {
    setScoreMode('custom');
    setRiichiSticks(0);
    const next: [number, number, number, number] = [
      startPts,
      startPts,
      startPts,
      sanma ? 0 : startPts,
    ];
    if (preset === 'leading') {
      next[humanSeat] = startPts + (sanma ? 12_000 : 12_000);
      for (let s = 0; s < n; s += 1) {
        if (s !== humanSeat) next[s] = startPts - (sanma ? 6_000 : 4_000);
      }
    } else if (preset === 'chasing') {
      next[humanSeat] = startPts - (sanma ? 8_000 : 9_000);
      for (let s = 0; s < n; s += 1) {
        if (s !== humanSeat) next[s] = startPts + (sanma ? 4_000 : 3_000);
      }
    } else if (preset === 'all_last_4th') {
      setWindMode('fixed');
      setRoundWind('south');
      setKyoku(n - 1);
      next[humanSeat] = startPts - 12_000;
      const leader = (humanSeat + 1) % n;
      next[leader] = startPts + 10_000;
      if (sanma) {
        const third = (humanSeat + 2) % 3;
        next[third] = startPts + 2_000;
      } else {
        const s2 = (humanSeat + 2) % 4;
        const s3 = (humanSeat + 3) % 4;
        next[s2] = startPts + 4_000;
        next[s3] = startPts - 2_000;
      }
    }
    setCustomScores(next);
  };

  const handleRollPlausible = async () => {
    setRolling(true);
    try {
      const targetWind: Wind =
        windMode === 'fixed' ? roundWind : Math.random() < 0.5 ? 'east' : 'south';
      const targetKyoku =
        windMode === 'fixed'
          ? kyoku % n
          : Math.max(targetWind === 'east' ? 1 : 0, Math.floor(Math.random() * n));
      const sim = await engine.simulatePrecedingRounds({
        round_wind: targetWind,
        kyoku: targetKyoku,
        rules: { ...settings.rules, sanma, mode: 'normal' },
        seed: Math.floor(Math.random() * 1_000_000_000) + 1,
      });
      setCustomScores(sim.scores);
      setHonba(sim.honba);
      setRiichiSticks(sim.riichi_sticks);
      setScoreMode('custom');
    } finally {
      setRolling(false);
    }
  };

  const handleAutoBalance = () => {
    // Adjust the non-human seat after humanSeat to balance exact table points
    const targetSeat = (humanSeat + 1) % n;
    const next: [number, number, number, number] = [...customScores];
    next[targetSeat] = next[targetSeat] - scoreDiff;
    setCustomScores(next);
  };

  const buildPatch = (): Partial<AppSettings> => ({
    table4pWindMode: windMode,
    table4pScoreMode: scoreMode,
    table4pFixedRoundWind: roundWind,
    table4pFixedKyoku: kyoku % n,
    table4pFixedHumanSeat: humanSeat % n,
    table4pFixedHonba: Math.max(0, Math.min(8, honba)),
    table4pFixedRiichiSticks: Math.max(0, Math.min(8, riichiSticks)),
    table4pCustomScores: [
      customScores[0],
      customScores[1],
      customScores[2],
      sanma ? 0 : customScores[3],
    ],
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={t('mahjong:table4p_setup_title')}
      onClick={onClose}
    >
      <div
        className={`futari-panel w-full max-w-lg space-y-4 rounded-2xl border p-4 shadow-2xl ${
          isLight ? 'border-slate-300' : 'border-white/15'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-bold">{t('mahjong:table4p_setup_title')}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:btn_close')}
            className="futari-btn-secondary inline-flex h-7 w-7 items-center justify-center p-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Starting Wind / Progression Mode */}
        <div className="space-y-1.5">
          <div className="text-xs font-semibold opacity-80">
            {t('mahjong:wind_progression_label')}
          </div>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {WIND_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={windMode === opt.id}
                onClick={() => handleSelectWindMode(opt.id)}
                className={`cursor-pointer rounded-lg border px-2.5 py-1.5 text-xs font-bold transition ${
                  windMode === opt.id
                    ? 'border-emerald-400 bg-emerald-500 text-slate-950 shadow-sm'
                    : isLight
                      ? 'border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200'
                      : 'border-white/12 bg-white/5 text-slate-200 hover:bg-white/10'
                }`}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
          <p className="text-[11px] opacity-70">
            {windMode === 'random'
              ? t('mahjong:table4p_wind_desc_random')
              : windMode === 'fixed'
                ? t('mahjong:table4p_wind_desc_fixed')
                : t('mahjong:table4p_wind_desc_match')}
          </p>
        </div>

        {/* Fixed Round/Kyoku/Seat/Honba/Sticks */}
        {windMode === 'fixed' && (
          <div
            className={`grid grid-cols-2 gap-2.5 rounded-xl border p-3 text-xs sm:grid-cols-3 ${
              isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-black/20'
            }`}
          >
            <label className="space-y-1">
              <span className="block text-[11px] font-semibold opacity-75">
                {t('mahjong:rule_round_wind')}
              </span>
              <select
                value={roundWind}
                onChange={(e) => setRoundWind(e.target.value as 'east' | 'south')}
                className="futari-select w-full text-xs"
              >
                <option value="east">{t('mahjong:wind_east')}</option>
                <option value="south">{t('mahjong:wind_south')}</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-semibold opacity-75">
                {t('mahjong:table4p_kyoku_label')}
              </span>
              <select
                value={kyoku % n}
                onChange={(e) => setKyoku(Number(e.target.value))}
                className="futari-select w-full text-xs"
              >
                {Array.from({ length: n }, (_, i) => (
                  <option key={i} value={i}>
                    {t(SEAT_WIND_KEYS[roundWind])} {i + 1}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-semibold opacity-75">
                {t('mahjong:rule_seat_wind')}
              </span>
              <select
                value={humanSeat % n}
                onChange={(e) => setHumanSeat(Number(e.target.value))}
                className="futari-select w-full text-xs"
              >
                {Array.from({ length: n }, (_, s) => {
                  const sw = seatWindForSeat(s, kyoku, n);
                  return (
                    <option key={s} value={s}>
                      {t(SEAT_WIND_KEYS[sw])}
                      {s === kyoku % n ? ` (${t('mahjong:table4p_dealer_short')})` : ''}
                    </option>
                  );
                })}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-semibold opacity-75">
                {t('mahjong:table4p_honba_label')}
              </span>
              <input
                type="number"
                min={0}
                max={8}
                value={honba}
                onChange={(e) => setHonba(Math.max(0, Math.min(8, Number(e.target.value) || 0)))}
                className="futari-input w-full text-xs tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-semibold opacity-75">
                {t('mahjong:table4p_sticks_label')}
              </span>
              <input
                type="number"
                min={0}
                max={8}
                value={riichiSticks}
                onChange={(e) =>
                  setRiichiSticks(Math.max(0, Math.min(8, Number(e.target.value) || 0)))
                }
                className="futari-input w-full text-xs tabular-nums"
              />
            </label>
          </div>
        )}

        {/* Score Mode */}
        <div className="space-y-1.5">
          <div className="text-xs font-semibold opacity-80">
            {t('mahjong:table4p_score_mode_label')}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {SCORE_MODE_OPTIONS.map((opt) => {
              const disabledSim =
                opt.id === 'simulated' && (windMode === 'tonpuu' || windMode === 'hanchan');
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={disabledSim}
                  aria-pressed={scoreMode === opt.id}
                  onClick={() => setScoreMode(opt.id)}
                  className={`cursor-pointer rounded-lg border px-2 py-1.5 text-xs font-bold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    scoreMode === opt.id
                      ? 'border-sky-400 bg-sky-500 text-slate-950 shadow-sm'
                      : isLight
                        ? 'border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200'
                        : 'border-white/12 bg-white/5 text-slate-200 hover:bg-white/10'
                  }`}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
          <p className="text-[11px] opacity-70">
            {scoreMode === 'simulated'
              ? t('mahjong:table4p_score_desc_simulated')
              : scoreMode === 'custom'
                ? t('mahjong:table4p_score_desc_custom')
                : t('mahjong:table4p_score_desc_standard', { pts: startPts.toLocaleString() })}
          </p>
        </div>

        {/* Custom Score Controls */}
        {scoreMode === 'custom' && (
          <div
            className={`space-y-2.5 rounded-xl border p-3 text-xs ${
              isLight ? 'border-slate-200 bg-slate-50' : 'border-white/10 bg-black/20'
            }`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => applyScorePreset('even')}
                className="futari-btn-secondary px-2 py-1 text-[11px]"
              >
                {t('mahjong:table4p_preset_even')}
              </button>
              <button
                type="button"
                onClick={() => applyScorePreset('leading')}
                className="futari-btn-secondary px-2 py-1 text-[11px]"
              >
                {t('mahjong:table4p_preset_leading')}
              </button>
              <button
                type="button"
                onClick={() => applyScorePreset('chasing')}
                className="futari-btn-secondary px-2 py-1 text-[11px]"
              >
                {t('mahjong:table4p_preset_chasing')}
              </button>
              <button
                type="button"
                onClick={() => applyScorePreset('all_last_4th')}
                className="futari-btn-secondary px-2 py-1 text-[11px]"
              >
                {t('mahjong:table4p_preset_all_last')}
              </button>
              <button
                type="button"
                disabled={rolling}
                onClick={() => void handleRollPlausible()}
                className="futari-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
              >
                <Dices className={`h-3 w-3 ${rolling ? 'animate-spin' : ''}`} />
                {t('mahjong:table4p_roll_plausible')}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {Array.from({ length: n }, (_, s) => {
                const sw = seatWindForSeat(s, windMode === 'fixed' ? kyoku : 0, n);
                const isYou = s === (windMode === 'fixed' ? humanSeat % n : 0);
                return (
                  <label key={s} className="space-y-1">
                    <span className="block text-[11px] font-semibold">
                      {t(SEAT_WIND_KEYS[sw])}
                      {isYou ? ` (${t('mahjong:table4p_you')})` : ''}
                    </span>
                    <input
                      type="number"
                      step={100}
                      value={customScores[s]}
                      onChange={(e) => {
                        const next: [number, number, number, number] = [...customScores];
                        next[s] = Math.trunc(Number(e.target.value) || 0);
                        setCustomScores(next);
                      }}
                      className="futari-input w-full text-xs tabular-nums"
                    />
                  </label>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span
                className={
                  scoreDiff === 0
                    ? isLight
                      ? 'font-semibold text-emerald-700'
                      : 'font-semibold text-emerald-300'
                    : isLight
                      ? 'font-semibold text-amber-700'
                      : 'font-semibold text-amber-300'
                }
              >
                {scoreDiff === 0
                  ? t('mahjong:table4p_points_balanced', {
                      total: expectedTotal.toLocaleString(),
                    })
                  : t('mahjong:table4p_points_unbalanced', {
                      diff: `${scoreDiff > 0 ? '+' : ''}${scoreDiff.toLocaleString()}`,
                      expected: expectedTotal.toLocaleString(),
                    })}
              </span>
              {scoreDiff !== 0 && (
                <button
                  type="button"
                  onClick={handleAutoBalance}
                  className="futari-btn-secondary px-2 py-0.5 text-[11px]"
                >
                  {t('mahjong:table4p_auto_balance')}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
          <button
            type="button"
            onClick={() => {
              onUpdateSettings(buildPatch());
              onClose();
            }}
            className="futari-btn-secondary px-3 py-1.5 text-xs"
          >
            {t('common:btn_done')}
          </button>
          <button
            type="button"
            onClick={() => {
              onApplyAndDeal(buildPatch());
              onClose();
            }}
            className="futari-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('mahjong:table4p_apply_deal')}
          </button>
        </div>
      </div>
    </div>
  );
};
