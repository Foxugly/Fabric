import { TestBed } from '@angular/core/testing';

import { THEME_COLORS, THEME_STORAGE_KEY, ThemeService, applyTheme, readInitialTheme } from './theme.service';

describe('ThemeService', () => {
  let prefersLight = false;
  const originalMatchMedia = globalThis.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset['theme'];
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

  it('applies the theme on <html> before Angular boots', () => {
    prefersLight = true;
    applyTheme();
    expect(document.documentElement.dataset['theme']).toBe('light');
  });

  it('colours the phone status bar like the top bar of the theme', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = THEME_COLORS.dark;
    document.head.appendChild(meta);
    try {
      applyTheme('light');
      expect(meta.content).toBe('#ffffff');
      applyTheme('dark');
      expect(meta.content).toBe('#0f1419');
    } finally {
      meta.remove();
    }
  });

  it('toggles, persists and applies the choice', () => {
    const service = TestBed.inject(ThemeService);
    expect(service.theme()).toBe('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');

    service.toggle();

    expect(service.theme()).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.dataset['theme']).toBe('light');
  });
});
