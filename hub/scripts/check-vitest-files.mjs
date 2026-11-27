import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const options = { cwd, encoding: 'utf8' };
const tracked = execFileSync('git', ['ls-files', '-z', '--', '*.test.ts', '*.test.tsx'], options)
  .split('\0')
  .filter(Boolean)
  .sort();
const discovered = JSON.parse(execFileSync(process.execPath, [
  'node_modules/vitest/vitest.mjs', 'list', '--filesOnly', '--json',
], options)).map(({ file }) => relative(cwd, file)).sort();

assert.deepEqual(discovered, tracked, 'Vitest must discover each tracked TypeScript test exactly once');
console.log(`Vitest discovered all ${tracked.length} tracked TypeScript tests once.`);
