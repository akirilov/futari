import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, LogOut, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';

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
  onClose: () => void;
}

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const AdminFeedbackModal: React.FC<AdminFeedbackModalProps> = ({ open, onClose }) => {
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
  const openRef = useRef<boolean>(open);
  openRef.current = open;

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
    revokeAllUrls();
    setToken('');
    setAuthenticated(false);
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
    return () => {
      for (const url of Object.values(shotUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
      shotUrlsRef.current = {};
    };
  }, []);

  const fetchReports = async (activeToken = token, filter = statusFilter) => {
    setLoading(true);
    setError(null);
    revokeAllUrls();
    try {
      const qs = filter ? `?status=${encodeURIComponent(filter)}` : '';
      const res = await fetch(`/api/admin/feedback${qs}`, {
        headers: { Authorization: `Bearer ${activeToken}` },
      });
      const data = await res.json().catch(() => ({}));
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
    } catch {
      setError('Could not connect to /api/admin/feedback.');
    } finally {
      setLoading(false);
    }
  };

  const loadScreenshot = async (reportId: string, filename: string) => {
    const key = `${reportId}/${filename}`;
    if (shotUrlsRef.current[key] || inFlightShotsRef.current.has(key)) return;
    inFlightShotsRef.current.add(key);
    try {
      const res = await fetch(
        `/api/admin/feedback/${encodeURIComponent(reportId)}/screenshot/${encodeURIComponent(filename)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) {
        if (res.status === 401) lockAndClear();
        return;
      }
      // Strictly validate MIME before building object URL (prevents SVG/HTML blob execution)
      const rawCt = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_IMAGE_MIMES.has(rawCt)) {
        setError(`Blocked unexpected screenshot MIME type: ${rawCt || 'unknown'}`);
        return;
      }
      const bytes = await res.arrayBuffer();
      if (!openRef.current) return;
      const safeBlob = new Blob([bytes], { type: rawCt });
      const url = URL.createObjectURL(safeBlob);
      const prevUrl = shotUrlsRef.current[key];
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
      }
      shotUrlsRef.current = { ...shotUrlsRef.current, [key]: url };
      setShotUrls({ ...shotUrlsRef.current });
    } catch {
      setError('Failed to load screenshot.');
    } finally {
      inFlightShotsRef.current.delete(key);
    }
  };

  const handleStatusChange = async (id: string, status: 'open' | 'reviewed' | 'resolved') => {
    try {
      const res = await fetch(`/api/admin/feedback/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
      });
      if (res.status === 401) {
        lockAndClear();
        return;
      }
      if (res.ok) {
        setReports((prev) => prev.map((r) => (r.id === id ? { ...r, status } : r)));
      }
    } catch {
      setError('Failed to update report status.');
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Permanently delete this feedback report and its screenshots?')) return;
    try {
      const res = await fetch(`/api/admin/feedback/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        lockAndClear();
        return;
      }
      if (res.ok) {
        // Revoke any loaded blob URLs belonging to the deleted report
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
      }
    } catch {
      setError('Failed to delete report.');
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="futari-panel max-h-[90vh] w-full max-w-4xl overflow-y-auto p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
            <h2 className="text-base font-bold">Feedback Inbox (Admin)</h2>
          </div>
          <div className="flex items-center gap-2">
            {authenticated && (
              <button
                type="button"
                onClick={lockAndClear}
                className="futari-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
              >
                <LogOut className="h-3.5 w-3.5" />
                Lock Inbox
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20"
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
              <Lock className="h-4 w-4 text-amber-300" />
              <span>Enter FUTARI_ADMIN_TOKEN</span>
            </div>
            <p className="opacity-70">
              Token is kept strictly in memory while this modal is open, sent only via Authorization
              header, and wiped automatically when you close or lock the inbox.
            </p>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Admin bearer token"
              className="futari-input w-full font-mono"
            />
            {error && <div className="text-rose-300">{error}</div>}
            <button
              type="submit"
              disabled={loading || token.length < 16}
              className="futari-btn-primary w-full py-2 text-xs disabled:opacity-40"
            >
              {loading ? 'Unlocking...' : 'Unlock Feedback Inbox'}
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
                  <option value="">All Statuses</option>
                  <option value="open">Open</option>
                  <option value="reviewed">Reviewed</option>
                  <option value="resolved">Resolved</option>
                </select>
                <span className="opacity-70 tabular-nums">
                  {reports.length} reports · {(diskBytes / (1024 * 1024)).toFixed(2)} MB stored
                </span>
              </div>
              <button
                type="button"
                onClick={() => void fetchReports()}
                className="futari-btn-secondary inline-flex items-center gap-1 px-3 py-1 text-xs"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </button>
            </div>

            {error && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-rose-200">
                {error}
              </div>
            )}

            {reports.length === 0 ? (
              <p className="py-8 text-center opacity-65">No feedback reports found.</p>
            ) : (
              <div className="space-y-3">
                {reports.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-xl border border-white/10 bg-white/5 p-3.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-200">
                            {r.category}
                          </span>
                          <span className="font-bold text-sm">{r.title}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] opacity-60">
                          {new Date(r.createdAt).toLocaleString()} · ID: {r.id}
                          {r.contact ? ` · Contact: ${r.contact}` : ''}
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
                          <option value="open">Open</option>
                          <option value="reviewed">Reviewed</option>
                          <option value="resolved">Resolved</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleDelete(r.id)}
                          aria-label="Delete report"
                          className="rounded-lg bg-rose-500/20 p-1.5 text-rose-300 hover:bg-rose-600 hover:text-white"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <p className="whitespace-pre-wrap rounded-lg bg-black/25 p-2.5 text-xs leading-relaxed">
                      {r.description}
                    </p>

                    {r.context && (
                      <div className="break-all font-mono text-[10px] opacity-65">
                        Context: {JSON.stringify(r.context)}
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
                              className="block overflow-hidden rounded-lg border border-white/15 bg-black/40 p-0 hover:ring-2 hover:ring-emerald-400"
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
                              Load Screenshot ({Math.round(s.size / 1024)} KB)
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
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-6"
          onClick={() => setLightboxUrl(null)}
        >
          <img
            src={lightboxUrl}
            alt="Full-size screenshot preview"
            className="max-h-[88vh] max-w-[92vw] rounded-lg border border-white/20 object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
};
