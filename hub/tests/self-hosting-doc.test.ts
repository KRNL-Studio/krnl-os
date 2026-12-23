import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
test('SECURITY.md says where to report a problem, privately', () => {
  const security = read('../../SECURITY.md');
  expect(security).toContain('team@krnl.studio');
  // The repository is readable by anyone, so a report must not go where anyone can read it.
  expect(security).toMatch(/privately/);
  expect(security).toMatch(/don't open a public issue/);
  expect(security).toContain('https://github.com/KRNL-Studio/krnl-os/security/advisories/new');
});
