import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getGlossaryEntry } from './i18n';

interface TermProps {
  id: string;
  showTooltip?: boolean;
  className?: string;
}

/**
 * Renders a localized Mahjong domain term respecting the active Terminology Preset
 * (Romaji / Translated English / Kanji) with an optional learner glossary tooltip.
 */
export const Term: React.FC<TermProps> = ({ id, showTooltip = true, className = '' }) => {
  const { t, i18n } = useTranslation('terms');
  const [open, setOpen] = useState(false);

  const label = t(id, { defaultValue: id });
  const entry = showTooltip ? getGlossaryEntry(id, i18n.language) : undefined;

  if (!entry) {
    return <span className={className}>{label}</span>;
  }

  return (
    <span
      className={`relative inline-flex items-center cursor-help underline decoration-dotted decoration-current/50 underline-offset-2 ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      tabIndex={0}
    >
      {label}
      {open && (
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full start-1/2 z-50 mb-2 w-64 -translate-x-1/2 rounded-lg border border-white/15 bg-slate-950/95 p-3 text-start text-xs font-normal text-slate-100 shadow-xl backdrop-blur"
        >
          <span className="flex items-baseline justify-between gap-2 font-semibold text-emerald-300">
            <span>{entry.romaji ?? label}</span>
            {entry.kanji && <span className="text-slate-300">{entry.kanji}</span>}
          </span>
          {entry.english && (
            <span className="mt-0.5 block text-[11px] font-medium text-amber-200/90">
              {entry.english}
            </span>
          )}
          <span className="mt-1.5 block leading-relaxed text-slate-200">{entry.definition}</span>
        </span>
      )}
    </span>
  );
};
