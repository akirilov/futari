/**
 * Rules presets, Classic/Realistic EV calibration controls, tile set/back theme pickers,
 * language & runtime JSON language-pack manager, multi-user profiles, and Admin Inbox trigger.
 */

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronUp,
  Download,
  Globe,
  History,
  Plus,
  ShieldCheck,
  Trash2,
  Upload,
  User,
} from 'lucide-react';
import { APP_VERSION } from '../data/changelog';
import {
  effectiveRealisticK,
  effectiveRealisticKRiichi,
  getWindSequence,
  pickRandomWinds,
  RULES_PRESETS,
  type AssistBadgeStyle,
  type RulePreset,
  type Rules,
  type TerminologyPreset,
  type ThemeId,
  type Tile,
  type TileBackId,
  type TileIndicesMode,
  type TileSetId,
  type Wind,
  type WindProgressionMode,
} from '../engine/types';
import { TileView } from '../components/TileView';
import {
  applyLanguageAndTerminology,
  getMissingKeysTemplateJson,
  getPackCompletion,
  importExternalLanguagePack,
  listInstalledPacks,
  removeExternalLanguagePack,
} from '../i18n/i18n';
import { MAX_LANGUAGE_PACK_BYTES } from '../i18n/schema';
import { getModeCapabilities } from '../engine/modeCapabilities';
import { db, listProfiles, type AppSettings, type UserProfile } from '../storage/db';

interface SettingsViewProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onNotify: (msg: string) => void;
  onOpenAdminInbox: () => void;
  onOpenChangelog: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  onUpdateSettings,
  onNotify,
  onOpenAdminInbox,
  onOpenChangelog,
}) => {
  const { t } = useTranslation(['common', 'mahjong']);
  const [profiles, setProfiles] = useState<UserProfile[]>([]);
  const [newProfileName, setNewProfileName] = useState('');
  const [packs, setPacks] = useState(() => listInstalledPacks());
  const [dragActive, setDragActive] = useState(false);
  const [realisticExpanded, setRealisticExpanded] = useState(false);
  const [engineExpanded, setEngineExpanded] = useState(false);

  useEffect(() => {
    void listProfiles().then(setProfiles);
  }, []);

  const completion = getPackCompletion(settings.language);

  const isSanma = Boolean(settings.rules.sanma);
  const caps = getModeCapabilities(settings);

  const selectPreset = (preset: Exclude<RulePreset, 'custom'>) => {
    onUpdateSettings({
      rules: {
        ...RULES_PRESETS[preset],
        mode: settings.rules.mode,
        sanma: settings.rules.sanma,
        sanma_kita: settings.rules.sanma_kita,
        round_wind: settings.rules.round_wind,
        seat_wind: settings.rules.seat_wind,
      },
    });
  };

  const toggleSanma = (nextSanma: boolean) => {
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

  const updateRule = <K extends keyof Rules>(key: K, value: Rules[K]) => {
    onUpdateSettings({
      rules: {
        ...settings.rules,
        preset: 'custom',
        [key]: value,
      },
    });
  };

  const handleAddProfile = async () => {
    const trimmed = newProfileName.trim().slice(0, 64);
    if (!trimmed) return;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `profile_${crypto.randomUUID()}`
        : `profile_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const prof: UserProfile = { id, name: trimmed, createdAt: Date.now() };
    try {
      await db.profiles.put(prof);
    } catch {
      onNotify(t('common:profile_save_error'));
      return;
    }
    setProfiles((p) => [...p, prof]);
    setNewProfileName('');
    onUpdateSettings({ activeProfileId: id });
    onNotify(t('common:profile_switched', { name: trimmed }));
  };

  const handleLanguageChange = async (langId: string) => {
    await applyLanguageAndTerminology(langId, settings.terminology);
    onUpdateSettings({ language: langId });
  };

  const handleTerminologyChange = async (term: TerminologyPreset) => {
    await applyLanguageAndTerminology(settings.language, term);
    onUpdateSettings({ terminology: term });
  };

  const processPackJson = async (rawJson: string) => {
    try {
      const pack = await importExternalLanguagePack(rawJson, settings.terminology);
      setPacks(listInstalledPacks());
      onUpdateSettings({ language: pack.manifest.id });
      onNotify(t('common:pack_import_success', { name: pack.manifest.nativeName }));
    } catch (err) {
      onNotify(t('common:pack_import_error', { error: (err as Error).message }));
    }
  };

  const handlePackFile = async (file: File) => {
    if (file.size > MAX_LANGUAGE_PACK_BYTES) {
      onNotify(t('common:pack_import_error', { error: t('common:pack_import_too_large') }));
      return;
    }
    const raw = await file.text();
    await processPackJson(raw);
  };

  const handleExportTemplate = () => {
    const json = getMissingKeysTemplateJson(settings.language);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `futari-lang-pack-${settings.language === 'en' ? 'template' : settings.language}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isLight = settings.theme === 'light';

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      {/* 1. Rules & Presets */}
      <section className="futari-panel p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-bold">{t('common:settings_rules_title')}</h2>
          <div className="flex flex-wrap gap-1.5">
            {(['mahjong_soul', 'tenhou', 'classic_hmr'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => selectPreset(p)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  settings.rules.preset === p
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : 'bg-[var(--input-bg)] hover:opacity-85'
                }`}
              >
                {t(`mahjong:preset_${p}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 text-xs">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 font-semibold">
            <input
              type="checkbox"
              checked={isSanma}
              onChange={(e) => toggleSanma(e.target.checked)}
              className="rounded accent-amber-400"
            />
            <span>{t('mahjong:rule_sanma')}</span>
          </label>
          <label
            className={`flex items-center gap-2 rounded-lg bg-[var(--input-bg)] px-3 py-2 ${
              isSanma ? 'cursor-pointer' : 'opacity-45'
            }`}
          >
            <input
              type="checkbox"
              disabled={!isSanma}
              checked={Boolean(settings.rules.sanma_kita)}
              onChange={(e) =>
                onUpdateSettings({
                  rules: { ...settings.rules, sanma_kita: e.target.checked },
                })
              }
              className="rounded accent-amber-400"
            />
            <span>{t('mahjong:rule_sanma_kita')}</span>
          </label>
          <label
            className={`flex items-center gap-2 rounded-lg bg-[var(--input-bg)] px-3 py-2 ${
              caps.isClassic ? 'opacity-45' : 'cursor-pointer'
            }`}
            title={t('mahjong:rule_ankan_hint')}
          >
            <input
              type="checkbox"
              disabled={caps.isClassic}
              checked={settings.rules.ankan !== false}
              onChange={(e) => updateRule('ankan', e.target.checked)}
              className="rounded accent-violet-400"
            />
            <span>{t('mahjong:rule_ankan')}</span>
          </label>
          {(
            [
              ['akadora', 'rule_akadora'],
              ['kiriage_mangan', 'rule_kiriage_mangan'],
              ['kazoe_yakuman', 'rule_kazoe_yakuman'],
              ['double_yakuman', 'rule_double_yakuman'],
              ['ippatsu', 'rule_ippatsu'],
              ['double_riichi', 'rule_double_riichi'],
              ['haitei', 'rule_haitei'],
              ['uradora', 'rule_uradora'],
              ['double_wind_pair_4fu', 'rule_double_wind_4fu'],
            ] as const
          ).map(([key, labelKey]) => (
            <label
              key={key}
              className="flex cursor-pointer items-center gap-2 rounded-lg bg-[var(--input-bg)] px-3 py-2"
            >
              <input
                type="checkbox"
                checked={settings.rules[key]}
                onChange={(e) => updateRule(key, e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>{t(`mahjong:${labelKey}`)}</span>
            </label>
          ))}
        </div>

        {/* 4P / 3P Table Match Rules (synced with Mahjong Soul / Tenhou presets) */}
        <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3 text-xs">
          <div>
            <h3 className="text-xs font-bold tracking-wide opacity-90">
              {t('mahjong:settings_table_match_rules_title')}
            </h3>
            <p className="text-[11px] opacity-70">{t('mahjong:settings_table_match_rules_desc')}</p>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3">
            {(
              [
                ['kuitan', 'rule_kuitan', true],
                ['double_ron', 'rule_double_ron', true],
                ['kuikae_allowed', 'rule_kuikae_allowed', false],
                ['abortive_draws', 'rule_abortive_draws', true],
                ['nagashi_mangan', 'rule_nagashi_mangan', true],
                ['sanma_kita_chankan', 'rule_sanma_kita_chankan', true],
              ] as const
            ).map(([key, labelKey, defaultVal]) => (
              <label
                key={key}
                className="flex cursor-pointer items-center gap-2 rounded-lg bg-[var(--input-bg)] px-3 py-2"
              >
                <input
                  type="checkbox"
                  checked={settings.rules[key] ?? defaultVal}
                  onChange={(e) => updateRule(key, e.target.checked)}
                  className="rounded accent-emerald-500"
                />
                <span>{t(`mahjong:${labelKey}`)}</span>
              </label>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-5">
            {(
              [
                ['starting_score_4p', 'rule_starting_score_4p', 25000, 5000, 100000, 1000],
                ['return_score_4p', 'rule_return_score_4p', 30000, 5000, 120000, 1000],
                ['starting_score_3p', 'rule_starting_score_3p', 35000, 5000, 100000, 1000],
                ['return_score_3p', 'rule_return_score_3p', 40000, 5000, 120000, 1000],
                ['sanma_noten_bappu', 'rule_sanma_noten_bappu', 2000, 0, 6000, 1000],
              ] as const
            ).map(([key, labelKey, defaultVal, min, max, step]) => (
              <label key={key} className="block">
                <span className="mb-1 block text-[11px] opacity-75">
                  {t(`mahjong:${labelKey}`)}
                </span>
                <input
                  type="number"
                  min={min}
                  max={max}
                  step={step}
                  value={settings.rules[key] ?? defaultVal}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) {
                      updateRule(key, Math.max(min, Math.min(max, Math.round(v / 100) * 100)));
                    }
                  }}
                  className="futari-input w-full tabular-nums"
                />
              </label>
            ))}
          </div>
        </div>

        <div className="space-y-3 text-xs">
          <div className="space-y-1.5">
            <span className="block opacity-75">{t('common:settings_wind_progression')}</span>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'fixed' as const, label: t('mahjong:wind_mode_fixed') },
                  { id: 'random' as const, label: t('mahjong:wind_mode_random') },
                  {
                    id: 'tonpuu' as const,
                    label: isSanma
                      ? t('mahjong:wind_mode_tonpuu_3p')
                      : t('mahjong:wind_mode_tonpuu'),
                  },
                  {
                    id: 'hanchan' as const,
                    label: isSanma
                      ? t('mahjong:wind_mode_hanchan_3p')
                      : t('mahjong:wind_mode_hanchan'),
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    const mode: WindProgressionMode = opt.id;
                    if (mode === 'fixed') {
                      onUpdateSettings({ windMode: 'fixed' });
                    } else if (mode === 'random') {
                      const rolled = pickRandomWinds(isSanma);
                      onUpdateSettings({
                        windMode: 'random',
                        rules: { ...settings.rules, ...rolled },
                      });
                    } else {
                      const first = getWindSequence(mode, isSanma)![0];
                      onUpdateSettings({
                        windMode: mode,
                        windKyokuIndex: 0,
                        rules: {
                          ...settings.rules,
                          round_wind: first.roundWind,
                          seat_wind: first.seatWind,
                        },
                      });
                    }
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                    settings.windMode === opt.id
                      ? opt.id === 'random'
                        ? 'bg-violet-400 text-slate-950 shadow'
                        : 'bg-emerald-500 text-slate-950 shadow'
                      : 'bg-[var(--input-bg)] hover:opacity-85'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:rule_round_wind')}</span>
              <select
                value={settings.rules.round_wind}
                onChange={(e) =>
                  onUpdateSettings({
                    windMode: 'fixed',
                    rules: {
                      ...settings.rules,
                      round_wind: e.target.value as Wind,
                    },
                  })
                }
                className="futari-select w-full"
              >
                <option value="east">{t('mahjong:wind_east')}</option>
                <option value="south">{t('mahjong:wind_south')}</option>
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block opacity-75">{t('mahjong:rule_seat_wind')}</span>
              <select
                value={settings.rules.seat_wind}
                onChange={(e) =>
                  onUpdateSettings({
                    windMode: 'fixed',
                    rules: {
                      ...settings.rules,
                      seat_wind: e.target.value as Wind,
                    },
                  })
                }
                className="futari-select w-full"
              >
                <option value="east">
                  {t('mahjong:wind_east')} ({t('mahjong:wind_dealer')})
                </option>
                <option value="south">
                  {t('mahjong:wind_south')} ({t('mahjong:wind_non_dealer')})
                </option>
                <option value="west">
                  {t('mahjong:wind_west')} ({t('mahjong:wind_non_dealer')})
                </option>
                {!isSanma && (
                  <option value="north">
                    {t('mahjong:wind_north')} ({t('mahjong:wind_non_dealer')})
                  </option>
                )}
              </select>
            </label>
          </div>
        </div>

        {/* Classic / Solo Modes Furiten-Aware EV Settings */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-3.5 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 font-semibold">
              <input
                type="checkbox"
                checked={settings.furitenAware}
                onChange={(e) => onUpdateSettings({ furitenAware: e.target.checked })}
                className="rounded accent-amber-400"
              />
              <span>{t('mahjong:furiten_classic_settings_title')}</span>
              {caps.isClassic && (
                <span className="rounded-full bg-emerald-400 px-1.5 py-0.5 text-[9px] font-black uppercase text-slate-950">
                  {t('common:active_badge')}
                </span>
              )}
            </label>

            <label className="inline-flex items-center gap-2">
              <span className="opacity-75">{t('mahjong:furiten_k_label')}:</span>
              <select
                value={settings.furitenK}
                disabled={!settings.furitenAware}
                onChange={(e) => onUpdateSettings({ furitenK: Number(e.target.value) })}
                className="futari-select text-xs tabular-nums disabled:opacity-45"
              >
                <option value={2.0}>{t('mahjong:settings_furiten_k_20')}</option>
                <option value={2.5}>{t('mahjong:settings_furiten_k_25')}</option>
                <option value={3.0}>{t('mahjong:settings_furiten_k_30')}</option>
                <option value={3.5}>{t('mahjong:settings_furiten_k_35')}</option>
                <option value={4.0}>{t('mahjong:settings_furiten_k_40')}</option>
              </select>
            </label>
          </div>
          <p className="text-[11px] opacity-75">{t('mahjong:furiten_classic_settings_help')}</p>
        </div>

        {/* Collapsible Realistic 4P / 3P (Tenhou Houou) EV Model Settings */}
        <div className="rounded-xl border border-sky-400/35 bg-sky-500/10 text-xs overflow-hidden">
          <button
            type="button"
            aria-expanded={realisticExpanded}
            onClick={() => setRealisticExpanded((v) => !v)}
            className="flex w-full items-center justify-between gap-3 p-3.5 text-left transition hover:bg-sky-500/10 cursor-pointer"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold">{t('mahjong:realistic_settings_card_title')}</span>
                {caps.isRealistic && (
                  <span className="rounded-full bg-sky-400 px-1.5 py-0.5 text-[9px] font-black uppercase text-slate-950">
                    {t('common:active_badge')}
                  </span>
                )}
              </div>
              <p className="text-[11px] opacity-75 tabular-nums">
                {(() => {
                  const kOya = effectiveRealisticKRiichi(
                    settings.realisticKRiichi,
                    isSanma,
                    true,
                    settings.realisticSeatAdjustments,
                  ).toFixed(1);
                  const kKo = effectiveRealisticKRiichi(
                    settings.realisticKRiichi,
                    isSanma,
                    false,
                    settings.realisticSeatAdjustments,
                  ).toFixed(1);
                  const kDama = effectiveRealisticK(settings.realisticKDama, isSanma).toFixed(1);
                  const modeTag = isSanma ? '3P' : '4P';
                  const kSummary = isSanma
                    ? `Riichi k=${kOya}`
                    : settings.realisticSeatAdjustments
                      ? `Oya k=${kOya} / Ko k=${kKo}`
                      : `Riichi k=${kOya}`;
                  return `${modeTag} · ${kSummary} · Dama k=${kDama} · Ippatsu ${Math.round(
                    settings.realisticIppatsuKeep * 100,
                  )}% · ${t('mahjong:realistic_advanced_toggle_hint')}`;
                })()}
              </p>
            </div>
            {realisticExpanded ? (
              <ChevronUp
                className={`h-4 w-4 shrink-0 ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
              />
            ) : (
              <ChevronDown
                className={`h-4 w-4 shrink-0 ${isLight ? 'text-sky-700' : 'text-sky-300'}`}
              />
            )}
          </button>

          {realisticExpanded && (
            <div className="space-y-3 border-t border-sky-400/25 p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="max-w-2xl text-[11px] opacity-80">
                  {t('mahjong:realistic_settings_card_desc')}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({
                      realisticFuriten: true,
                      realisticRon: true,
                      realisticCutoff: true,
                      realisticWaitWeights: true,
                      realisticSeatAdjustments: true,
                      realisticKRiichi: 2.2,
                      realisticKDama: 3.0,
                      realisticIppatsuKeep: 0.85,
                    })
                  }
                  className="futari-btn-secondary shrink-0 px-2.5 py-1 text-[11px]"
                >
                  {t('mahjong:realistic_reset_houou')}
                </button>
              </div>

              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
                  <input
                    type="checkbox"
                    checked={settings.realisticFuriten}
                    onChange={(e) => onUpdateSettings({ realisticFuriten: e.target.checked })}
                    className="rounded accent-sky-400"
                  />
                  <span>{t('mahjong:realistic_opt_furiten')}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
                  <input
                    type="checkbox"
                    checked={settings.realisticRon}
                    onChange={(e) => onUpdateSettings({ realisticRon: e.target.checked })}
                    className="rounded accent-sky-400"
                  />
                  <span>{t('mahjong:realistic_opt_ron')}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
                  <input
                    type="checkbox"
                    checked={settings.realisticCutoff}
                    onChange={(e) => onUpdateSettings({ realisticCutoff: e.target.checked })}
                    className="rounded accent-sky-400"
                  />
                  <span>{t('mahjong:realistic_opt_cutoff')}</span>
                </label>
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5 font-medium"
                  title={t('mahjong:realistic_opt_wait_weights_hint')}
                >
                  <input
                    type="checkbox"
                    checked={settings.realisticWaitWeights}
                    disabled={!settings.realisticRon}
                    onChange={(e) => onUpdateSettings({ realisticWaitWeights: e.target.checked })}
                    className="rounded accent-sky-400"
                  />
                  <span>{t('mahjong:realistic_opt_wait_weights')}</span>
                </label>
                <label
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    isSanma ? 'opacity-45' : 'cursor-pointer'
                  }`}
                  title={
                    isSanma
                      ? t('mahjong:realistic_opt_seat_adjustments_3p_hint')
                      : t('mahjong:realistic_opt_seat_adjustments_hint')
                  }
                >
                  <input
                    type="checkbox"
                    checked={settings.realisticSeatAdjustments}
                    disabled={isSanma}
                    onChange={(e) =>
                      onUpdateSettings({ realisticSeatAdjustments: e.target.checked })
                    }
                    className="rounded accent-sky-400"
                  />
                  <span>{t('mahjong:realistic_opt_seat_adjustments')}</span>
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block">
                  <span className="mb-1 block opacity-75">
                    {t('mahjong:realistic_defense_label')}
                  </span>
                  <select
                    value={settings.realisticKRiichi}
                    disabled={!settings.realisticRon}
                    onChange={(e) => onUpdateSettings({ realisticKRiichi: Number(e.target.value) })}
                    className="futari-select w-full tabular-nums disabled:opacity-45"
                  >
                    {(
                      [
                        [1.8, t('mahjong:settings_def_very_tight')],
                        [2.0, t('mahjong:settings_def_heavy')],
                        [2.2, t('mahjong:settings_def_houou')],
                        [2.5, t('mahjong:settings_def_moderate')],
                        [3.0, t('mahjong:settings_def_light')],
                        [4.0, t('mahjong:settings_def_none')],
                      ] as const
                    ).map(([v, label]) => {
                      const kOya = effectiveRealisticKRiichi(
                        v,
                        isSanma,
                        true,
                        settings.realisticSeatAdjustments,
                      );
                      const kKo = effectiveRealisticKRiichi(
                        v,
                        isSanma,
                        false,
                        settings.realisticSeatAdjustments,
                      );
                      const detail = isSanma
                        ? `3P k=${kOya.toFixed(2)}`
                        : settings.realisticSeatAdjustments
                          ? `Oya ${kOya.toFixed(1)} / Ko ${kKo.toFixed(1)}`
                          : `k=${v.toFixed(1)}`;
                      return (
                        <option key={v} value={v}>
                          {label} ({detail})
                        </option>
                      );
                    })}
                  </select>
                </label>

                <label className="block">
                  <span className="mb-1 block opacity-75">
                    {t('mahjong:realistic_dama_defense_label')}
                  </span>
                  <select
                    value={settings.realisticKDama}
                    disabled={!settings.realisticRon}
                    onChange={(e) => onUpdateSettings({ realisticKDama: Number(e.target.value) })}
                    className="futari-select w-full tabular-nums disabled:opacity-45"
                  >
                    {(
                      [
                        [2.2, t('mahjong:settings_dama_cautious')],
                        [2.5, t('mahjong:settings_dama_alert')],
                        [3.0, t('mahjong:settings_def_houou')],
                        [3.5, t('mahjong:settings_dama_loose')],
                        [4.0, t('mahjong:settings_def_none')],
                      ] as const
                    ).map(([v, label]) => (
                      <option key={v} value={v}>
                        {label} (
                        {isSanma
                          ? `3P k=${effectiveRealisticK(v, true).toFixed(2)}`
                          : `k=${v.toFixed(1)}`}
                        )
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="mb-1 block opacity-75">
                    {t('mahjong:settings_ippatsu_label')}
                  </span>
                  <select
                    value={settings.realisticIppatsuKeep}
                    onChange={(e) =>
                      onUpdateSettings({ realisticIppatsuKeep: Number(e.target.value) })
                    }
                    className="futari-select w-full tabular-nums"
                  >
                    <option value={0.75}>{t('mahjong:settings_ippatsu_75')}</option>
                    <option value={0.8}>{t('mahjong:settings_ippatsu_80')}</option>
                    <option value={0.85}>{t('mahjong:settings_ippatsu_85')}</option>
                    <option value={0.9}>{t('mahjong:settings_ippatsu_90')}</option>
                    <option value={1.0}>{t('mahjong:settings_ippatsu_100')}</option>
                  </select>
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Collapsible Advanced Engine / Performance Settings */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] text-xs overflow-hidden">
          <button
            type="button"
            aria-expanded={engineExpanded}
            onClick={() => setEngineExpanded((v) => !v)}
            className="flex w-full items-center justify-between gap-3 p-3.5 text-left transition hover:bg-[var(--input-bg)] cursor-pointer"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold">{t('mahjong:engine_perf_card_title')}</span>
              </div>
              <p className="text-[11px] opacity-75 tabular-nums">
                {(() => {
                  const presetLabel =
                    settings.maxCacheStates <= 100_000
                      ? t('mahjong:engine_cache_cap_100k')
                      : settings.maxCacheStates <= 300_000
                        ? t('mahjong:engine_cache_cap_300k')
                        : settings.maxCacheStates <= 500_000
                          ? t('mahjong:engine_cache_cap_500k')
                          : t('mahjong:engine_cache_cap_1m');
                  return `${t('mahjong:engine_cache_cap_label')}: ${presetLabel} · ${t('mahjong:realistic_advanced_toggle_hint')}`;
                })()}
              </p>
            </div>
            {engineExpanded ? (
              <ChevronUp className="h-4 w-4 shrink-0 opacity-75" />
            ) : (
              <ChevronDown className="h-4 w-4 shrink-0 opacity-75" />
            )}
          </button>

          {engineExpanded && (
            <div className="space-y-3 border-t border-[var(--border-subtle)] p-3.5">
              <p className="max-w-2xl text-[11px] opacity-80">{t('mahjong:engine_perf_desc')}</p>
              <label className="block max-w-md">
                <span className="mb-1 block opacity-75">{t('mahjong:engine_cache_cap_label')}</span>
                <select
                  value={settings.maxCacheStates}
                  onChange={(e) => onUpdateSettings({ maxCacheStates: Number(e.target.value) })}
                  className="futari-select w-full tabular-nums"
                >
                  <option value={100_000}>{t('mahjong:engine_cache_cap_100k')}</option>
                  <option value={300_000}>{t('mahjong:engine_cache_cap_300k')}</option>
                  <option value={500_000}>{t('mahjong:engine_cache_cap_500k')}</option>
                  <option value={1_000_000}>{t('mahjong:engine_cache_cap_1m')}</option>
                </select>
              </label>
            </div>
          )}
        </div>
      </section>

      {/* 2. Language, Terminology & Extensible Language Packs */}
      <section className="futari-panel p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Globe className="h-5 w-5 text-emerald-400" />
          <h2 className="text-base font-bold">{t('common:settings_lang_title')}</h2>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 text-xs">
          <label className="block">
            <span className="mb-1 block opacity-75">{t('common:language_label')}</span>
            <select
              value={settings.language}
              onChange={(e) => void handleLanguageChange(e.target.value)}
              className="futari-select w-full"
            >
              {packs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.nativeName} ({p.englishName}) [{p.bcp47}]
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('common:terminology_label')}</span>
            <select
              value={settings.terminology}
              disabled={settings.language === 'ja'}
              onChange={(e) => void handleTerminologyChange(e.target.value as TerminologyPreset)}
              className="futari-select w-full disabled:opacity-50"
            >
              <option value="romaji">{t('common:terminology_romaji')}</option>
              <option value="translated">{t('common:terminology_translated')}</option>
              <option value="jp_kanji">{t('common:terminology_jp_kanji')}</option>
            </select>
            {settings.language === 'ja' && (
              <span className="mt-1 block text-[11px] opacity-60">
                {t('common:terminology_ja_note')}
              </span>
            )}
          </label>
        </div>

        <div className="flex flex-wrap gap-4 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={settings.glossaryTooltips}
              onChange={(e) => onUpdateSettings({ glossaryTooltips: e.target.checked })}
              className="rounded accent-emerald-500"
            />
            <span>{t('common:glossary_tooltips_label')}</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={settings.translatorMode}
              onChange={(e) => onUpdateSettings({ translatorMode: e.target.checked })}
              className="rounded accent-emerald-500"
            />
            <span>{t('common:translator_mode_label')}</span>
          </label>
        </div>

        {settings.translatorMode && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-500/10 p-3 text-xs">
            <span className={`font-semibold ${isLight ? 'text-amber-900' : 'text-amber-200'}`}>
              {t('common:translator_completion', {
                percent: completion.percent,
                missing: completion.missingCount,
              })}
            </span>
            <button
              type="button"
              onClick={handleExportTemplate}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              {t('common:translator_export_missing')}
            </button>
          </div>
        )}

        {/* Drag-and-Drop Runtime JSON Pack Importer */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            const file = e.dataTransfer.files?.[0];
            if (file) void handlePackFile(file);
          }}
          className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 text-center text-xs transition ${
            dragActive
              ? 'border-emerald-400 bg-emerald-500/15'
              : 'border-[var(--border-subtle)] bg-[var(--input-bg)]'
          }`}
        >
          <Upload className="mb-2 h-5 w-5 opacity-70" />
          <div className="font-semibold">{t('common:pack_import_title')}</div>
          <p className="mt-1 max-w-md opacity-70">{t('common:pack_import_hint')}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <label className="futari-btn-primary cursor-pointer px-3 py-1.5 text-xs">
              {t('common:pack_import_browse')}
              <input
                type="file"
                accept=".json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handlePackFile(f);
                  e.target.value = '';
                }}
              />
            </label>
            <button
              type="button"
              onClick={handleExportTemplate}
              className="futari-btn-secondary px-3 py-1.5 text-xs"
            >
              {t('common:pack_import_template')}
            </button>
          </div>
        </div>

        {/* Installed External Packs List */}
        {packs.some((p) => p.id !== 'en' && p.id !== 'ja') && (
          <div className="space-y-1.5 text-xs">
            {packs
              .filter((p) => p.id !== 'en' && p.id !== 'ja')
              .map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-lg bg-[var(--input-bg)] px-3 py-2"
                >
                  <span>
                    <strong>{p.nativeName}</strong> ({p.englishName}) · {p.bcp47}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await removeExternalLanguagePack(p.id, settings.terminology);
                      setPacks(listInstalledPacks());
                      if (settings.language === p.id) onUpdateSettings({ language: 'en' });
                    }}
                    className={`inline-flex items-center gap-1 ${
                      isLight
                        ? 'text-rose-700 hover:text-rose-800'
                        : 'text-rose-300 hover:text-rose-200'
                    }`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t('common:pack_import_remove')}
                  </button>
                </div>
              ))}
          </div>
        )}
      </section>

      {/* 3. Tile Graphics & Back Style Gallery */}
      <section className="futari-panel p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold">{t('common:tileset_section_title')}</h2>
            <p className="mt-0.5 text-[11px] opacity-70">{t('common:tileset_section_hint')}</p>
          </div>
          <label className="inline-flex items-center gap-2">
            <span className="opacity-75">{t('common:indices_label')}:</span>
            <select
              value={settings.tileIndices}
              onChange={(e) => onUpdateSettings({ tileIndices: e.target.value as TileIndicesMode })}
              className="futari-select text-xs"
            >
              <option value="all">{t('common:indices_all')}</option>
              <option value="manzu_honors">{t('common:indices_manzu_honors')}</option>
              <option value="off">{t('common:indices_off')}</option>
            </select>
          </label>
        </div>

        {/* 7 Tile Style Cards with Live Previews */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {(
            [
              'classic',
              'black',
              'vintage_bone',
              'midnight_jade',
              'sakura',
              'colorblind',
            ] as TileSetId[]
          ).map((setId) => {
            const active = settings.tileSet === setId;
            const previewTiles: Tile[] = [
              { kind: 0, is_red: false }, // 1m
              { kind: 13, is_red: true }, // 0p
              { kind: 18, is_red: false }, // 1s
              { kind: 27, is_red: false }, // East
              { kind: 33, is_red: false }, // Chun
            ];
            return (
              <button
                key={setId}
                type="button"
                aria-pressed={active}
                onClick={() => onUpdateSettings({ tileSet: setId })}
                className={`flex flex-col gap-2 rounded-xl border p-3 text-left transition cursor-pointer ${
                  active
                    ? 'border-emerald-400 bg-emerald-500/15 ring-1 ring-emerald-400/50'
                    : 'border-[var(--border-subtle)] bg-[var(--input-bg)] hover:border-emerald-400/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold">{t(`common:tileset_${setId}`)}</span>
                  {active && (
                    <span className="rounded-full bg-emerald-400 px-1.5 py-0.5 text-[9px] font-black uppercase text-slate-950">
                      {t('common:active_badge')}
                    </span>
                  )}
                </div>
                <div
                  className="flex items-center gap-1 rounded-lg bg-emerald-950/55 px-2 py-2"
                  dir="ltr"
                >
                  {previewTiles.map((pt, idx) => (
                    <TileView
                      key={idx}
                      tile={pt}
                      size="xs"
                      theme={settings.theme}
                      tileSet={setId}
                      indicesMode={settings.tileIndices}
                      colorblindMarkers={settings.colorblindMarkers}
                    />
                  ))}
                  <TileView
                    faceDown
                    size="xs"
                    theme={settings.theme}
                    tileSet={setId}
                    tileBack={settings.tileBack}
                  />
                </div>
              </button>
            );
          })}
        </div>

        {/* Independent Tile Back Picker */}
        <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
          <span className="block font-semibold opacity-80">{t('common:tileback_label')}</span>
          <div className="flex flex-wrap gap-2">
            {(['auto', 'red', 'emerald', 'blue', 'gold', 'obsidian', 'sakura'] as TileBackId[]).map(
              (backId) => {
                const active = settings.tileBack === backId;
                return (
                  <button
                    key={backId}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onUpdateSettings({ tileBack: backId })}
                    className={`inline-flex items-center gap-2 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition cursor-pointer ${
                      active
                        ? 'border-emerald-400 bg-emerald-500/15 ring-1 ring-emerald-400/50'
                        : 'border-[var(--border-subtle)] bg-[var(--input-bg)] hover:border-emerald-400/40'
                    }`}
                  >
                    <TileView
                      faceDown
                      size="xs"
                      theme={settings.theme}
                      tileSet={settings.tileSet}
                      tileBack={backId}
                    />
                    <span>{t(`common:tileback_${backId}`)}</span>
                  </button>
                );
              },
            )}
          </div>
        </div>
      </section>

      {/* 4. Visual, Accessibility & Multi-User Profiles */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <section className="futari-panel p-5 space-y-3 text-xs">
          <h2 className="text-base font-bold">{t('common:settings_display_title')}</h2>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('common:theme_label')}</span>
            <select
              value={settings.theme}
              onChange={(e) => onUpdateSettings({ theme: e.target.value as ThemeId })}
              className="futari-select w-full"
            >
              <option value="felt">{t('common:theme_felt')}</option>
              <option value="dark">{t('common:theme_dark')}</option>
              <option value="light">{t('common:theme_light')}</option>
              <option value="high_contrast">{t('common:theme_high_contrast')}</option>
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('mahjong:assist_badge_mode')}</span>
            <select
              value={settings.assistBadgeStyle}
              onChange={(e) =>
                onUpdateSettings({ assistBadgeStyle: e.target.value as AssistBadgeStyle })
              }
              className="futari-select w-full"
            >
              <option value="classic">{t('mahjong:assist_badge_classic')}</option>
              <option value="ev_loss">{t('mahjong:assist_badge_ev_loss')}</option>
            </select>
          </label>

          <label className="flex cursor-pointer items-center gap-2 pt-1">
            <input
              type="checkbox"
              checked={settings.colorblindMarkers}
              onChange={(e) => onUpdateSettings({ colorblindMarkers: e.target.checked })}
              className="rounded accent-emerald-500"
            />
            <span>{t('common:colorblind_label')}</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={settings.soundEnabled}
              onChange={(e) => onUpdateSettings({ soundEnabled: e.target.checked })}
              className="rounded accent-emerald-500"
            />
            <span>{t('common:sound_label')}</span>
          </label>

          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={settings.showChangelogOnUpdate}
                onChange={(e) => onUpdateSettings({ showChangelogOnUpdate: e.target.checked })}
                className="rounded accent-emerald-500"
              />
              <span>{t('common:settings_changelog_auto')}</span>
            </label>
            <button
              type="button"
              onClick={onOpenChangelog}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <History
                className={`h-3.5 w-3.5 ${isLight ? 'text-emerald-700' : 'text-emerald-300'}`}
              />
              {t('common:settings_changelog_view', { version: APP_VERSION })}
            </button>
          </div>
        </section>

        <section className="futari-panel p-5 space-y-3 text-xs">
          <div className="flex items-center gap-2">
            <User className="h-4 w-4 text-emerald-400" />
            <h2 className="text-base font-bold">{t('common:settings_profiles_title')}</h2>
          </div>
          <p className="opacity-70">{t('common:settings_profiles_hint')}</p>

          <label className="block">
            <span className="mb-1 block opacity-75">{t('common:profile_label')}</span>
            <select
              value={settings.activeProfileId}
              onChange={(e) => onUpdateSettings({ activeProfileId: e.target.value })}
              className="futari-select w-full"
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <div className="flex gap-2 pt-1">
            <input
              type="text"
              maxLength={64}
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder={t('common:profile_new_placeholder')}
              className="futari-input flex-1"
            />
            <button
              type="button"
              onClick={() => void handleAddProfile()}
              className="futari-btn-primary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('common:profile_add')}
            </button>
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-4">
            <div className="mb-1.5 flex items-center gap-1.5 font-bold">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <span>{t('common:settings_admin_title')}</span>
            </div>
            <p className="mb-2 opacity-70">{t('common:settings_admin_hint')}</p>
            <button
              type="button"
              onClick={onOpenAdminInbox}
              className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {t('common:settings_admin_open')}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
