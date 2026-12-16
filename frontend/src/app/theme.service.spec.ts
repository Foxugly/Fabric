import { TestBed } from '@angular/core/testing';

import {
  LEGACY_THEME_STORAGE_KEY,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  ThemeService,
  applyTheme,
  readInitialTheme,
} from './theme.service';

describe('ThemeService', () => {
  let prefersLight = false;
  const originalMatchMedia = globalThis.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark-mode');
    prefersLight = false;
    globalThis.matchMedia = ((query: string) => ({
      matches: query.includes('light') && prefersLight,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof globalThis.matchMedia;
  });

  afterEach(() => {
    globalThis.matchMedia = originalMatchMedia;
    TestBed.resetTestingModule();
  });

  it('follows the OS setting when nothing is stored', () => {
    expect(readInitialTheme()).toBe('dark');
    prefersLight = true;
    expect(readInitialTheme()).toBe('light');
  });

  it('prefers the stored choice over the OS setting', () => {
    prefersLight = true;
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    expect(readInitialTheme()).toBe('dark');
  });

  it('ignores a corrupt stored value', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'purple');
    expect(readInitialTheme()).toBe('dark');
  });

  it('uses the fleet key and carries over the old Fabric choice once', () => {
    expect(THEME_STORAGE_KEY).toBe('theme');
    prefersLight = true;
    localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'dark');
    expect(readInitialTheme()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBeNull();
  });

  it('applies the theme on <html> before Angular boots', () => {
    prefersLight = true;
    applyTheme();
    expect(document.documentElement.classList.contains('dark-mode')).toBe(false);
  });

  it('colours the phone status bar like the top bar of the theme', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = THEME_COLORS.dark;
    document.head.appendChild(meta);
    try {
      // The fleet top bar is dark chrome (--chrome-bg) in both themes.
      applyTheme('light');
      expect(meta.content).toBe('#0f172a');
      applyTheme('dark');
      expect(meta.content).toBe('#0f172a');
    } finally {
      meta.remove();
    }
  });

  it('toggles, persists and applies the choice', () => {
    const service = TestBed.inject(ThemeService);
    expect(service.theme()).toBe('dark');
    expect(document.documentElement.classList.contains('dark-mode')).toBe(true);

    service.toggle();

    expect(service.theme()).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.classList.contains('dark-mode')).toBe(false);
  });
});
