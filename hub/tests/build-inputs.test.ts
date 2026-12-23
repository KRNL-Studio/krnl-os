import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from 'vitest';

// Each UI build is self-contained, including in the core image.
const hub = path.resolve(import.meta.dirname, '..');
const tsc = path.join(hub, 'node_modules', '.bin', 'tsc');

test.each(['tsconfig.app.json', 'tsconfig.node.json'])('%s reads nothing from outside hub/', (project) => {
  const listed = spawnSync(tsc, ['-p', project, '--listFilesOnly'], { cwd: hub, encoding: 'utf8' });
  expect(listed.status, listed.stderr).toBe(0);
  const files = listed.stdout.split('\n').filter(Boolean).map((f) => path.resolve(hub, f));
  expect(files.length).toBeGreaterThan(10);
  const outside = files.filter((f) => !f.includes(`${path.sep}node_modules${path.sep}`) && path.relative(hub, f).startsWith('..'));
  expect(outside, 'Move these into hub/, or keep them out of what the typecheck reaches').toEqual([]);
}, 60_000);
