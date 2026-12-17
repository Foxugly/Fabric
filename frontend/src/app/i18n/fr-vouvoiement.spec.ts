import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Fleet rule (OPERATIONS.md §3.15): the French UI uses the formal « vous ».
const fr = JSON.parse(readFileSync(join(process.cwd(), 'public', 'i18n', 'fr.json'), 'utf8'));

function strings(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k));
}

const INFORMAL = /(?<![\p{L}'])(tu|te|ton|ta|tes|toi|écris|choisis|ouvre|tape|colle|attends|vérifie|va|décoche|crées-en|appuie)(?![\p{L}'])/iu;

describe('fr.json', () => {
  it('addresses the user as « vous »', () => {
    const informal = strings(fr).filter(([, text]) => INFORMAL.test(text)).map(([key]) => key);
    expect(informal).toEqual([]);
  });
});
