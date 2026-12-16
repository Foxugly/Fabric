import { resolveVersion } from './footer.component';

function docWithRelease(content: string | null): Document {
  const doc = document.implementation.createHTMLDocument('t');
  if (content !== null) {
    const meta = doc.createElement('meta');
    meta.name = 'fabric-sentry-release';
    meta.content = content;
    doc.head.appendChild(meta);
  }
  return doc;
}

describe('footer version', () => {
  it('shows the short deployed commit', () => {
    expect(resolveVersion(docWithRelease('f27d1ee0123456789abcdef0123456789abcdef0'))).toBe('f27d1ee');
  });

  it('falls back to the package version in dev (placeholder left as is)', () => {
    expect(resolveVersion(docWithRelease('__FABRIC_SENTRY_FRONTEND_RELEASE__'))).toBe('0.1.0');
  });

  it('falls back when the meta is missing', () => {
    expect(resolveVersion(docWithRelease(null))).toBe('0.1.0');
  });
});
