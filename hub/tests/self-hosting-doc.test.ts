// docs/self-hosting.md lists what running KRNL OS needs (KOB-27). The deploy refuses a configuration that
// server/configCheck.ts finds wrong, so every variable it knows has to be in that doc, or the next person
// to set it up learns about it from a failed deploy.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const doc = read('../../docs/self-hosting.md');
const check = read('../server/configCheck.ts');

test('the self-hosting doc names every variable the config check knows', () => {
  const known = new Set(
    [...check.matchAll(/\benv\.([A-Z][A-Z0-9_]+)|'([A-Z][A-Z0-9_]{3,})'/g)].map((m) => m[1] ?? m[2]),
  );
  expect(known.size).toBeGreaterThan(10);
  const missing = [...known].filter((name) => !doc.includes(`\`${name}\``));
  expect(missing, 'Add these to docs/self-hosting.md').toEqual([]);
});

test('SECURITY.md says where to report a problem', () => {
  expect(read('../../SECURITY.md')).toContain('team@krnl.studio');
});
