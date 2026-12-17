import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { THEME_COLORS } from './app/theme.service';

/**
 * Installable app (PWA): the web manifest, its icons and the <head> tags.
 * No service worker on purpose (docs/superpowers/specs/2026-12-16-pwa-design.md).
 */

const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf-8');

interface Icon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}
interface Manifest {
  name: string;
  short_name: string;
  lang: string;
  display: string;
  start_url: string;
  scope: string;
  background_color: string;
  theme_color: string;
  icons: Icon[];
}

const manifest = (): Manifest => JSON.parse(read('public/manifest.webmanifest')) as Manifest;

/** Width and height from a PNG's IHDR chunk (bytes 16-23). */
function pngSize(path: string): [number, number] {
  const b = readFileSync(join(ROOT, 'public', path));
  expect(b.subarray(1, 4).toString('ascii')).toBe('PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe('web manifest', () => {
  it('declares a standalone app named Fabric at the site root', () => {
    const m = manifest();
    expect(m.name).toBe('Fabric');
    expect(m.short_name).toBe('Fabric');
    expect(m.lang).toBe('fr');
    expect(m.display).toBe('standalone');
    expect(m.start_url).toBe('/');
    expect(m.scope).toBe('/');
    expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('lists icons that exist, with their real size, incl. 512 any and maskable', () => {
    const icons = manifest().icons;
    for (const icon of icons) {
      expect(existsSync(join(ROOT, 'public', icon.src)), icon.src).toBe(true);
      expect(icon.type).toBe('image/png');
      const [w, h] = pngSize(icon.src);
      expect(`${w}x${h}`, icon.src).toBe(icon.sizes);
      // Long-cached by nginx (immutable): a versioned name is the only way to change one.
      expect(icon.src, icon.src).toMatch(/-v\d+\.png$/);
    }
    expect(icons.some((i) => i.sizes === '192x192' && (i.purpose ?? 'any') === 'any')).toBe(true);
    expect(icons.some((i) => i.sizes === '512x512' && (i.purpose ?? 'any') === 'any')).toBe(true);
    expect(icons.some((i) => i.purpose === 'maskable')).toBe(true);
  });
});

describe('index.html head', () => {
  const html = (): string => read('src/index.html');

  it('links a tab icon that exists (no request to a missing /favicon.ico)', () => {
    const icon = /<link rel="icon" type="image\/png" href="([^"]+)">/.exec(html());
    expect(icon).not.toBeNull();
    expect(existsSync(join(ROOT, 'public', icon![1]))).toBe(true);
    expect(icon![1]).toMatch(/-v\d+\.png$/);
  });

  it('links the manifest and a 180 px apple-touch-icon that exists', () => {
    expect(html()).toContain('<link rel="manifest" href="manifest.webmanifest">');
    const apple = /<link rel="apple-touch-icon" href="([^"]+)">/.exec(html());
    expect(apple).not.toBeNull();
    expect(existsSync(join(ROOT, 'public', apple![1]))).toBe(true);
    expect(pngSize(apple![1])).toEqual([180, 180]);
    expect(apple![1]).toMatch(/-v\d+\.png$/);
  });

  it('starts the status bar on the dark top bar, the default theme', () => {
    // ThemeService then switches this one meta with the theme (theme.service.ts).
    const metas = html().match(/<meta name="theme-color"[^>]*>/g) ?? [];
    expect(metas).toEqual([`<meta name="theme-color" content="${THEME_COLORS.dark}">`]);
    expect(manifest().theme_color).toBe(THEME_COLORS.dark);
  });

  it('runs full screen and uses the whole notched screen', () => {
    expect(html()).toContain('<meta name="mobile-web-app-capable" content="yes">');
    expect(html()).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(html()).toContain('<meta name="apple-mobile-web-app-title" content="Fabric">');
    expect(html()).toMatch(/<meta name="viewport" content="[^"]*viewport-fit=cover[^"]*">/);
  });

  it('registers no service worker', () => {
    expect(existsSync(join(ROOT, 'ngsw-config.json'))).toBe(false);
    expect(read('src/main.ts')).not.toContain('serviceWorker');
  });
});

describe('notched screens (viewport-fit=cover)', () => {
  it('keeps the app clear of the notch and the home bar', () => {
    // The shell (.fox-shell) wraps every screen, signed in or not; the footer
    // is its last row, so it is what sits on the home bar.
    const shell = /\.fox-shell \{([^}]*)\}/.exec(read('src/app/app.component.scss'));
    expect(shell, '.fox-shell').not.toBeNull();
    for (const side of ['left', 'right', 'bottom']) {
      expect(shell![1], side).toContain(`padding-${side}: env(safe-area-inset-${side})`);
    }
    // Not twice: the message box no longer sits on the home bar (the footer does).
    expect(read('src/app/chat/chat-view.component.ts')).not.toContain('env(safe-area-inset-bottom)');
  });
});

describe('nginx serves the manifest (deploy/nginx/fabric.foxugly.com.conf)', () => {
  const vhost = (): string => read('../deploy/nginx/fabric.foxugly.com.conf');
  const block = (): string => {
    const match = /location = \/manifest\.webmanifest \{([\s\S]*?)\n {4}\}/.exec(vhost());
    expect(match, 'location = /manifest.webmanifest').not.toBeNull();
    return match![1];
  };

  it('as application/manifest+json, revalidated, 404 when missing', () => {
    const b = block();
    expect(b).toMatch(/types \{ \}\s*default_type application\/manifest\+json;/);
    expect(b).toContain('add_header Cache-Control "no-cache" always;');
    expect(b).toContain('try_files $uri =404;');
  });

  it('repeats the security headers (add_header in a location drops the server ones)', () => {
    const b = block();
    for (const header of [
      'Strict-Transport-Security',
      'X-Content-Type-Options',
      'X-Frame-Options',
      'Referrer-Policy',
      'Cross-Origin-Opener-Policy',
      'Content-Security-Policy',
    ]) {
      expect(b, header).toContain(`add_header ${header} `);
    }
  });
});
