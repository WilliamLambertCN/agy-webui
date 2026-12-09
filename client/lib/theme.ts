export type OkwThemeId = 'nocturne' | 'aurora' | 'twilight' | 'ember' | 'mineral' | 'original';

export interface OkwThemeOption {
  id: OkwThemeId;
  label: string;
  shortLabel: string;
  themeColor: string;
  swatchGradient: string;
}

export const OKW_THEMES: OkwThemeOption[] = [
  {
    id: 'original',
    label: '原始 · Original',
    shortLabel: '原始',
    themeColor: '#ffffff',
    swatchGradient: 'linear-gradient(135deg, #f4f4f4 0 48%, #171717 52% 100%)',
  },
  {
    id: 'aurora',
    label: '极光 · Aurora',
    shortLabel: '极光',
    themeColor: '#061826',
    swatchGradient: 'linear-gradient(135deg, #061725, #25c6d3 68%, #72dfbe)',
  },
  {
    id: 'twilight',
    label: '暮色 · Twilight',
    shortLabel: '暮色',
    themeColor: '#18182b',
    swatchGradient: 'linear-gradient(135deg, #17172b, #797ce4 60%, #d78db7)',
  },
  {
    id: 'ember',
    label: '余烬 · Ember',
    shortLabel: '余烬',
    themeColor: '#1b1120',
    swatchGradient: 'linear-gradient(135deg, #1b1121, #b45069 60%, #f48a6e)',
  },
  {
    id: 'mineral',
    label: '矿物青绿 · Mineral',
    shortLabel: '矿物青绿',
    themeColor: '#0a2322',
    swatchGradient: 'linear-gradient(135deg, #0a2524, #43a98d 60%, #b7e4cd)',
  },
  {
    id: 'nocturne',
    label: '夜幕 · Nocturne',
    shortLabel: '夜幕',
    themeColor: '#080c12',
    swatchGradient: 'linear-gradient(135deg, #080b10, #293a59 62%, #83b8e8)',
  },
];

const OKW_THEME_STORAGE_KEY = 'agy_webui.okw_theme';
const THEME_STORAGE_KEY = 'agy_webui_theme';
const LIGHT_THEME_COLOR = '#ffffff';
const DARK_THEME_COLOR = '#0f172a';
const VALID_THEMES = new Set<string>(OKW_THEMES.map((t) => t.id));

export function readStoredOkwTheme(): OkwThemeId {
  try {
    const raw = localStorage.getItem(OKW_THEME_STORAGE_KEY);
    if (raw && VALID_THEMES.has(raw)) {
      return raw as OkwThemeId;
    }
  } catch {
    // ignore
  }
  return 'nocturne';
}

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
 * Applies either an OKW atmospheric dark theme (`data-okw-theme="..."`) or the
 * original light/dark mode (`original`), synchronizing `html.dark` and meta tags.
 */
export function applyOkwTheme(themeId: OkwThemeId, originalDark = true, persist = false): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;

  if (themeId === 'original') {
    root.removeAttribute('data-okw-theme');
    root.classList.toggle('dark', originalDark);
    replaceMetaTag('theme-color', originalDark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
    replaceMetaTag('color-scheme', originalDark ? 'dark' : 'light');
    replaceMetaTag('apple-mobile-web-app-status-bar-style', originalDark ? 'black-translucent' : 'default');
  } else {
    const meta = OKW_THEMES.find((t) => t.id === themeId) ?? OKW_THEMES[OKW_THEMES.length - 1];
    root.setAttribute('data-okw-theme', themeId);
    root.classList.add('dark');
    replaceMetaTag('theme-color', meta.themeColor);
    replaceMetaTag('color-scheme', 'dark');
    replaceMetaTag('apple-mobile-web-app-status-bar-style', 'black-translucent');
  }

  if (persist) {
    try {
      localStorage.setItem(OKW_THEME_STORAGE_KEY, themeId);
      localStorage.setItem(THEME_STORAGE_KEY, originalDark ? 'dark' : 'light');
    } catch {
      // ignore storage failures in private mode
    }
  }
}

export function applyDocumentTheme(dark: boolean, persist = false): void {
  const currentTheme = readStoredOkwTheme();
  applyOkwTheme(currentTheme, dark, persist);
}
