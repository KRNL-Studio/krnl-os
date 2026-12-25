import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasRoom, places } from './heavy.mjs';

const HEAVY = fileURLToPath(new URL('./heavy.mjs', import.meta.url));
const GB = 1024 ** 3;
// Says it has started, then ends with code 3 once its input ends.
const HOLD = "console.log('started'); process.stdin.resume().on('end', () => process.exit(3))";

function cache(t) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'krnl-heavy-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function heavy(t, folder, script, env = {}) {
  const { CI, KRNL_HEAVY_HELD, ...rest } = process.env;
  const child = spawn(process.execPath, [HEAVY, process.execPath, '-e', script], {
    env: { ...rest, XDG_CACHE_HOME: folder, KRNL_HEAVY_PLACES: '1', ...env },
  });
  t.after(() => child.kill('SIGKILL'));
  const seen = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => (seen[name] += text));
  const says = async (name, text) => {
    while (!seen[name].includes(text)) await once(child[name], 'data');
  };
  return { child, seen, says, ended: once(child, 'close') };
}

test('fits the places to the cores and the memory', () => {
  assert.equal(places('', 10, 24 * GB), 2);
  assert.equal(places('', 20, 19 * GB), 2);
  assert.equal(places('', 32, 128 * GB), 8);
  assert.equal(places('', 2, 4 * GB), 1);
  assert.equal(places('5', 2, 4 * GB), 5);
  for (const wrong of ['0', '-1', '1.5', 'two']) assert.throws(() => places(wrong, 10, 24 * GB), /whole number/);
});

test('asks for 5 GB of free disk', () => {
  assert.equal(hasRoom(5 * GB), true);
  assert.equal(hasRoom(5 * GB - 1), false);
});

test('a second command waits for the first, and each keeps its own exit code', async (t) => {
  const folder = cache(t);
  const first = heavy(t, folder, HOLD);
  await first.says('stdout', 'started');
  const second = heavy(t, folder, "console.log('ran')");
  await second.says('stderr', 'waiting for one of this computer');
  assert.equal(second.seen.stdout, '');
  first.child.stdin.end();
  assert.deepEqual(await first.ended, [3, null]);
  assert.deepEqual(await second.ended, [0, null]);
  assert.equal(second.seen.stdout, 'ran\n');
});

test('a holder that is killed gives its place back', async (t) => {
  const folder = cache(t);
  const first = heavy(t, folder, HOLD);
  await first.says('stdout', 'started');
  first.child.kill('SIGKILL');
  const second = heavy(t, folder, "console.log('ran')");
  assert.deepEqual(await second.ended, [0, null]);
  first.child.stdin.end();
});

test('passes a request to stop on to the command', async (t) => {
  const run = heavy(t, cache(t), "process.on('SIGTERM', () => process.exit(7)); console.log('started'); setInterval(() => {}, 1e6)");
  await run.says('stdout', 'started');
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.ended, [7, null]);
});

test('never waits in CI or inside a command that holds a place', async (t) => {
  const folder = cache(t);
  const first = heavy(t, folder, HOLD);
  await first.says('stdout', 'started');
  for (const env of [{ CI: 'true' }, { KRNL_HEAVY_HELD: '1' }]) {
    const inner = heavy(t, folder, "console.log('ran')", env);
    assert.deepEqual(await inner.ended, [0, null]);
    assert.equal(inner.seen.stdout, 'ran\n');
  }
  first.child.stdin.end();
  await first.ended;
});

test('says so when the command does not exist', async (t) => {
  const { CI, KRNL_HEAVY_HELD, ...rest } = process.env;
  const child = spawn(process.execPath, [HEAVY, 'krnl-no-such-command'], { env: { ...rest, XDG_CACHE_HOME: cache(t) } });
  const [code] = await once(child, 'close');
  assert.equal(code, 127);
});

test("the hub's heavy scripts take a place", () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../../hub/package.json', import.meta.url), 'utf8'));
  // Its script takes a place only when it has to build. hub/tests/test-core.test.ts checks that.
  assert.equal(scripts['build:test-core'], 'node scripts/test-core.mjs');
  assert.match(scripts.test, /node \.\.\/krnl\/tools\/heavy\.mjs vitest run$/);
  assert.match(scripts.lint, /&& npm run lint:code$/);
  assert.match(scripts['lint:code'], /node \.\.\/krnl\/tools\/heavy\.mjs eslint /);
});
