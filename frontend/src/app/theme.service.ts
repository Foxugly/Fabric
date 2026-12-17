import { Injectable, signal } from '@angular/core';

export type Theme = 'dark' | 'light';

/** Fleet-wide key (STANDARD-frontend-layout.md §4). */
export const THEME_STORAGE_KEY = 'theme';
/** Fabric's key before it followed the fleet standard: read once, then dropped. */
export const LEGACY_THEME_STORAGE_KEY = 'fabric.theme';

/**
 * Light / dark display (fleet standard §4). The colours themselves are CSS
 * variables (src/styles/); this only toggles `.dark-mode` on `<html>`, the
 * selector Optimus UI is configured with in main.ts.
 *
 * An explicit choice is kept in localStorage (it survives a sign-out: it is a
 * display preference, not data). Without one, the OS setting
 * (`prefers-color-scheme`) decides, and is followed live.
 *
 * `apply()` runs in main.ts before Angular boots: the CSP forbids the inline
 * script that would set it even earlier from index.html.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(readInitialTheme());

  constructor() {
    this.apply();
    const query = systemQuery();
    query?.addEventListener?.('change', () => {
      if (readStoredTheme() === null) {
        this.theme.set(systemTheme());
        this.apply();
      }
    });
  }

  toggle(): void {
    this.set(this.theme() === 'dark' ? 'light' : 'dark');
  }

  set(theme: Theme): void {
    this.theme.set(theme);
    try {
      globalThis.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      /* private browsing: the choice lasts as long as the tab */
    }
    this.apply();
  }

  apply(): void {
    applyTheme(this.theme());
  }
}

/**
 * Phone status bar colour (installed app, `<meta name="theme-color">`): the top
 * bar's colour in each theme. The fleet top bar is dark chrome (`--chrome-bg`,
 * src/styles/_tokens.scss) in both themes, so both are the same; kept per theme
 * so a theme-dependent bar only has to change this table. index.html and the
 * web manifest start on the dark one.
 */
export const THEME_COLORS: Record<Theme, string> = { dark: '#0f172a', light: '#0f172a' };

/** Sets the theme on <html>. Exported for main.ts (before bootstrap). */
export function applyTheme(theme: Theme = readInitialTheme()): void {
  const doc = globalThis.document;
  const root = doc?.documentElement;
  if (root !== undefined) {
    root.classList.toggle('dark-mode', theme === 'dark');
  }
  doc?.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}

export function readInitialTheme(): Theme {
  return readStoredTheme() ?? systemTheme();
}

function readStoredTheme(): Theme | null {
  try {
    const storage = globalThis.localStorage;
    let stored = storage.getItem(THEME_STORAGE_KEY);
    const legacy = storage.getItem(LEGACY_THEME_STORAGE_KEY);
    if (legacy !== null) {
      storage.removeItem(LEGACY_THEME_STORAGE_KEY);
      if (stored === null && (legacy === 'dark' || legacy === 'light')) {
        storage.setItem(THEME_STORAGE_KEY, legacy);
        stored = legacy;
      }
    }
    return stored === 'dark' || stored === 'light' ? stored : null;
  } catch {
    return null;
  }
}

function systemQuery(): MediaQueryList | null {
  return typeof globalThis.matchMedia === 'function'
    ? globalThis.matchMedia('(prefers-color-scheme: light)')
    : null;
}

function systemTheme(): Theme {
  return systemQuery()?.matches ? 'light' : 'dark';
}
