import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';

// Recover automatically once if Vite ever fails to preload a stale hashed chunk after a rebuild
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (evt) => {
    try {
      const key = 'agy_webui_preload_reloaded';
      const last = Number(sessionStorage.getItem(key) || '0');
      if (Date.now() - last > 10_000) {
        evt.preventDefault();
        sessionStorage.setItem(key, String(Date.now()));
        window.location.reload();
      }
    } catch {
      // sessionStorage unavailable (e.g. restricted private mode): do not loop; let ErrorBoundary show manual reload UI
    }
  });
}

// Keep root height synchronized with the actual visible viewport above mobile virtual keyboards
if (typeof window !== 'undefined' && window.visualViewport) {
  const vv = window.visualViewport;
  const syncAppHeight = () => {
    // Do not squash or jump viewport while the user is pinch-zooming code/diffs
    if (vv.scale > 1.01) return;
    document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
    if (vv.offsetTop > 0) {
      window.scrollTo(0, 0);
    }
  };
  syncAppHeight();
  vv.addEventListener('resize', syncAppHeight);
  vv.addEventListener('scroll', syncAppHeight);
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
