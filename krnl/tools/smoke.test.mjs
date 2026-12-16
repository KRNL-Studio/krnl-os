import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url));

test('the failed-start check reads app stderr through xvfb-run', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-smoke-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, script) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });

  // The mock bus runs the failed start and stops when smoke.mjs moves on to the normal launch.
  write('dbus-run-session', `
shift 2
if [ -f "$XDG_DATA_HOME/studio.krnl.os/logs/startup.log" ]; then
  exit 1
fi
exec "$@"`);

  // Ubuntu 24.04 redirects the X client's stderr to its stdout.
  write('xvfb-run', `shift 3\nexec "$@" 2>&1`);
  write('mock desktop', `
set -e
log="$XDG_DATA_HOME/studio.krnl.os/logs"
mkdir -p "$log"
echo 'KRNL OS could not start (LocateDatabase)' >> "$log/startup.log"
printf "%s\\n" "The folder for your database isn't there" >&"$SMOKE_TEST_FD"
exit 1`);

  const run = (fd) => {
    const result = spawnSync(process.execPath, [smoke, '--bin', path.join(dir, 'mock desktop'), '--no-agent-paths'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SMOKE_TEST_FD: fd },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    return result;
  };

  const onStderr = run('2');
  assert.match(onStderr.stdout, /a start that fails: exit 1/, onStderr.stderr);
  assert.match(onStderr.stderr, /the app quit before its first answer \(exit 1\)/);

  const onStdout = run('1');
  assert.match(onStdout.stderr, /stderr has no "The folder for your database isn't there"/);
  assert.doesNotMatch(onStdout.stdout, /a start that fails: exit 1/);
});

test('on Linux the agent paths need krnld, and say how to get it', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-smoke-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'krnl-desktop');
  fs.writeFileSync(app, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = spawnSync(process.execPath, [smoke, '--bin', app], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, new RegExp(`no krnld at ${path.join(dir, 'krnld')}: build it \\(cargo build -p krnld\\)`));
  const elsewhere = spawnSync(process.execPath, [smoke, '--bin', app, '--krnld', path.join(dir, 'nowhere')], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(elsewhere.status, 2, elsewhere.stderr);
  assert.match(elsewhere.stderr, /no krnld at .*nowhere/);
});

test('an installed launch looks for updates only with --updates, which needs --installed', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-smoke-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, script) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  write('dbus-run-session', 'shift 2\nexec "$@"');
  write('xvfb-run', 'shift 3\nexec "$@"');
  // The app says what it was given, then quits.
  write('krnl-desktop', 'printf "%s\\n" "$@" > "$SMOKE_TEST_ARGS"\nexit 1');
  const given = (...extra) => {
    const file = path.join(dir, `args-${extra.length}`);
    const result = spawnSync(process.execPath, [smoke, '--installed', ...extra, '--no-keyring', '--bin', path.join(dir, 'krnl-desktop')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SMOKE_TEST_ARGS: file },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    return fs.readFileSync(file, 'utf8').trim().split('\n');
  };
  const plain = given();
  assert.ok(plain.includes('--profile'), plain.join(' '));
  assert.ok(!plain.includes('--check-updates'), 'a named profile must never replace the installed app');
  assert.ok(given('--updates').includes('--check-updates'));
  const smokeRun = spawnSync(process.execPath, [smoke, '--updates', '--bin', path.join(dir, 'krnl-desktop')], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(smokeRun.status, 2, smokeRun.stderr);
  assert.match(smokeRun.stderr, /--updates goes with --installed/);
});
