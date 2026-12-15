// docs/self-hosting.md lists what running KRNL OS needs (KOB-27). The deploy refuses a configuration that
// server/configCheck.ts finds wrong, so every variable it knows has to be in that doc, or the next person
// to set it up learns about it from a failed deploy.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const doc = read('../../docs/self-hosting.md');

/** Every name in the source that looks like an environment variable, however it is read (env.X, env['X'],
 *  a list of names, destructuring), less the constants the file declares or imports. */
function variables(source: string) {
  const imported = [...source.matchAll(/\bimport\s*\{([^}]*)\}/g)].flatMap((m) =>
    m[1].split(',').map((x) => x.trim().split(/\s+/)[0]),
  );
  const declared = new Set([...[...source.matchAll(/\bconst ([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1]), ...imported]);
  return [...new Set(source.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g))].filter((name) => !declared.has(name));
}

test('the self-hosting doc names every variable the config check knows', () => {
  const known = variables(read('../server/configCheck.ts'));
  expect(known.length).toBeGreaterThan(10);
  const missing = known.filter((name) => !doc.includes(`\`${name}\``));
  expect(missing, 'Add these to docs/self-hosting.md').toEqual([]);
});

test('a variable is found however the check reads it', () => {
  for (const source of [
    'env.NEW_VARIABLE',
    'env?.NEW_VARIABLE',
    'env["NEW_VARIABLE"]',
    "env['NEW_VARIABLE']",
    'const { NEW_VARIABLE } = env',
    "const REQUIRED = [['NEW_VARIABLE', 'it']]",
    'const REQUIRED = [["NEW_VARIABLE", "it"]]',
  ])
    expect(variables(source), source).toContain('NEW_VARIABLE');
  expect(variables('const ORIGIN_CHECK_MS = 5000; f(ORIGIN_CHECK_MS)')).toEqual([]);
});

test('SECURITY.md says where to report a problem, privately', () => {
  const security = read('../../SECURITY.md');
  expect(security).toContain('team@krnl.studio');
  // The repository is readable by anyone, so a report must not go where anyone can read it.
  expect(security).toMatch(/privately/);
  expect(security).toMatch(/don't open a public issue/);
  expect(security).toContain('https://github.com/KRNL-Studio/krnl-os/security/advisories/new');
});
