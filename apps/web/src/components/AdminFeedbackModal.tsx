/**
 * Owner-only Admin Feedback Inbox modal (`/api/admin/feedback`).
 *
 * Security & XSS invariants:
 * - `FUTARI_ADMIN_TOKEN` is stored strictly in React state (never `localStorage`/`sessionStorage`)
 *   and wiped on lock, close, or unmount; an `AbortController` + `sessionGenRef` cancels any
 *   stale async fetches after lock/close.
 * - All user-submitted text fields render strictly as escaped React text nodes (no raw HTML).
 * - Quarantined screenshots verify response `Content-Type` against PNG/JPEG/WebP before creating
 *   `blob:` URLs and render exclusively inside `<img>` tags.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Lock, LogOut, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import type { ThemeId } from '../engine/types';

interface AdminFeedbackReport {
  id: string;
  createdAt: string;
  status: 'open' | 'reviewed' | 'resolved';
  category: string;
  title: string;
  description: string;
  contact?: string;
  context?: Record<string, string> | null;
  screenshots: { filename: string; mime: string; size: number }[];
}

interface AdminFeedbackModalProps {
  open: boolean;
  theme?: ThemeId;
  onClose: () => void;
}

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const AdminFeedbackModal: React.FC<AdminFeedbackModalProps> = ({
  open,
  theme = 'dark',
  onClose,
}) => {
  const { t } = useTranslation(['common']);
  const isLight = theme === 'light';
  // Keep admin token strictly in React memory; wipe immediately on close/lock
  const [token, setToken] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [reports, setReports] = useState<AdminFeedbackReport[]>([]);
  const [diskBytes, setDiskBytes] = useState(0);
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shotUrls, setShotUrls] = useState<Record<string, string>>({});
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const shotUrlsRef = useRef<Record<string, string>>({});
  const inFlightShotsRef = useRef<Set<string>>(new Set());
  const sessionGenRef = useRef<number>(0);
  const listGenRef = useRef<number>(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);

  const revokeAllUrls = useCallback(() => {
    for (const url of Object.values(shotUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    shotUrlsRef.current = {};
    inFlightShotsRef.current.clear();
    setShotUrls({});
    setLightboxUrl(null);
  }, []);

  const lockAndClear = useCallback(() => {
    sessionGenRef.current += 1;
    listGenRef.current += 1;
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = null;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    revokeAllUrls();
    setToken('');
    setAuthenticated(false);
    setLoading(false);
    setReports([]);
    setDiskBytes(0);
    setError(null);
  }, [revokeAllUrls]);

  // Wipe token, sensitive reports, and blob URLs whenever modal closes or unmounts
  useEffect(() => {
    if (!open) {
      lockAndClear();
    }
  }, [open, lockAndClear]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (lightboxUrl) {
          setLightboxUrl(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxUrl, onClose, open]);

  useEffect(() => {
    return () => {
      sessionGenRef.current += 1;
      listGenRef.current += 1;
      fetchAbortRef.current?.abort();
      actionAbortRef.current?.abort();
      for (const url of Object.values(shotUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
      shotUrlsRef.current = {};
    };
  }, []);

  const fetchReports = async (activeToken = token, filter = statusFilter) => {
    const trimmedToken = activeToken.trim();
    const reqGen = sessionGenRef.current;
    listGenRef.current += 1;
    fetchAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    actionAbortRef.current = new AbortController();

    setLoading(true);
    setError(null);
    revokeAllUrls();
    try {
      const qs = filter ? `?status=${encodeURIComponent(filter)}` : '';
      const res = await fetch(`/api/admin/feedback${qs}`, {
        headers: { Authorization: `Bearer ${trimmedToken}` },
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (sessionGenRef.current !== reqGen) return;
      if (!res.ok) {
        setError(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`);
        if (res.status === 401 || res.status === 429 || res.status === 503) {
          setAuthenticated(false);
          setReports([]);
        }
        return;
      }
      setAuthenticated(true);
      setReports(Array.isArray(data.reports) ? data.reports : []);
      setDiskBytes(typeof data.diskBytes === 'number' ? data.diskBytes : 0);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' || sessionGenRef.current !== reqGen) {
        return;
      }
      setError('Could not connect to /api/admin/feedback.');
    } finally {
      if (sessionGenRef.current === reqGen && fetchAbortRef.current === controller) {
        setLoading(false);
      }
    }
  };

  const loadScreenshot = async (reportId: string, filename: string) => {
    const key = `${reportId}/${filename}`;
    if (shotUrlsRef.current[key] || inFlightShotsRef.current.has(key)) return;
    const reqSession = sessionGenRef.current;
    const reqList = listGenRef.current;
    const signal = actionAbortRef.current?.signal;
    inFlightShotsRef.current.add(key);
    try {
      const res = await fetch(
        `/api/admin/feedback/${encodeURIComponent(reportId)}/screenshot/${encodeURIComponent(filename)}`,
        { headers: { Authorization: `Bearer ${token.trim()}` }, signal },
      );
      if (sessionGenRef.current !== reqSession || listGenRef.current !== reqList) return;
      if (!res.ok) {
        if (res.status === 401) lockAndClear();
        else setError(`Failed to load screenshot (HTTP ${res.status}).`);
        return;
      }
      // Strictly validate MIME before building object URL (prevents SVG/HTML blob execution)
      const rawCt = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_IMAGE_MIMES.has(rawCt)) {
        setError(`Blocked unexpected screenshot MIME type: ${rawCt || 'unknown'}`);
        return;
      }
      const bytes = await res.arrayBuffer();
      if (sessionGenRef.current !== reqSession || listGenRef.current !== reqList) return;
      const safeBlob = new Blob([bytes], { type: rawCt });
      const url = URL.createObjectURL(safeBlob);
      const prevUrl = shotUrlsRef.current[key];
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
      }
      shotUrlsRef.current = { ...shotUrlsRef.current, [key]: url };
      setShotUrls({ ...shotUrlsRef.current });
    } catch (err) {
      if (
        (err as { name?: string })?.name !== 'AbortError' &&
        sessionGenRef.current === reqSession &&
        listGenRef.current === reqList
      ) {
        setError('Failed to load screenshot.');
      }
    } finally {
      if (sessionGenRef.current === reqSession && listGenRef.current === reqList) {
        inFlightShotsRef.current.delete(key);
      }
    }
  };

  const handleStatusChange = async (id: string, status: 'open' | 'reviewed' | 'resolved') => {
    const reqSession = sessionGenRef.current;
    const signal = actionAbortRef.current?.signal;
    setError(null);
    try {
      const res = await fetch(`/api/admin/feedback/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
        signal,
      });
      if (sessionGenRef.current !== reqSession) return;
      if (res.status === 401) {
        lockAndClear();
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (sessionGenRef.current !== reqSession) return;
        setError(
          typeof data?.error === 'string'
            ? data.error
            : `Failed to update status (HTTP ${res.status}).`,
        );
        return;
      }
      setReports((prev) => prev.map((r) => (r.id === id ? { ...r, status } : r)));
    } catch (err) {
      if (
        (err as { name?: string })?.name !== 'AbortError' &&
        sessionGenRef.current === reqSession
      ) {
        setError('Failed to update report status.');
      }
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Permanently delete this feedback report and its screenshots?')) return;
    const reqSession = sessionGenRef.current;
    const signal = actionAbortRef.current?.signal;
    setError(null);
    try {
      const targetReport = reports.find((r) => r.id === id);
      const res = await fetch(`/api/admin/feedback/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token.trim()}` },
        signal,
      });
      if (sessionGenRef.current !== reqSession) return;
      if (res.status === 401) {
        lockAndClear();
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (sessionGenRef.current !== reqSession) return;
        setError(
          typeof data?.error === 'string'
            ? data.error
            : `Failed to delete report (HTTP ${res.status}).`,
        );
        return;
      }
      const prefix = `${id}/`;
      const nextMap = { ...shotUrlsRef.current };
      for (const [k, u] of Object.entries(nextMap)) {
        if (k.startsWith(prefix)) {
          URL.revokeObjectURL(u);
          delete nextMap[k];
        }
      }
      shotUrlsRef.current = nextMap;
      setShotUrls(nextMap);
      setReports((prev) => prev.filter((r) => r.id !== id));
      if (targetReport) {
        const freedShots = targetReport.screenshots.reduce((acc, s) => acc + (s.size || 0), 0);
        setDiskBytes((prev) => Math.max(0, prev - freedShots));
      }
    } catch (err) {
      if (
        (err as { name?: string })?.name !== 'AbortError' &&
        sessionGenRef.current === reqSession
      ) {
        setError('Failed to delete report.');
      }
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('common:admin_inbox_title')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="futari-panel max-h-[90vh] w-full max-w-4xl overflow-y-auto p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck
              className={`h-5 w-5 ${isLight ? 'text-emerald-700' : 'text-emerald-400'}`}
            />
            <h2 className="text-base font-bold">{t('common:admin_inbox_title')}</h2>
          </div>
          <div className="flex items-center gap-2">
            {authenticated && (
              <button
                type="button"
                onClick={lockAndClear}
                className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
              >
                <LogOut className="h-3.5 w-3.5" />
                {t('common:admin_lock_inbox')}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common:btn_close')}
              className="rounded-lg bg-[var(--input-bg)] p-1.5 hover:opacity-80"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {!authenticated ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void fetchReports();
            }}
            className="mx-auto max-w-md space-y-3 py-6 text-xs"
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Lock className={`h-4 w-4 ${isLight ? 'text-amber-700' : 'text-amber-300'}`} />
              <span>{t('common:admin_enter_token')}</span>
            </div>
            <p className="opacity-70">{t('common:admin_token_note')}</p>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={t('common:admin_token_placeholder')}
              className="futari-input w-full font-mono"
            />
            {error && <div className={isLight ? 'text-rose-700' : 'text-rose-300'}>{error}</div>}
            <button
              type="submit"
              disabled={loading || token.trim().length < 16}
              className="futari-btn-primary w-full py-2 text-xs disabled:opacity-40"
            >
              {loading ? t('common:admin_unlocking') : t('common:admin_unlock_btn')}
            </button>
          </form>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    void fetchReports(token, e.target.value);
                  }}
                  className="futari-select text-xs"
                >
                  <option value="">{t('common:admin_status_all')}</option>
                  <option value="open">{t('common:admin_status_open')}</option>
                  <option value="reviewed">{t('common:admin_status_reviewed')}</option>
                  <option value="resolved">{t('common:admin_status_resolved')}</option>
                </select>
                <span className="opacity-70 tabular-nums">
                  {t('common:admin_storage_summary', {
                    count: reports.length,
                    mb: (diskBytes / (1024 * 1024)).toFixed(2),
                  })}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void fetchReports()}
                className="futari-btn-secondary inline-flex items-center gap-1 px-3 py-1 text-xs"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t('common:admin_refresh')}
              </button>
            </div>

            {error && (
              <div
                className={`rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 ${
                  isLight ? 'text-rose-800' : 'text-rose-200'
                }`}
              >
                {error}
              </div>
            )}

            {reports.length === 0 ? (
              <p className="py-8 text-center opacity-65">{t('common:admin_empty')}</p>
            ) : (
              <div className="space-y-3">
                {reports.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--input-bg)] p-3.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-2 py-0.5 text-[10px] font-bold uppercase ${
                              isLight
                                ? 'bg-emerald-100 text-emerald-900'
                                : 'bg-emerald-500/20 text-emerald-200'
                            }`}
                          >
                            {r.category}
                          </span>
                          <span className="font-bold text-sm">{r.title}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] opacity-60">
                          {new Date(r.createdAt).toLocaleString()} · ID: {r.id}
                          {r.contact ? ` · ${t('common:admin_contact_label')}: ${r.contact}` : ''}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <select
                          value={r.status}
                          onChange={(e) =>
                            void handleStatusChange(
                              r.id,
                              e.target.value as 'open' | 'reviewed' | 'resolved',
                            )
                          }
                          className="futari-select py-1 text-[11px]"
                        >
                          <option value="open">{t('common:admin_status_open')}</option>
                          <option value="reviewed">{t('common:admin_status_reviewed')}</option>
                          <option value="resolved">{t('common:admin_status_resolved')}</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleDelete(r.id)}
                          aria-label={t('common:admin_delete_aria')}
                          className={`rounded-lg bg-rose-500/20 p-1.5 hover:bg-rose-600 hover:text-white ${
                            isLight ? 'text-rose-700' : 'text-rose-300'
                          }`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <p className="whitespace-pre-wrap rounded-lg bg-[var(--input-bg)] p-2.5 text-xs leading-relaxed">
                      {r.description}
                    </p>

                    {r.context && (
                      <div className="break-all font-mono text-[10px] opacity-65">
                        {t('common:admin_context_label')}: {JSON.stringify(r.context)}
                      </div>
                    )}

                    {r.screenshots.length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {r.screenshots.map((s) => {
                          const key = `${r.id}/${s.filename}`;
                          const url = shotUrls[key];
                          return url ? (
                            <button
                              key={s.filename}
                              type="button"
                              onClick={() => setLightboxUrl(url)}
                              className="block overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-black/40 p-0 hover:ring-2 hover:ring-emerald-400"
                            >
                              <img
                                src={url}
                                alt={s.filename}
                                className="h-28 w-auto object-contain"
                              />
                            </button>
                          ) : (
                            <button
                              key={s.filename}
                              type="button"
                              onClick={() => void loadScreenshot(r.id, s.filename)}
                              className="futari-btn-secondary px-2.5 py-1.5 text-[11px]"
                            >
                              {t('common:admin_load_screenshot', {
                                kb: Math.round(s.size / 1024),
                              })}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Safe In-Modal Screenshot Lightbox (never navigates to a top-level blob: document) */}
      {lightboxUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('common:admin_lightbox_alt')}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-6"
          onClick={() => setLightboxUrl(null)}
        >
          <img
            src={lightboxUrl}
            alt={t('common:admin_lightbox_alt')}
            className="max-h-[88vh] max-w-[92vw] rounded-lg border border-white/20 object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
};
