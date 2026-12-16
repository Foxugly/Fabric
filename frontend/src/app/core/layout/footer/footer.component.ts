import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TranslocoPipe } from '@jsverse/transloco';

const BUILD_VERSION = '0.1.0';

/**
 * Deployed commit: the deploy writes it in the `fabric-sentry-release` meta of
 * index.html (deploy/ssm-remote.sh). Fabric's CSP has no room for the
 * `window.__<APP>_VERSION` inline script other sites use. Placeholder (dev) or
 * missing → the package version.
 */
export function resolveVersion(doc: Document | undefined = globalThis.document): string {
  const release = doc?.querySelector<HTMLMetaElement>('meta[name="fabric-sentry-release"]')?.content?.trim() ?? '';
  if (release === '' || release.startsWith('__')) {
    return BUILD_VERSION;
  }
  return /^[0-9a-f]{12,}$/i.test(release) ? release.slice(0, 7) : release;
}

/**
 * Fleet-standard footer (STANDARD-frontend-layout.md §Footer): brand · tagline ·
 * spacer · « Version {x} » · © year Foxugly (logo → foxugly.com) · rights.
 * No Privacy link: Fabric has no public pages.
 */
@Component({
  selector: 'app-footer',
  standalone: true,
  imports: [TranslocoPipe],
  templateUrl: './footer.component.html',
  styleUrl: './footer.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FooterComponent {
  readonly version = resolveVersion();
  readonly year = new Date().getFullYear();
}
