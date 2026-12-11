import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { getGlossaryEntry } from './i18n';

interface TermProps {
  id: string;
  label?: string;
  showTooltip?: boolean;
  className?: string;
}

const TOOLTIP_WIDTH = 256;
const VIEWPORT_MARGIN = 8;

/**
 * Renders a localized Mahjong domain term respecting the active Terminology Preset
 * (Romaji / Translated English / Kanji) with an optional learner glossary tooltip.
 *
 * Uses a fixed portal into `document.body` so tooltips are never clipped by
 * `overflow-x-auto` tables or occluded behind sibling stacking contexts (e.g. toolbars/headers).
 */
export const Term: React.FC<TermProps> = ({
  id,
  label: labelOverride,
  showTooltip = true,
  className = '',
}) => {
  const { t, i18n } = useTranslation('terms');
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const tooltipRef = useRef<HTMLSpanElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; placement: 'top' | 'bottom' } | null>(
    null,
  );

  const label = labelOverride ?? t(id, { defaultValue: id });
  const entry = showTooltip ? getGlossaryEntry(id, i18n.language) : undefined;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) {
      setPos(null);
      return;
    }

    const updatePosition = () => {
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const tipWidth = tooltipRef.current?.offsetWidth || TOOLTIP_WIDTH;
      const tipHeight = tooltipRef.current?.offsetHeight || 110;
      const vw = window.innerWidth;

      const idealLeft = rect.left + rect.width / 2 - tipWidth / 2;
      const clampedLeft = Math.max(
        VIEWPORT_MARGIN,
        Math.min(idealLeft, vw - tipWidth - VIEWPORT_MARGIN),
      );

      const gap = 8;
      const fitsAbove = rect.top >= tipHeight + gap + VIEWPORT_MARGIN;
      if (fitsAbove) {
        setPos({
          left: clampedLeft,
          top: rect.top - tipHeight - gap,
          placement: 'top',
        });
      } else {
        setPos({
          left: clampedLeft,
          top: rect.bottom + gap,
          placement: 'bottom',
        });
      }
    };

    updatePosition();
    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
    };
  }, [open]);

  if (!entry) {
    return <span className={className}>{label}</span>;
  }

  return (
    <span
      ref={triggerRef}
      className={`relative inline-flex items-center cursor-help underline decoration-dotted decoration-current/50 underline-offset-2 ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      tabIndex={0}
    >
      {label}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <span
            ref={tooltipRef}
            role="tooltip"
            style={{
              position: 'fixed',
              left: pos ? `${pos.left}px` : '-9999px',
              top: pos ? `${pos.top}px` : '-9999px',
              width: `${TOOLTIP_WIDTH}px`,
              zIndex: 9999,
            }}
            className="pointer-events-none block rounded-lg border border-white/15 bg-slate-950/95 p-3 text-start text-xs font-normal text-slate-100 shadow-2xl backdrop-blur"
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
          </span>,
          document.body,
        )}
    </span>
  );
};
