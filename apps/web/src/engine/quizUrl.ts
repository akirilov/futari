/**
 * Shareable Position & Spoiler-Free Quiz URL hash encoder/decoder.
 *
 * Isolates the untrusted URL-hash parsing boundary from core engine types.
 * All incoming hash parameters are length-bounded, allowlist-validated, and
 * range-clamped before reaching the WASM solver or React state.
 */

import type { EvModel, PracticeMode, RulePreset, Wind } from './types';

export interface QuizUrlParams {
  handMpsz: string;
  doraMpsz: string;
  turn: number;
  preset: RulePreset;
  quiz: boolean;
  discardsMpsz?: string;
  mode?: PracticeMode;
  evModel?: EvModel;
  roundWind?: Wind;
  seatWind?: Wind;
  sanma?: boolean;
  kitaCount?: number;
  ankansMpsz?: string;
}

const VALID_PRESETS: readonly RulePreset[] = ['mahjong_soul', 'tenhou', 'classic_hmr', 'custom'];
const VALID_MODES: readonly PracticeMode[] = ['normal', 'chinitsu', 'honitsu', 'kokushi'];
const VALID_WINDS: readonly Wind[] = ['east', 'south', 'west', 'north'];

/** Encodes a table position into a compact `#h=...&d=...` URL on the current origin. */
export function encodeQuizUrl(params: QuizUrlParams): string {
  const sp = new URLSearchParams();
  sp.set('h', params.handMpsz);
  sp.set('d', params.doraMpsz);
  sp.set('t', String(params.turn));
  sp.set('p', params.preset);
  if (params.discardsMpsz) sp.set('r', params.discardsMpsz);
  if (params.mode && params.mode !== 'normal') sp.set('m', params.mode);
  if (params.evModel && (params.evModel !== 'solo' || (params.mode ?? 'normal') === 'normal')) {
    sp.set('e', params.evModel);
  }
  if (params.roundWind && params.roundWind !== 'east') sp.set('rw', params.roundWind);
  if (params.seatWind && params.seatWind !== 'east') sp.set('sw', params.seatWind);
  if (params.sanma) sp.set('s', '1');
  if (params.kitaCount && params.kitaCount > 0) sp.set('k', String(Math.min(4, params.kitaCount)));
  if (params.ankansMpsz) sp.set('ak', params.ankansMpsz);
  if (params.quiz) sp.set('quiz', '1');
  return `${window.location.origin}${window.location.pathname}#${sp.toString()}`;
}

/**
 * Parses and validates an untrusted URL hash (`#h=...`).
 * Returns `null` if the hash is missing `h=`, exceeds 512 bytes, or has an empty/oversized hand.
 */
export function parseQuizHash(hash: string): QuizUrlParams | null {
  const clean = hash.replace(/^#/, '');
  if (clean.length > 512 || !clean.includes('h=')) return null;
  const sp = new URLSearchParams(clean);
  const handMpsz = (sp.get('h') || '').trim();
  if (!handMpsz || handMpsz.length > 64) return null;
  const doraMpsz = (sp.get('d') || '1m').trim().slice(0, 24);
  const parsedTurn = Math.trunc(Number(sp.get('t') || '6'));
  const turn = Number.isFinite(parsedTurn) ? Math.max(1, Math.min(24, parsedTurn)) : 6;
  const presetRaw = sp.get('p') as RulePreset | null;
  const preset: RulePreset =
    presetRaw && VALID_PRESETS.includes(presetRaw) ? presetRaw : 'mahjong_soul';
  const quiz = sp.get('quiz') === '1';

  const result: QuizUrlParams = { handMpsz, doraMpsz, turn, preset, quiz };

  const discardsMpsz = (sp.get('r') || '').trim();
  if (discardsMpsz && discardsMpsz.length <= 96) {
    result.discardsMpsz = discardsMpsz;
  }
  const modeRaw = sp.get('m') as PracticeMode | null;
  if (modeRaw && VALID_MODES.includes(modeRaw)) {
    result.mode = modeRaw;
  }
  const evRaw = sp.get('e');
  if (evRaw === 'realistic_4p' || evRaw === 'solo') {
    result.evModel = evRaw;
  }
  const rwRaw = sp.get('rw') as Wind | null;
  if (rwRaw && VALID_WINDS.includes(rwRaw)) {
    result.roundWind = rwRaw;
  }
  const swRaw = sp.get('sw') as Wind | null;
  if (swRaw && VALID_WINDS.includes(swRaw)) {
    result.seatWind = swRaw;
  }
  if (sp.get('s') === '1') {
    result.sanma = true;
  }
  const kitaRaw = Math.trunc(Number(sp.get('k') || '0'));
  if (Number.isFinite(kitaRaw) && kitaRaw > 0) {
    result.kitaCount = Math.min(4, kitaRaw);
  }
  const ankansMpsz = (sp.get('ak') || '').trim();
  if (ankansMpsz && ankansMpsz.length <= 16) {
    result.ankansMpsz = ankansMpsz;
  }
  return result;
}
