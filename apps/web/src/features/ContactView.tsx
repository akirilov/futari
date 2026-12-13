/**
 * About / Open-Source / AI Disclaimer / Support view with quick triggers for Feedback & Changelog.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Code2,
  Coffee,
  Cpu,
  ExternalLink,
  HeartHandshake,
  History,
  MessageSquarePlus,
} from 'lucide-react';
import { APP_VERSION } from '../data/changelog';
import type { ThemeId } from '../engine/types';

interface ContactViewProps {
  theme?: ThemeId;
  onOpenFeedback: () => void;
  onOpenChangelog: () => void;
}

const GITHUB_REPO_URL = 'https://github.com/akirilov/futari';

export const ContactView: React.FC<ContactViewProps> = ({
  theme = 'dark',
  onOpenFeedback,
  onOpenChangelog,
}) => {
  const { t } = useTranslation(['common']);
  const isLight = theme === 'light';
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <section className="futari-panel p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="rounded-full bg-emerald-400 px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wider text-slate-950">
              {t('common:about_open_source')}
            </span>
            <h2 className="text-lg font-extrabold tracking-tight">{t('common:about_title')}</h2>
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--input-bg)] px-2 py-0.5 font-mono text-[11px] font-semibold opacity-80">
              v{APP_VERSION}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenChangelog}
            className="futari-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer"
          >
            <History
              className={`h-3.5 w-3.5 ${isLight ? 'text-emerald-700' : 'text-emerald-300'}`}
            />
            {t('common:about_changelog')}
          </button>
        </div>

        <p className="text-sm leading-relaxed opacity-90">
          {t('common:about_intro_prefix')}
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={`font-semibold underline underline-offset-2 ${
              isLight
                ? 'text-emerald-700 hover:text-emerald-800'
                : 'text-emerald-400 hover:text-emerald-300'
            }`}
          >
            {t('common:about_intro_link')}
          </a>
          {t('common:about_intro_suffix')}
        </p>

        <div className="flex items-start gap-3 rounded-xl border border-emerald-400/35 bg-emerald-500/10 p-4 text-xs leading-relaxed">
          <HeartHandshake className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" aria-hidden="true" />
          <div>
            <div className="font-bold">{t('common:about_contribute_title')}</div>
            <p className="mt-1 opacity-85">{t('common:about_contribute_body')}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1">
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="group flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-4 transition hover:border-emerald-400/60"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white shadow">
                <Code2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-bold">GitHub</div>
                <div className="truncate font-mono text-xs opacity-75">akirilov/futari</div>
              </div>
            </div>
            <ExternalLink
              className="h-4 w-4 shrink-0 opacity-60 transition group-hover:translate-x-0.5 group-hover:text-emerald-400 group-hover:opacity-100"
              aria-hidden="true"
            />
          </a>

          <a
            href="https://discordapp.com/users/164251586749661184"
            target="_blank"
            rel="noopener noreferrer"
            className="group flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-4 transition hover:border-indigo-400/60"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-500 text-white shadow">
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden="true">
                  <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
                </svg>
              </div>
              <div className="min-w-0">
                <div className="text-sm font-bold">Discord</div>
                <div className="truncate font-mono text-xs opacity-75">
                  {t('common:about_discord_profile')}
                </div>
              </div>
            </div>
            <ExternalLink
              className="h-4 w-4 shrink-0 opacity-60 transition group-hover:translate-x-0.5 group-hover:text-indigo-400 group-hover:opacity-100"
              aria-hidden="true"
            />
          </a>
        </div>
      </section>

      <section className="futari-panel p-6 space-y-3">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
          <h3 className="text-sm font-extrabold tracking-tight">{t('common:about_ai_title')}</h3>
        </div>

        <ul className="list-disc space-y-2 ps-5 text-xs leading-relaxed opacity-85">
          <li>{t('common:about_ai_1')}</li>
          <li>{t('common:about_ai_2')}</li>
          <li>{t('common:about_ai_3')}</li>
          <li>{t('common:about_ai_4')}</li>
        </ul>
      </section>

      <section className="futari-panel flex flex-wrap items-center justify-between gap-3 p-5 text-xs">
        <div>
          <div className="text-sm font-bold">{t('common:about_support_title')}</div>
          <p className="mt-0.5 opacity-75">{t('common:about_support_body')}</p>
        </div>
        <a
          href="https://www.buymeacoffee.com/linklocked"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-lg border border-black/80 bg-[#FFDD00] px-4 py-2 text-xs font-extrabold text-black shadow transition hover:brightness-95"
        >
          <Coffee className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t('common:about_support_btn')}</span>
          <ExternalLink className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
        </a>
      </section>

      <section className="futari-panel flex flex-wrap items-center justify-between gap-3 p-5 text-xs">
        <div>
          <div className="text-sm font-bold">{t('common:about_feedback_title')}</div>
          <p className="mt-0.5 opacity-75">{t('common:about_feedback_body')}</p>
        </div>
        <button
          type="button"
          onClick={onOpenFeedback}
          className="futari-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs cursor-pointer"
        >
          <MessageSquarePlus className="h-4 w-4" />
          {t('common:about_feedback_btn')}
        </button>
      </section>
    </div>
  );
};
