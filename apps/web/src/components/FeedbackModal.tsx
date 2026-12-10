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

  const [category, setCategory] = useState<'bug' | 'feature' | 'ev_scoring' | 'translation' | 'other'>('bug');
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

  const diagnosticContext = {
    route,
    preset: settings.rules.preset,
    mode: settings.rules.mode,
    language: settings.language,
    terminology: settings.terminology,
    theme: settings.theme,
    viewport: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown',
    appVersion: APP_VERSION,
  };

  const addFiles = useCallback((fileList: FileList | File[]) => {
    setError(null);
    const incoming = Array.from(fileList);
    setShots((prev) => {
      const next = [...prev];
      for (const file of incoming) {
        if (next.length >= MAX_FILES) {
          setError(`Maximum ${MAX_FILES} screenshots allowed.`);
          break;
        }
        if (!ALLOWED_TYPES.has(file.type)) {
          setError('Only PNG, JPEG, and WebP screenshots are supported.');
          continue;
        }
        if (file.size > MAX_FILE_BYTES) {
          setError(`"${file.name}" exceeds the 5 MB limit.`);
          continue;
        }
        next.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
          file,
          previewUrl: URL.createObjectURL(file),
        });
      }
      return next;
    });
  }, []);

  const removeShot = (id: string) => {
    setShots((prev) => {
      const target = prev.find((s) => s.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((s) => s.id !== id);
    });
  };

  // Support Ctrl+V pasting screenshots directly into the modal!
  useEffect(() => {
    if (!open) return;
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
  }, [addFiles, open]);

  // Cleanup preview object URLs cleanly on unmount via ref (no stale closure)
  useEffect(() => {
    return () => {
      for (const s of shotsRef.current) URL.revokeObjectURL(s.previewUrl);
    };
  }, []);

  const resetForm = () => {
    for (const s of shots) URL.revokeObjectURL(s.previewUrl);
    setShots([]);
    setTitle('');
    setDescription('');
    setContact('');
    setWebsite('');
    setError(null);
    setSubmittedId(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (title.trim().length < 3) {
      setError('Please enter a short summary (at least 3 characters).');
      return;
    }
    if (description.trim().length < 5) {
      setError('Please enter a description (at least 5 characters).');
      return;
    }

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
      });

      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg =
          typeof payload?.error === 'string'
            ? payload.error
            : `Submission failed (HTTP ${res.status}).`;
        setError(msg);
        return;
      }

      setSubmittedId(typeof payload?.id === 'string' ? payload.id : 'saved');
      onNotify('Thank you! Your feedback has been submitted.');
    } catch {
      setError(
        'Could not reach the feedback server (/api/feedback). In local Vite dev mode, start the Futari server to enable submissions.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="futari-panel max-h-[92vh] w-full max-w-xl overflow-y-auto p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus className="h-5 w-5 text-emerald-400" />
            <h2 className="text-base font-bold">Send Feedback / Report a Bug</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:btn_close')}
            className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {submittedId ? (
          <div className="space-y-4 py-6 text-center">
            <CheckCircle2 className="mx-auto h-12 w-12 text-emerald-400" />
            <div>
              <h3 className="text-base font-bold text-emerald-200">Feedback Received!</h3>
              <p className="mt-1 text-xs opacity-75">
                Reference ID: <span className="font-mono font-semibold">{submittedId}</span>
              </p>
            </div>
            <div className="flex justify-center gap-2">
              <button
                type="button"
                onClick={resetForm}
                className="futari-btn-secondary px-4 py-1.5 text-xs"
              >
                Submit Another
              </button>
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  onClose();
                }}
                className="futari-btn-primary px-4 py-1.5 text-xs"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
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
                <span className="mb-1 block font-semibold opacity-80">Category</span>
                <select
                  value={category}
                  onChange={(e) =>
                    setCategory(
                      e.target.value as 'bug' | 'feature' | 'ev_scoring' | 'translation' | 'other',
                    )
                  }
                  className="futari-select w-full"
                >
                  <option value="bug">Bug Report</option>
                  <option value="ev_scoring">EV / Scoring Question</option>
                  <option value="feature">Feature Request</option>
                  <option value="translation">Translation / Localization</option>
                  <option value="other">General Feedback</option>
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block font-semibold opacity-80">
                  Contact (optional)
                </span>
                <input
                  type="text"
                  maxLength={120}
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  placeholder="Discord handle, GitHub, or email"
                  className="futari-input w-full"
                />
              </label>
            </div>

            <label className="block">
              <span className="mb-1 block font-semibold opacity-80">Summary *</span>
              <input
                type="text"
                required
                minLength={3}
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Brief summary of the bug or suggestion"
                className="futari-input w-full"
              />
            </label>

            <label className="block">
              <span className="mb-1 block font-semibold opacity-80">Details *</span>
              <textarea
                required
                minLength={5}
                maxLength={4000}
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What happened, what did you expect, and any steps or hand MPSZ to reproduce?"
                className="futari-input w-full resize-y"
              />
            </label>

            {/* Screenshot Dropzone + Paste Support */}
            <div>
              <span className="mb-1 block font-semibold opacity-80">
                Screenshots (optional — up to 3 PNG/JPEG/WebP, max 5 MB each; supports Ctrl+V paste)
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
                  dragOver ? 'border-emerald-400 bg-emerald-500/15' : 'border-white/15 bg-black/20'
                }`}
              >
                <ImagePlus className="mb-1 h-5 w-5 opacity-70" />
                <span className="opacity-80">
                  Drag &amp; drop, paste with <kbd className="rounded bg-white/10 px-1">Ctrl+V</kbd>, or{' '}
                  <label className="cursor-pointer font-bold text-emerald-300 underline">
                    browse files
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
                      className="relative overflow-hidden rounded-lg border border-white/15 bg-black/40"
                    >
                      <img
                        src={s.previewUrl}
                        alt={s.file.name}
                        className="h-24 w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => removeShot(s.id)}
                        aria-label="Remove screenshot"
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
            <div className="rounded-lg border border-white/10 bg-white/5 p-2.5">
              <label className="flex cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={includeContext}
                  onChange={(e) => setIncludeContext(e.target.checked)}
                  className="rounded accent-emerald-500"
                />
                <span>Attach non-personal diagnostic context (mode, preset, screen size, language)</span>
              </label>
              {includeContext && (
                <div className="mt-1.5 break-all font-mono text-[10px] opacity-65">
                  {JSON.stringify(diagnosticContext)}
                </div>
              )}
            </div>

            {error && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-rose-200">
                {error}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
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
                {submitting ? 'Submitting...' : 'Submit Feedback'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
