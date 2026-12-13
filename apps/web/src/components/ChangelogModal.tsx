/**
 * "What's New" and full release-history modal driven by `data/changelog.ts`.
 * Automatically opens on major updates when `settings.showChangelogOnUpdate` is enabled.
 */

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bug, History, Sparkles, Wrench, X } from 'lucide-react';
import { APP_VERSION, CHANGELOG_RELEASES, type ChangelogRelease } from '../data/changelog';
import type { ThemeId } from '../engine/types';

export interface ChangelogModalProps {
  open: boolean;
  mode: 'update' | 'all';
  theme: ThemeId;
  previousVersion?: string | null;
  releases: ChangelogRelease[];
  showChangelogOnUpdate: boolean;
  onToggleShowOnUpdate: (next: boolean) => void;
  onClose: (opts: { dontShowAgain: boolean }) => void;
}

export const ChangelogModal: React.FC<ChangelogModalProps> = ({
  open,
  mode,
  theme,
  previousVersion,
  releases,
  showChangelogOnUpdate,
  onToggleShowOnUpdate,
  onClose,
}) => {
  const { t } = useTranslation(['common']);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [showFullHistory, setShowFullHistory] = useState(false);

  useEffect(() => {
    if (open) {
      setDontShowAgain(false);
      setShowFullHistory(mode === 'all');
    }
  }, [open, mode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose({ dontShowAgain });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [dontShowAgain, onClose, open]);

  if (!open) return null;

  const isLight = theme === 'light';
  const displayedReleases = showFullHistory ? CHANGELOG_RELEASES : releases;
  const hasOlderReleases =
    mode === 'update' && !showFullHistory && releases.length < CHANGELOG_RELEASES.length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="futari-changelog-title"
      onClick={() => onClose({ dontShowAgain })}
    >
      <div
        className="futari-panel flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Pinned Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] p-4 sm:p-5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles
                className={`h-5 w-5 shrink-0 ${isLight ? 'text-emerald-700' : 'text-emerald-400'}`}
                aria-hidden="true"
              />
              <h2 id="futari-changelog-title" className="text-base font-extrabold tracking-tight">
                {mode === 'update'
                  ? t('common:changelog_title_update')
                  : t('common:changelog_title_all')}
              </h2>
              <span
                className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-bold ${
                  isLight
                    ? 'border-emerald-700/35 bg-emerald-100 text-emerald-900'
                    : 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200'
                }`}
              >
                {mode === 'update' && previousVersion
                  ? `v${previousVersion} → v${APP_VERSION}`
                  : `v${APP_VERSION}`}
              </span>
            </div>
            <p className="text-xs opacity-75">
              {mode === 'update'
                ? releases.length === 1
                  ? t('common:changelog_sub_single')
                  : t('common:changelog_sub_multi', {
                      count: releases.length,
                      prev: previousVersion ?? '',
                    })
                : t('common:changelog_sub_all', { count: CHANGELOG_RELEASES.length })}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onClose({ dontShowAgain })}
            aria-label={t('common:btn_close')}
            className="futari-btn-secondary inline-flex h-8 w-8 shrink-0 items-center justify-center p-0 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Newsfeed Release List (Newest → Oldest) */}
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-5 text-xs">
          {displayedReleases.map((rel, idx) => (
            <section
              key={rel.version}
              className={`space-y-3 ${idx > 0 ? 'border-t border-[var(--border-subtle)] pt-5' : ''}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-xs font-extrabold ${
                      isLight
                        ? 'border border-emerald-700/30 bg-emerald-100 text-emerald-900'
                        : 'bg-white/10 text-emerald-200'
                    }`}
                  >
                    v{rel.version}
                  </span>
                  {rel.title && <h3 className="text-sm font-bold">{rel.title}</h3>}
                </div>
                <span className="font-mono text-[11px] opacity-65">{rel.date}</span>
              </div>

              {rel.major.length > 0 && (
                <div
                  className={`rounded-xl border p-3 space-y-1.5 ${
                    isLight
                      ? 'border-emerald-600/30 bg-emerald-50/90'
                      : 'border-emerald-400/30 bg-emerald-500/10'
                  }`}
                >
                  <div
                    className={`flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider ${
                      isLight ? 'text-emerald-800' : 'text-emerald-300'
                    }`}
                  >
                    <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('common:changelog_section_major')}</span>
                  </div>
                  <ul className="list-disc space-y-1.5 ps-5 leading-relaxed opacity-95">
                    {rel.major.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {rel.minor.length > 0 && (
                <div
                  className={`rounded-xl border p-3 space-y-1.5 ${
                    isLight ? 'border-sky-600/30 bg-sky-50/90' : 'border-sky-400/25 bg-sky-500/10'
                  }`}
                >
                  <div
                    className={`flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider ${
                      isLight ? 'text-sky-800' : 'text-sky-300'
                    }`}
                  >
                    <Wrench className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('common:changelog_section_minor')}</span>
                  </div>
                  <ul className="list-disc space-y-1.5 ps-5 leading-relaxed opacity-90">
                    {rel.minor.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {rel.bugfixes.length > 0 && (
                <div
                  className={`rounded-xl border p-3 space-y-1.5 ${
                    isLight
                      ? 'border-amber-600/35 bg-amber-50/90'
                      : 'border-amber-400/25 bg-amber-500/10'
                  }`}
                >
                  <div
                    className={`flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider ${
                      isLight ? 'text-amber-800' : 'text-amber-300'
                    }`}
                  >
                    <Bug className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('common:changelog_section_bugfixes')}</span>
                  </div>
                  <ul className="list-disc space-y-1.5 ps-5 leading-relaxed opacity-90">
                    {rel.bugfixes.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          ))}

          {hasOlderReleases && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => setShowFullHistory(true)}
                className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer"
              >
                <History className="h-3.5 w-3.5" />
                {t('common:changelog_show_all', { count: CHANGELOG_RELEASES.length })}
              </button>
            </div>
          )}
        </div>

        {/* Pinned Footer */}
        <div
          className={`flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] px-4 sm:px-5 py-3.5 text-xs ${
            isLight ? 'bg-slate-100/90' : 'bg-black/20'
          }`}
        >
          {mode === 'update' ? (
            <label className="inline-flex cursor-pointer items-center gap-2 opacity-90 hover:opacity-100">
              <input
                type="checkbox"
                checked={dontShowAgain}
                onChange={(e) => setDontShowAgain(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>{t('common:changelog_dont_show')}</span>
            </label>
          ) : (
            <label className="inline-flex cursor-pointer items-center gap-2 opacity-90 hover:opacity-100">
              <input
                type="checkbox"
                checked={showChangelogOnUpdate}
                onChange={(e) => onToggleShowOnUpdate(e.target.checked)}
                className="rounded accent-emerald-500"
              />
              <span>{t('common:changelog_auto_show')}</span>
            </label>
          )}

          <button
            type="button"
            onClick={() => onClose({ dontShowAgain })}
            className="futari-btn-primary px-4 py-1.5 text-xs font-bold cursor-pointer"
          >
            {mode === 'update' ? t('common:btn_got_it') : t('common:btn_close')}
          </button>
        </div>
      </div>
    </div>
  );
};
