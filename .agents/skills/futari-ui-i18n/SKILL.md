---
name: futari-ui-i18n
description: >-
  Checklist for modifying Futari's React UI views, popovers, keyboard shortcuts,
  themes, URL sharing, or EN/JA translations. Use when editing apps/web/src/ or
  locales/ to keep sibling views, themes, popovers, and i18n packs in sync.
---

# Futari UI, Themes & i18n Playbook

## 1. Sibling View Synchronization

When changing hand state, rules, badges, EV breakdowns, or tile interactions, check every view that renders or mutates the same concept:

- **Play:** `apps/web/src/features/PlayView.tsx`, `features/play/PlayToolbar.tsx`, `features/play/DiscardTablePanel.tsx`, `features/play/HandCompletionBanner.tsx`
- **Review:** `apps/web/src/features/HandReviewView.tsx`
- **Editor & Share Links:** `apps/web/src/features/HandEditorView.tsx`, `engine/quizUrl.ts`, `App.tsx`
- **Modals & Popovers:** `features/play/RiichiJudgmentModal.tsx`, `YakuOddsModal.tsx`, `AvgWinPopover.tsx`, `TenpaiWaitPopover.tsx`, `UkeirePopover.tsx`
- **Settings & Analytics:** `SettingsView.tsx`, `DetailedAnalysisView.tsx`, `SimulationView.tsx`

## 2. Mode & Popover Contracts

- Derive `ankanEnabled`, `kitaEnabled`, `showFuritenBadges`, `effectiveMaxTurns`, etc. exclusively from `getModeCapabilities(...)` (`apps/web/src/engine/modeCapabilities.ts`).
- Register interactive hover/click popovers with `popoverState.ts` (`claimActivePopover`) so only one popover stays open at a time, and key caches (`breakdownCache.ts`) on hand + river + rule flags + engine options.
- Guard async gameplay actions against double-click / rapid keyboard races, and gate hidden-view effects on `isActive` so `PlayView` never preempts `HandReviewView` on `analysisWorker`.

## 3. i18n & Theme Rules

1. **Zero hardcoded user-facing English** in JSX, tooltips, `aria-label`s, toasts, or validation errors.
2. Add every new key to **both** `locales/en/*.json` and `locales/ja/*.json` with matching ICU placeholders.
3. Run `npm run validate:i18n` and `npm run test:web` after every copy or locale change.
4. Check contrast across all 4 themes (`felt`, `dark`, `light`, `high_contrast`) — avoid hardcoded `text-slate-400`/`bg-slate-900` without theme-aware tokens on light surfaces.
