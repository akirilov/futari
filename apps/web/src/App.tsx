import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BarChart3,
  Cpu,
  Edit3,
  Gamepad2,
  Globe,
  Info,
  Keyboard,
  MessageSquarePlus,
  Settings,
} from 'lucide-react';
import { getEngine } from './engine/adapter';
import { buildAnkanQuad } from './engine/handUtils';
import {
  getWindSequence,
  parseQuizHash,
  RULES_PRESETS,
  type CustomScenario,
  type HandRecord,
} from './engine/types';
import {
  DEFAULT_SETTINGS,
  loadOrCreateSettings,
  loadProfileHands,
  saveSettings,
  type AppSettings,
} from './storage/db';
import { applyLanguageAndTerminology, initI18n } from './i18n/i18n';
import { PlayView } from './features/PlayView';
import { HandEditorView } from './features/HandEditorView';
import { DetailedAnalysisView } from './features/DetailedAnalysisView';
import { SimulationView } from './features/SimulationView';
import { SettingsView } from './features/SettingsView';
import { ContactView } from './features/ContactView';
import { HandReviewView } from './features/HandReviewView';
import { FeedbackModal } from './components/FeedbackModal';
import { AdminFeedbackModal } from './components/AdminFeedbackModal';
import { ChangelogModal } from './components/ChangelogModal';
import {
  APP_VERSION,
  CHANGELOG_RELEASES,
  compareVersions,
  shouldAutoShowChangelog,
  type ChangelogRelease,
} from './data/changelog';

type ActiveRoute = 'play' | 'editor' | 'analysis' | 'simulation' | 'settings' | 'contact';

export const App: React.FC = () => {
  const { t } = useTranslation(['common', 'mahjong']);
  const engine = useMemo(() => getEngine(), []);

  const [booted, setBooted] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [route, setRoute] = useState<ActiveRoute>('play');
  const [analysisSource, setAnalysisSource] = useState<'player' | 'com'>('player');
  const [externalScenario, setExternalScenario] = useState<{
    scenario: CustomScenario;
    quizMode: boolean;
    nonce: number;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showAdminInbox, setShowAdminInbox] = useState(false);
  const [changelogModal, setChangelogModal] = useState<{
    mode: 'update' | 'all';
    previousVersion?: string | null;
    releases: ChangelogRelease[];
  } | null>(null);
  const [statsRefreshToken, setStatsRefreshToken] = useState(0);
  const [playResetNonce, setPlayResetNonce] = useState(0);
  const [livePlayScenario, setLivePlayScenario] = useState<CustomScenario | null>(null);
  const [lastSavedRecord, setLastSavedRecord] = useState<HandRecord | null>(null);
  const [reviewState, setReviewState] = useState<{
    record: HandRecord;
    returnTo: ActiveRoute;
  } | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const scenarioNonceRef = useRef<number>(1);
  const nextScenarioNonce = useCallback(() => {
    scenarioNonceRef.current += 1;
    return scenarioNonceRef.current;
  }, []);

  const loadExternalScenario = useCallback(
    (scenario: CustomScenario, quizMode: boolean) => {
      const hasRulePatch =
        scenario.mode !== undefined ||
        scenario.sanma !== undefined ||
        scenario.round_wind !== undefined ||
        scenario.seat_wind !== undefined;
      if (hasRulePatch) {
        setSettings((prev) => {
          const nextSanma = scenario.sanma ?? Boolean(prev.rules.sanma);
          const nextMode = scenario.mode ?? prev.rules.mode;
          const rawSeat = scenario.seat_wind ?? prev.rules.seat_wind;
          const nextSeq = getWindSequence(prev.windMode, nextSanma);
          const nextKyokuIndex = nextSeq
            ? Math.min(prev.windKyokuIndex, nextSeq.length - 1)
            : prev.windKyokuIndex;
          const nextRules = {
            ...prev.rules,
            mode: nextMode,
            sanma: nextSanma,
            round_wind: scenario.round_wind ?? prev.rules.round_wind,
            seat_wind: nextSanma && rawSeat === 'north' ? ('west' as const) : rawSeat,
          };
          const windChanged =
            (scenario.round_wind !== undefined && scenario.round_wind !== prev.rules.round_wind) ||
            (scenario.seat_wind !== undefined && nextRules.seat_wind !== prev.rules.seat_wind);
          const next: AppSettings = {
            ...prev,
            windKyokuIndex: nextKyokuIndex,
            rules: nextRules,
            ...(windChanged ? { windMode: 'fixed' as const } : {}),
          };
          void saveSettings(next);
          return next;
        });
      }
      setReviewState(null);
      setExternalScenario({ scenario, quizMode, nonce: nextScenarioNonce() });
      setRoute('play');
    },
    [nextScenarioNonce],
  );

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next: AppSettings = { ...prev, ...patch };
      void saveSettings(next);
      return next;
    });
  }, []);

  // Apply visual theme attribute to root
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  // Load most recent saved hand for the active profile so "Last Run" review is immediately available
  useEffect(() => {
    if (!booted) return;
    let active = true;
    void loadProfileHands(settings.activeProfileId).then((hands) => {
      if (!active) return;
      const latestWithLog = [...hands]
        .reverse()
        .find((h) => (h.turn_log && h.turn_log.length > 0) || h.won);
      setLastSavedRecord(latestWithLog ?? null);
    });
    return () => {
      active = false;
    };
  }, [booted, settings.activeProfileId, statsRefreshToken]);

  const applyQuizHash = useCallback(
    async (hash: string, baseSettings: AppSettings): Promise<boolean> => {
      const hashQuiz = parseQuizHash(hash);
      if (!hashQuiz) return false;
      try {
        const [handTiles, doraTiles, discardTiles, ankanTiles] = await Promise.all([
          engine.parseMpsz(hashQuiz.handMpsz),
          engine.parseMpsz(hashQuiz.doraMpsz),
          hashQuiz.discardsMpsz ? engine.parseMpsz(hashQuiz.discardsMpsz) : Promise.resolve([]),
          hashQuiz.ankansMpsz ? engine.parseMpsz(hashQuiz.ankansMpsz) : Promise.resolve([]),
        ]);
        if (ankanTiles.length > 4) {
          throw new Error('Shared link contains more than 4 locked Ankans.');
        }
        const seenAnkanKinds = new Set<number>();
        for (const t of ankanTiles) {
          if (seenAnkanKinds.has(t.kind)) {
            throw new Error('Shared link contains duplicate Ankan tile kinds.');
          }
          seenAnkanKinds.add(t.kind);
        }
        const ankanQuads = ankanTiles.map(buildAnkanQuad);
        const expectedMaxHand = Math.max(2, 14 - 3 * ankanQuads.length);
        const expectedMinHand = Math.max(1, expectedMaxHand - 1);
        if (handTiles.length !== expectedMinHand && handTiles.length !== expectedMaxHand) {
          throw new Error(
            `Shared link hand must contain ${expectedMinHand} or ${expectedMaxHand} tiles.`,
          );
        }
        if (discardTiles.length > 24) {
          throw new Error('Shared link contains too many discard tiles.');
        }
        const doraIndicators = doraTiles.slice(0, 5);
        const minDoraIndicators = Math.min(5, 1 + ankanQuads.length);
        if (doraIndicators.length < minDoraIndicators) {
          throw new Error(
            `Shared link with ${ankanQuads.length} locked Ankan(s) requires at least ${minDoraIndicators} dora indicators.`,
          );
        }
        const isSanma = Boolean(hashQuiz.sanma);
        const kitaCount = isSanma ? Math.max(0, Math.min(4, hashQuiz.kitaCount ?? 0)) : 0;
        const counts = new Array<number>(34).fill(0);
        for (const tile of [
          ...handTiles,
          ...doraIndicators,
          ...discardTiles,
          ...ankanQuads.flat(),
        ]) {
          counts[tile.kind] += 1;
          if (counts[tile.kind] > 4) {
            throw new Error('Shared link contains more than 4 copies of a tile.');
          }
        }
        if (counts[30] + kitaCount > 4) {
          throw new Error('Shared link contains more than 4 North tiles including Kita.');
        }
        const targetMode = hashQuiz.mode ?? 'normal';
        const targetEvModel =
          hashQuiz.evModel ?? (targetMode === 'normal' ? baseSettings.evModel : 'solo');
        const baseRules =
          hashQuiz.preset !== 'custom' ? RULES_PRESETS[hashQuiz.preset] : baseSettings.rules;
        const rawSeat = hashQuiz.seatWind ?? baseRules.seat_wind;
        const nextRules = {
          ...baseRules,
          mode: targetMode,
          sanma: isSanma,
          round_wind: hashQuiz.roundWind ?? baseRules.round_wind,
          seat_wind: isSanma && rawSeat === 'north' ? ('west' as const) : rawSeat,
        };
        const merged: AppSettings = {
          ...baseSettings,
          rules: nextRules,
          evModel: targetEvModel,
          ...(hashQuiz.roundWind || hashQuiz.seatWind ? { windMode: 'fixed' as const } : {}),
        };
        setSettings(merged);
        setReviewState(null);
        setRoute('play');
        setExternalScenario({
          scenario: {
            hand: handTiles,
            dora_indicators: doraIndicators,
            discards: discardTiles,
            turn: hashQuiz.turn,
            kita_count: kitaCount > 0 ? kitaCount : undefined,
            ankans: ankanQuads.length > 0 ? ankanQuads : undefined,
          },
          quizMode: hashQuiz.quiz,
          nonce: nextScenarioNonce(),
        });
        return true;
      } catch {
        notify('Ignored invalid quiz link in URL.');
        return false;
      }
    },
    [engine, nextScenarioNonce, notify],
  );

  // Boot IndexedDB settings, i18next, WASM engine, and optional Quiz URL hash
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const loaded = await loadOrCreateSettings();
        await initI18n(loaded.language, loaded.terminology);
        await engine.init();

        const loadedQuiz = await applyQuizHash(window.location.hash, loaded);
        if (!loadedQuiz && mounted) {
          const hasUpdate = compareVersions(APP_VERSION, loaded.lastSeenVersion) > 0;
          if (hasUpdate && loaded.showChangelogOnUpdate) {
            const { shouldShow, unseen } = shouldAutoShowChangelog({
              lastSeenVersion: loaded.lastSeenVersion,
              showChangelogOnUpdate: loaded.showChangelogOnUpdate,
            });
            setSettings(loaded);
            if (shouldShow) {
              setChangelogModal({
                mode: 'update',
                previousVersion: loaded.lastSeenVersion,
                releases: unseen,
              });
            }
          } else if (hasUpdate && !loaded.showChangelogOnUpdate) {
            const synced: AppSettings = { ...loaded, lastSeenVersion: APP_VERSION };
            setSettings(synced);
            void saveSettings(synced);
          } else {
            setSettings(loaded);
          }
        }

        if (mounted) setBooted(true);
      } catch (err) {
        if (mounted) setBootError(String(err));
      }
    })();
    return () => {
      mounted = false;
    };
  }, [applyQuizHash, engine]);

  // Also load shared Quiz URLs when the hash changes in an already-open tab
  useEffect(() => {
    if (!booted) return;
    const onHashChange = () => {
      void applyQuizHash(window.location.hash, settings);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [applyQuizHash, booted, settings]);

  // Global navigation shortcuts (F10 Player Analysis, Ctrl+F10 COM Analysis, ? Shortcuts)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

      if (e.key === 'F10') {
        e.preventDefault();
        setAnalysisSource(e.ctrlKey ? 'com' : 'player');
        setRoute('analysis');
      } else if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((v) => !v);
      } else if (e.key === 'Escape' && showShortcuts) {
        setShowShortcuts(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showShortcuts]);

  if (bootError) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="futari-panel max-w-lg p-6 text-center">
          <h1 className="text-lg font-bold text-rose-400">Engine Initialization Error</h1>
          <p className="mt-2 font-mono text-xs opacity-80">{bootError}</p>
        </div>
      </div>
    );
  }

  if (!booted) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-6">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-emerald-400 border-t-transparent" />
        <div className="text-sm font-semibold opacity-85">{t('mahjong:engine_loading')}</div>
      </div>
    );
  }

  const navItems: { id: ActiveRoute; label: string; icon: React.ReactNode }[] = [
    { id: 'play', label: t('common:nav_play'), icon: <Gamepad2 className="h-4 w-4" /> },
    { id: 'editor', label: t('common:nav_editor'), icon: <Edit3 className="h-4 w-4" /> },
    { id: 'analysis', label: t('common:nav_analysis'), icon: <BarChart3 className="h-4 w-4" /> },
    { id: 'simulation', label: t('common:nav_simulation'), icon: <Cpu className="h-4 w-4" /> },
    { id: 'settings', label: t('common:nav_settings'), icon: <Settings className="h-4 w-4" /> },
    { id: 'contact', label: t('common:nav_contact'), icon: <Info className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen pb-10">
      {/* Top Header Bar */}
      <header
        className={`sticky top-0 z-40 border-b backdrop-blur-md ${
          settings.theme === 'light'
            ? 'border-slate-300/90 bg-white/90 text-slate-900 shadow-xs'
            : 'border-white/10 bg-black/45'
        }`}
      >
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2">
          <a
            href={`${window.location.pathname}${window.location.search}`}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              const hadHash = Boolean(window.location.hash);
              if (hadHash) {
                window.history.replaceState(
                  null,
                  '',
                  `${window.location.pathname}${window.location.search}`,
                );
              }
              const hadExternalQuiz = Boolean(externalScenario?.quizMode);
              setExternalScenario(null);
              setReviewState(null);
              setRoute('play');
              if (hadHash || hadExternalQuiz || (!reviewState && route === 'play')) {
                setPlayResetNonce((n) => n + 1);
              }
            }}
            title="Return to Futari home (clears Quiz URL)"
            className="flex items-center gap-2.5 rounded-lg text-left transition hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-emerald-400/60"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500 font-black text-slate-950 shadow">
              二
            </div>
            <div>
              <h1 className="text-base font-black tracking-tight leading-none">
                {t('common:app_name')}
              </h1>
              <p className="text-[10px] opacity-65">{t('common:app_tagline')}</p>
            </div>
          </a>

          <nav className="flex flex-wrap items-center gap-1">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setReviewState(null);
                  setRoute(item.id);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  !reviewState && route === item.id
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : settings.theme === 'light'
                      ? 'text-slate-700 hover:bg-slate-200/80 hover:text-slate-950'
                      : 'hover:bg-white/10 opacity-85 hover:opacity-100'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}

            <button
              type="button"
              onClick={() => {
                const nextLang = settings.language === 'ja' ? 'en' : 'ja';
                void applyLanguageAndTerminology(nextLang, settings.terminology).then(() => {
                  updateSettings({ language: nextLang });
                });
              }}
              title={t('common:nav_lang_toggle_title')}
              aria-label={t('common:nav_lang_toggle_title')}
              className={`sm:ms-1 inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-semibold cursor-pointer ${
                settings.theme === 'light'
                  ? 'border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200'
                  : 'border-white/15 bg-white/10 hover:bg-white/20'
              }`}
            >
              <Globe
                className={`h-3.5 w-3.5 ${
                  settings.theme === 'light' ? 'text-sky-600' : 'text-sky-300'
                }`}
              />
              <span
                className={
                  settings.language !== 'ja'
                    ? settings.theme === 'light'
                      ? 'font-extrabold text-emerald-700'
                      : 'font-extrabold text-emerald-300'
                    : 'opacity-65'
                }
              >
                EN
              </span>
              <span className="opacity-40">/</span>
              <span
                className={
                  settings.language === 'ja'
                    ? settings.theme === 'light'
                      ? 'font-extrabold text-emerald-700'
                      : 'font-extrabold text-emerald-300'
                    : 'opacity-65'
                }
              >
                日本語
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowFeedback(true)}
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold cursor-pointer ${
                settings.theme === 'light'
                  ? 'border border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200'
                  : 'bg-white/10 hover:bg-white/20'
              }`}
            >
              <MessageSquarePlus
                className={`h-3.5 w-3.5 ${
                  settings.theme === 'light' ? 'text-emerald-700' : 'text-emerald-300'
                }`}
              />
              <span>{t('common:nav_feedback')}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowShortcuts(true)}
              title={`${t('common:shortcuts_title')} (?)`}
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold cursor-pointer ${
                settings.theme === 'light'
                  ? 'border border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200'
                  : 'bg-white/10 hover:bg-white/20'
              }`}
            >
              <Keyboard className="h-3.5 w-3.5" />
              <span>?</span>
            </button>
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-[1440px] px-2 pt-3 sm:px-4 sm:pt-4">
        <div className={!reviewState && route === 'play' ? '' : 'hidden'}>
          <PlayView
            isActive={
              !reviewState &&
              route === 'play' &&
              !changelogModal &&
              !showFeedback &&
              !showAdminInbox &&
              !showShortcuts
            }
            resetNonce={playResetNonce}
            settings={settings}
            onUpdateSettings={updateSettings}
            externalScenario={externalScenario}
            onNotify={notify}
            lastSavedRecord={lastSavedRecord}
            onHandSaved={(saved) => {
              setLastSavedRecord(saved);
              setStatsRefreshToken((n) => n + 1);
            }}
            onReviewRecord={(record) => setReviewState({ record, returnTo: 'play' })}
            onLiveStateChange={setLivePlayScenario}
          />
        </div>
        {/* Mount HandEditorView fresh on visit so it snapshots the live Play state and discards uncommitted edits on tab leave */}
        {!reviewState && route === 'editor' && (
          <HandEditorView
            isActive
            initialScenario={livePlayScenario}
            settings={settings}
            onNotify={notify}
            onLoadScenario={(scenario, quizMode) => loadExternalScenario(scenario, quizMode)}
          />
        )}

        {reviewState ? (
          <HandReviewView
            key={`${reviewState.record.id ?? 'new'}-${reviewState.record.timestamp_ms}`}
            record={reviewState.record}
            settings={settings}
            onUpdateSettings={updateSettings}
            onBack={() => {
              const target = reviewState.returnTo;
              setReviewState(null);
              setRoute(target);
            }}
            onPlayFromTurn={(scenario) => loadExternalScenario(scenario, false)}
            onRecordUpdated={(updated) => {
              setReviewState((cur) => (cur ? { ...cur, record: updated } : null));
              setLastSavedRecord((cur) => (cur && cur.id === updated.id ? updated : cur));
              setStatsRefreshToken((n) => n + 1);
            }}
            onNotify={notify}
          />
        ) : (
          <>
            {route === 'analysis' && (
              <DetailedAnalysisView
                settings={settings}
                initialSource={analysisSource}
                refreshToken={statsRefreshToken}
                onNotify={notify}
                onReviewRecord={(record) => setReviewState({ record, returnTo: 'analysis' })}
                onReplayHand={(scenario) => loadExternalScenario(scenario, false)}
                onHistoryCleared={() => {
                  setLastSavedRecord(null);
                  setStatsRefreshToken((n) => n + 1);
                }}
              />
            )}
            {route === 'simulation' && (
              <SimulationView
                settings={settings}
                onNotify={notify}
                onBenchmarkSaved={() => setStatsRefreshToken((n) => n + 1)}
              />
            )}
            {route === 'settings' && (
              <SettingsView
                settings={settings}
                onUpdateSettings={updateSettings}
                onNotify={notify}
                onOpenAdminInbox={() => setShowAdminInbox(true)}
                onOpenChangelog={() =>
                  setChangelogModal({ mode: 'all', releases: CHANGELOG_RELEASES })
                }
              />
            )}
            {route === 'contact' && (
              <ContactView
                onOpenFeedback={() => setShowFeedback(true)}
                onOpenChangelog={() =>
                  setChangelogModal({ mode: 'all', releases: CHANGELOG_RELEASES })
                }
              />
            )}
          </>
        )}
      </main>

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 end-5 z-50 rounded-xl border border-emerald-400/40 bg-slate-950/95 px-4 py-2.5 text-xs font-semibold text-emerald-200 shadow-2xl">
          {toast}
        </div>
      )}

      {/* Feedback / Bug Report Modal */}
      <FeedbackModal
        open={showFeedback}
        onClose={() => setShowFeedback(false)}
        route={reviewState ? 'review' : route}
        settings={settings}
        onNotify={notify}
      />

      {/* Owner Admin Feedback Inbox Modal */}
      <AdminFeedbackModal open={showAdminInbox} onClose={() => setShowAdminInbox(false)} />

      {/* Changelog / What's New Modal */}
      <ChangelogModal
        open={changelogModal !== null}
        mode={changelogModal?.mode ?? 'all'}
        theme={settings.theme}
        previousVersion={changelogModal?.previousVersion}
        releases={changelogModal?.releases ?? CHANGELOG_RELEASES}
        showChangelogOnUpdate={settings.showChangelogOnUpdate}
        onToggleShowOnUpdate={(next) => updateSettings({ showChangelogOnUpdate: next })}
        onClose={({ dontShowAgain }) => {
          const wasUpdate = changelogModal?.mode === 'update';
          setChangelogModal(null);
          if (wasUpdate) {
            updateSettings({
              lastSeenVersion: APP_VERSION,
              ...(dontShowAgain ? { showChangelogOnUpdate: false } : {}),
            });
          } else if (settings.lastSeenVersion !== APP_VERSION) {
            updateSettings({ lastSeenVersion: APP_VERSION });
          }
        }}
      />

      {/* Keyboard Shortcuts Modal (?) */}
      {showShortcuts && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
          onClick={() => setShowShortcuts(false)}
        >
          <div
            className="futari-panel w-full max-w-md p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-base font-bold">{t('common:shortcuts_title')}</h3>
              <button
                type="button"
                onClick={() => setShowShortcuts(false)}
                className="futari-btn-secondary px-2.5 py-1 text-xs"
              >
                {t('common:btn_close')}
              </button>
            </div>
            <div className="space-y-2 text-xs">
              {[
                ['← / →', t('common:shortcut_arrows')],
                ['↓ / Enter / 1–9,0,-,=', t('common:shortcut_discard')],
                ['↑ then tile / Right-click / Hold', t('common:shortcut_riichi')],
                ['K', t('common:shortcut_kita')],
                ['N', t('common:shortcut_ankan')],
                ['Space', t('common:shortcut_tsumogiri')],
                ['Z', t('common:shortcut_honor')],
                ['F2 / Middle-click', t('common:shortcut_next')],
                ['Ctrl+Z / Ctrl+Shift+Z', t('common:shortcut_undo')],
                ['F5 / Ctrl / Shift / Ctrl+Shift+F5', t('common:shortcut_modes')],
                ['F10 / Ctrl+F10', t('common:shortcut_analysis')],
                ['A', t('common:shortcut_assist')],
                ['H', t('common:shortcut_ev_panel')],
                ['?', t('common:shortcut_help')],
              ].map(([key, desc]) => (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 border-b border-white/5 pb-1.5"
                >
                  <kbd className="rounded bg-white/10 px-2 py-0.5 font-mono text-[11px]">{key}</kbd>
                  <span className="opacity-85 text-right">{desc}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
