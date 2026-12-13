/**
 * Single source of truth for deriving active table and UI capabilities from `AppSettings`
 * or an explicit `(rules, evModel)` pair (e.g., inside `HandReviewView`).
 *
 * Centralizes Classic (`solo`) vs. Realistic (`realistic_4p`) isolation rules so PlayView,
 * DiscardTablePanel, PlayToolbar, HandEditorView, HandReviewView, SettingsView, YakuOddsModal,
 * and App share identical capability predicates.
 */

import type { EvModel, PracticeMode, Rules } from './types';
import type { AppSettings } from '../storage/db';

/**
 * Mirrors Rust `Rules::allows_kind`: returns true if `kind` (`0..=33`) exists in the
 * wall for `(mode, sanma)`.
 */
export function isKindAllowedInDeck(kind: number, mode: PracticeMode, sanma: boolean): boolean {
  if (kind < 0 || kind >= 34) return false;
  if (mode === 'normal') {
    return !sanma || kind < 1 || kind > 7;
  }
  if (mode === 'chinitsu') {
    return sanma ? kind >= 9 && kind <= 17 : kind >= 0 && kind <= 8;
  }
  if (mode === 'honitsu') {
    return sanma ? (kind >= 9 && kind <= 17) || kind >= 27 : (kind >= 0 && kind <= 8) || kind >= 27;
  }
  // Kokushi: terminals (1m,9m,1p,9p,1s,9s) + honors (27..33)
  return (
    kind === 0 ||
    kind === 8 ||
    kind === 9 ||
    kind === 17 ||
    kind === 18 ||
    kind === 26 ||
    kind >= 27
  );
}

export interface ModeCapabilities {
  /** Resolved EV engine (`'solo'` for reduced-deck drills, otherwise configured `evModel`). */
  evModel: EvModel;
  isClassic: boolean;
  isRealistic: boolean;
  isSanma: boolean;
  /** True only when 3P Sanma Kita is active on a wall containing North (`4z`). */
  kitaEnabled: boolean;
  /**
   * True only when Closed Kan (Ankan) is allowed: requires `rules.ankan !== false`,
   * non-Kokushi mode, AND Realistic mode (Classic Solo / HMR never recommends Ankan).
   */
  ankanEnabled: boolean;
  /** True when the active engine actively tracks/penalizes furiten (gates `F` badges). */
  showFuritenBadges: boolean;
  /**
   * True in Realistic mode where automatic Riichi vs. Dama / Pure Dama splits are shown.
   * False in Classic Solo (strict HMR v1.52 faithfulness: auto-Riichi on tenpai, single EV per discard).
   */
  showRiichiDamaSplit: boolean;
  /**
   * True when 1-step same-shanten shape improvement (`improve_1shanten`) is active.
   * Always on in Realistic; off in Classic Solo unless the user explicitly enables Deep Tegawari.
   */
  improve1Shanten: boolean;
  /** Matches Rust `Rules::effective_max_turns()` for the active deck and Kita setting. */
  effectiveMaxTurns: number;
}

export function effectiveMaxTurnsForRules(rules: Rules): number {
  const sanma = Boolean(rules.sanma);
  const wallCount = sanma
    ? rules.mode === 'normal'
      ? 108
      : rules.mode === 'chinitsu'
        ? 36
        : rules.mode === 'honitsu'
          ? 64
          : 52
    : rules.mode === 'normal'
      ? 136
      : rules.mode === 'chinitsu'
        ? 36
        : rules.mode === 'honitsu'
          ? 64
          : 52;
  const kitaActive = sanma && rules.sanma_kita !== false && rules.mode !== 'chinitsu';
  const reserved = kitaActive ? 19 : 15;
  const maxPossible = Math.max(1, wallCount - reserved);
  const configured = Math.max(1, Math.min(24, Math.trunc(rules.max_turns || 18)));
  return Math.min(configured, maxPossible);
}

export function getModeCapabilities(
  input: Pick<AppSettings, 'rules' | 'evModel' | 'furitenAware' | 'realisticFuriten'> & {
    deepTegawari?: boolean;
  },
  overrides?: { rules?: Rules; evModel?: EvModel },
): ModeCapabilities {
  const rules = overrides?.rules ?? input.rules;
  const rawEvModel = overrides?.evModel ?? input.evModel;
  const evModel: EvModel = rules.mode === 'normal' ? rawEvModel : 'solo';
  const isClassic = evModel === 'solo';
  const isRealistic = !isClassic;
  const isSanma = Boolean(rules.sanma);
  const kitaEnabled = isSanma && rules.sanma_kita !== false && rules.mode !== 'chinitsu';
  const ankanEnabled = isRealistic && rules.ankan !== false && rules.mode !== 'kokushi';
  const showFuritenBadges = isRealistic ? input.realisticFuriten : input.furitenAware;
  const showRiichiDamaSplit = isRealistic;
  const improve1Shanten = isRealistic || Boolean(input.deepTegawari);
  const effectiveMaxTurns = effectiveMaxTurnsForRules(rules);

  return {
    evModel,
    isClassic,
    isRealistic,
    isSanma,
    kitaEnabled,
    ankanEnabled,
    showFuritenBadges,
    showRiichiDamaSplit,
    improve1Shanten,
    effectiveMaxTurns,
  };
}
