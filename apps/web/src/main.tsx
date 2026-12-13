/**
 * React 19 application entry point and top-level ErrorBoundary fallback.
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n/i18n';
import App from './App';
import './index.css';

// Acknowledge Service Worker upgrade probes so future deploys wait for user confirmation
// (via the in-app reload banner) instead of calling skipWaiting() while this tab is live.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    if (event.data && event.data.type === 'FUTARI_PROMPT_PROBE') {
      event.ports[0]?.postMessage({ type: 'FUTARI_PROMPT_ACK' });
    }
  });
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      const isLight =
        typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light';
      return (
        <div className="flex min-h-screen items-center justify-center p-6">
          <div className="futari-panel max-w-xl p-6">
            <h1 className={`text-lg font-bold ${isLight ? 'text-rose-700' : 'text-rose-400'}`}>
              {i18n.t('common:runtime_error_title', { defaultValue: 'Futari Runtime Error' })}
            </h1>
            <p className={`mt-2 font-mono text-xs ${isLight ? 'text-rose-800' : 'text-rose-200'}`}>
              {this.state.error.message}
            </p>
            {import.meta.env.DEV && this.state.error.stack && (
              <pre
                className={`mt-3 max-h-64 overflow-auto rounded p-3 text-[11px] ${
                  isLight ? 'bg-slate-900/10 text-slate-800' : 'bg-black/50 text-slate-300'
                }`}
              >
                {this.state.error.stack}
              </pre>
            )}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
