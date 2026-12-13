/**
 * User-facing feedback & bug-report modal (`POST /api/feedback`).
 *
 * Security invariants:
 * - Restricts local preview attachments strictly to PNG/JPEG/WebP rendered via `<img>`.
 * - Revokes all `blob:` preview URLs on remove, reset, close-after-submit, and unmount.
 * - Keeps user text strictly in React state (no raw HTML interpolation).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, ImagePlus, MessageSquarePlus, Send, Trash2, X } from 'lucide-react';
import type { AppSettings } from '../storage/db';
import { APP_VERSION } from '../data/changelog';

interface FeedbackModalProps {
  open: boolean;
  onClose: () => void;
  route: string;
  settings: AppSettings;
  onNotify: (msg: string) => void;
}

interface AttachedShot {
  id: string;
  file: File;
  previewUrl: string;
}

const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_FILES = 3;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export const FeedbackModal: React.FC<FeedbackModalProps> = ({
  open,
  onClose,
  route,
  settings,
  onNotify,
}) => {
  const { t } = useTranslation(['common']);

  const [category, setCategory] = useState<
    'bug' | 'feature' | 'ev_scoring' | 'translation' | 'other'
  >('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  const [website, setWebsite] = useState(''); // Honeypot
  const [includeContext, setIncludeContext] = useState(true);
  const [shots, setShots] = useState<AttachedShot[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const shotsRef = useRef<AttachedShot[]>([]);
  shotsRef.current = shots;
  const submitAbortRef = useRef<AbortController | null>(null);
  const openRef = useRef<boolean>(open);
  openRef.current = open;

  const diagnosticContext = {
    route,
    preset: settings.rules.preset,
    mode: settings.rules.mode,
    language: settings.language,
    terminology: settings.terminology,
    theme: settings.theme,
    viewport:
      typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown',
    appVersion: APP_VERSION,
  };

  const addFiles = useCallback(
    (fileList: FileList | File[]) => {
      const incoming = Array.from(fileList);
      const next = [...shotsRef.current];
      let validationError: string | null = null;

      for (const file of incoming) {
        if (next.length >= MAX_FILES) {
          validationError = t('common:feedback_err_max_files', { max: MAX_FILES });
          break;
        }
        if (!ALLOWED_TYPES.has(file.type)) {
          validationError = t('common:feedback_err_image_type');
          continue;
        }
        if (file.size > MAX_FILE_BYTES) {
          validationError = t('common:feedback_err_file_size', { name: file.name });
          continue;
        }
        next.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
          file,
          previewUrl: URL.createObjectURL(file),
        });
      }

      setError(validationError);
      if (next.length !== shotsRef.current.length) {
        shotsRef.current = next;
        setShots(next);
      }
    },
    [t],
  );

  const removeShot = (id: string) => {
    const target = shotsRef.current.find((s) => s.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    const next = shotsRef.current.filter((s) => s.id !== id);
    shotsRef.current = next;
    setShots(next);
  };

  // Support Ctrl+V pasting screenshots while editing (inactive when submitting or on success view)
  useEffect(() => {
    if (!open || submittedId || submitting) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const pastedImages: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && ALLOWED_TYPES.has(item.type)) {
          const f = item.getAsFile();
          if (f) pastedImages.push(f);
        }
      }
      if (pastedImages.length > 0) {
        e.preventDefault();
        addFiles(pastedImages);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles, open, submittedId, submitting]);

  // Cleanup preview object URLs & any in-flight request cleanly on unmount
  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
      for (const s of shotsRef.current) URL.revokeObjectURL(s.previewUrl);
    };
  }, []);

  const resetForm = useCallback(() => {
    for (const s of shotsRef.current) URL.revokeObjectURL(s.previewUrl);
    shotsRef.current = [];
    setShots([]);
    setTitle('');
    setDescription('');
    setContact('');
    setWebsite('');
    setError(null);
    setSubmittedId(null);
  }, []);

  const handleClose = useCallback(() => {
    if (submitting) {
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      setSubmitting(false);
    }
    if (submittedId) {
      resetForm();
    }
    onClose();
  }, [onClose, resetForm, submittedId, submitting]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose, open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (title.trim().length < 3) {
      setError(t('common:feedback_err_short_title'));
      return;
    }
    if (description.trim().length < 5) {
      setError(t('common:feedback_err_short_desc'));
      return;
    }

    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append('category', category);
      formData.append('title', title.trim());
      formData.append('description', description.trim());
      formData.append('contact', contact.trim());
      formData.append('website', website);
      if (includeContext) {
        formData.append('context', JSON.stringify(diagnosticContext));
      }
      for (const s of shots) {
        formData.append('screenshots', s.file, s.file.name || 'screenshot.png');
      }

      const res = await fetch('/api/feedback', {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      const payload = await res.json().catch(() => ({}));
      if (controller.signal.aborted || !openRef.current) return;
      if (!res.ok) {
        const baseMsg =
          typeof payload?.error === 'string'
            ? payload.error
            : t('common:feedback_err_http', { status: res.status });
        const details = Array.isArray(payload?.details)
          ? payload.details.filter((d: unknown): d is string => typeof d === 'string').join('; ')
          : '';
        setError(details ? `${baseMsg}: ${details}` : baseMsg);
        return;
      }

      setSubmittedId(typeof payload?.id === 'string' ? payload.id : 'saved');
      onNotify(t('common:feedback_toast_submitted'));
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' || !openRef.current) return;
      setError(t('common:feedback_err_network'));
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
        setSubmitting(false);
      }
    }
  };

  if (!open) return null;

  const isLight = settings.theme === 'light';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="feedback-modal-title"
        className="futari-panel max-h-[92vh] w-full max-w-xl overflow-y-auto p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus
              className={`h-5 w-5 ${isLight ? 'text-emerald-700' : 'text-emerald-400'}`}
            />
            <h2 id="feedback-modal-title" className="text-base font-bold">
              {t('common:feedback_title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('common:btn_close')}
            className="rounded-lg bg-[var(--input-bg)] p-1.5 hover:opacity-80"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {submittedId ? (
          <div className="space-y-4 py-6 text-center">
            <CheckCircle2
              className={`mx-auto h-12 w-12 ${isLight ? 'text-emerald-600' : 'text-emerald-400'}`}
            />
            <div>
              <h3
                className={`text-base font-bold ${isLight ? 'text-emerald-800' : 'text-emerald-200'}`}
              >
                {t('common:feedback_received')}
              </h3>
              <p className="mt-1 text-xs opacity-75">
                {t('common:feedback_ref_id')}:{' '}
                <span className="font-mono font-semibold">{submittedId}</span>
              </p>
            </div>
            <div className="flex justify-center gap-2">
              <button
                type="button"
                onClick={resetForm}
                className="futari-btn-secondary px-4 py-1.5 text-xs"
              >
                {t('common:feedback_submit_another')}
              </button>
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  onClose();
                }}
                className="futari-btn-primary px-4 py-1.5 text-xs"
              >
                {t('common:btn_done')}
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-3.5 text-xs">
            {/* Hidden honeypot */}
            <div className="hidden" aria-hidden="true">
              <label>
                Website
                <input
                  type="text"
                  tabIndex={-1}
                  autoComplete="off"
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block font-semibold opacity-80">
                  {t('common:feedback_category')}
                </span>
                <select
                  value={category}
                  onChange={(e) =>
                    setCategory(
                      e.target.value as 'bug' | 'feature' | 'ev_scoring' | 'translation' | 'other',
                    )
                  }
                  className="futari-select w-full"
                >
                  <option value="bug">{t('common:feedback_cat_bug')}</option>
                  <option value="ev_scoring">{t('common:feedback_cat_ev')}</option>
                  <option value="feature">{t('common:feedback_cat_feature')}</option>
                  <option value="translation">{t('common:feedback_cat_translation')}</option>
                  <option value="other">{t('common:feedback_cat_other')}</option>
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block font-semibold opacity-80">
                  {t('common:feedback_contact')}
                </span>
                <input
                  type="text"
                  maxLength={120}
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  placeholder={t('common:feedback_contact_placeholder')}
                  className="futari-input w-full"
                />
              </label>
            </div>

            <label className="block">
              <span className="mb-1 block font-semibold opacity-80">
                {t('common:feedback_summary')}
              </span>
              <input
                type="text"
                required
                minLength={3}
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('common:feedback_summary_placeholder')}
                className="futari-input w-full"
              />
            </label>

            <label className="block">
              <span className="mb-1 block font-semibold opacity-80">
                {t('common:feedback_details')}
              </span>
              <textarea
                required
                minLength={5}
                maxLength={4000}
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('common:feedback_details_placeholder')}
                className="futari-input w-full resize-y"
              />
            </label>

            {/* Screenshot Dropzone + Paste Support */}
            <div>
              <span className="mb-1 block font-semibold opacity-80">
                {t('common:feedback_screenshots')}
              </span>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files);
                }}
                className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-3.5 text-center transition ${
                  dragOver
                    ? 'border-emerald-400 bg-emerald-500/15'
                    : 'border-[var(--border-subtle)] bg-[var(--input-bg)]'
                }`}
              >
                <ImagePlus className="mb-1 h-5 w-5 opacity-70" />
                <span className="opacity-80">
                  {t('common:feedback_drop_hint')}{' '}
                  <label
                    className={`cursor-pointer font-bold underline ${
                      isLight ? 'text-emerald-700' : 'text-emerald-300'
                    }`}
                  >
                    {t('common:feedback_browse_files')}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) addFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </span>
              </div>

              {shots.length > 0 && (
                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  {shots.map((s) => (
                    <div
                      key={s.id}
                      className="relative overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--input-bg)]"
                    >
                      <img
                        src={s.previewUrl}
                        alt={s.file.name}
                        className="h-24 w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => removeShot(s.id)}
                        aria-label={t('common:feedback_remove_screenshot')}
                        className="absolute top-1 right-1 rounded bg-black/75 p-1 text-rose-300 hover:bg-rose-600 hover:text-white"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                      <div className="truncate px-1.5 py-0.5 text-[10px] opacity-75">
                        {Math.round(s.file.size / 1024)} KB
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Diagnostic Context Toggle */}
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--input-bg)] p-2.5">
              <label className="flex cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={includeContext}
                  onChange={(e) => setIncludeContext(e.target.checked)}
                  className="rounded accent-emerald-500"
                />
                <span>{t('common:feedback_attach_context')}</span>
              </label>
              {includeContext && (
                <div className="mt-1.5 break-all font-mono text-[10px] opacity-65">
                  {JSON.stringify(diagnosticContext)}
                </div>
              )}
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

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="futari-btn-secondary px-4 py-1.5 text-xs"
              >
                {t('common:btn_cancel')}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="futari-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {submitting ? t('common:feedback_submitting') : t('common:feedback_submit')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
