const THEME_STORAGE_KEY = 'agy_webui_theme';
const LIGHT_THEME_COLOR = '#ffffff';
const DARK_THEME_COLOR = '#0f172a';

export function readStoredDarkTheme(): boolean {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) !== 'light';
  } catch {
    return true;
  }
}

function replaceMetaTag(name: string, content: string): void {
  const existing = document.head.querySelectorAll(`meta[name="${name}"]`);
  for (const el of existing) {
    el.remove();
  }
  const meta = document.createElement('meta');
  meta.name = name;
  meta.content = content;
  document.head.appendChild(meta);
}

/**
 * Synchronizes `html.dark`, `<meta name="theme-color">`, `<meta name="color-scheme">`,
 * and iOS status bar style so HTTPS mobile browsers & PWAs match light/dark mode immediately.
 */
export function applyDocumentTheme(dark: boolean, persist = false): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('dark', dark);
  replaceMetaTag('theme-color', dark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
  replaceMetaTag('color-scheme', dark ? 'dark' : 'light');
  replaceMetaTag('apple-mobile-web-app-status-bar-style', dark ? 'black-translucent' : 'default');

  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, dark ? 'dark' : 'light');
    } catch {
      // ignore storage failures in private mode
    }
  }
}
