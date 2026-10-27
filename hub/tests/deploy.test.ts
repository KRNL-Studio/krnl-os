// `npm run deploy` checks the configuration before it changes anything, and checks the running site
// after. Nothing here deploys: the commands the script runs (npx, node) are stand-ins that only note
// what they were asked to do, and the config check runs with a stand-in for the network.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

const hub = new URL('..', import.meta.url).pathname;
let dir: string;
let bin: string;
let log: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'krnl-deploy-test-'));
  bin = join(dir, 'bin');
  log = join(dir, 'calls.log');
  mkdirSync(bin);
  mkdirSync(join(dir, 'work/.vercel'), { recursive: true });
  writeFileSync(join(dir, 'work/.vercel/project.json'), '{}');
  // Notes the call, then fails if the call contains $STUB_FAIL, or contains $STUB_FLAKY and is one of its first
  // $STUB_FLAKY_TIMES.
  const stand =
    '#!/bin/sh\necho "${0##*/} $*" >> "$STUB_LOG"\ncase "$*" in *"$STUB_FAIL"*) exit 1;; esac\n' +
    'case "$*" in *"$STUB_FLAKY"*) n=0; [ -f "$STUB_LOG.n" ] && read n < "$STUB_LOG.n"; n=$((n + 1)); echo $n > "$STUB_LOG.n"; ' +
    '[ "$n" -le "$STUB_FLAKY_TIMES" ] && exit 1;; esac\nexit 0\n';
  for (const name of ['npx', 'node']) {
    writeFileSync(join(bin, name), stand);
    chmodSync(join(bin, name), 0o755);
  }
  // git: a fixed commit, and a clean or changed working tree as STUB_DIRTY says. It is not in the log.
  writeFileSync(
    join(bin, 'git'),
    '#!/bin/sh\ncase "$1" in rev-parse) echo 0123456789abcdef0123456789abcdef01234567;; status) [ -n "$STUB_DIRTY" ] && echo " M src/App.tsx";; esac\nexit 0\n',
  );
  chmodSync(join(bin, 'git'), 0o755);
  // The real network is not used: every address answers.
  writeFileSync(join(dir, 'fetch.mjs'), "globalThis.fetch = async () => new Response('ok');\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function deploy(fail = '-no-such-call-', dirty = '', flaky = { call: '-no-such-call-', times: 0 }) {
  writeFileSync(log, '');
  rmSync(`${log}.n`, { force: true });
  rmSync(join(dir, 'work/.build-commit'), { force: true });
  const run = spawnSync(process.execPath, [join(hub, 'scripts/deploy.mjs')], {
    cwd: join(dir, 'work'),
    env: {
      PATH: bin,
      ATLAS_KIT_SIGNING_KEY: 'k',
      ATLAS_PUBLIC_URL: 'https://os.example.com',
      STUB_LOG: log,
      STUB_FAIL: fail,
      STUB_DIRTY: dirty,
      STUB_FLAKY: flaky.call,
      STUB_FLAKY_TIMES: String(flaky.times),
      ATLAS_DEPLOY_KIT_GAP_MS: '0',
    },
    encoding: 'utf8',
  });
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  };
}

test('a failed config check stops the deploy before anything else runs', () => {
  const { status, stderr, calls } = deploy('check-config.ts');
  expect(status).toBe(1);
  expect(calls).toEqual(['npx tsx scripts/check-config.ts']);
  expect(stderr).toContain('nothing further was deployed');
});

test('a good deploy checks first, deploys, then asks the running site how it is configured', () => {
  const { status, calls } = deploy();
  expect(status).toBe(0);
  expect(calls).toEqual([
    'npx tsx scripts/check-config.ts',
    'node scripts/kit-sign.mjs',
    'npx vercel deploy --prod --yes',
    'node scripts/smoke.mjs https://os.example.com --kit',
    'npx tsx scripts/check-config.ts --live https://os.example.com',
  ]);
});

test('the commit being deployed is written where the server build reads it, marked when files differ from it', () => {
  const stamp = join(dir, 'work/.build-commit');
  expect(deploy().status).toBe(0);
  expect(readFileSync(stamp, 'utf8')).toBe('0123456789abcdef0123456789abcdef01234567');
  expect(deploy('-no-such-call-', 'yes').status).toBe(0);
  expect(readFileSync(stamp, 'utf8')).toBe('0123456789abcdef0123456789abcdef01234567-dirty');
  // A failed config check stops before anything, the stamp included.
  expect(deploy('check-config.ts').status).toBe(1);
  expect(existsSync(stamp)).toBe(false);
});

test('a site that deploys with a configuration problem fails the deploy, and says so', () => {
  const { status, stderr, calls } = deploy('--live');
  expect(status).toBe(1);
  expect(calls.at(-1)).toBe('npx tsx scripts/check-config.ts --live https://os.example.com');
  expect(stderr).toContain('The site is deployed, but its own configuration has the problem above');
});

test('a kit the edge has not caught up with yet is checked again, and the deploy goes on once it passes', () => {
  const { status, stdout, calls } = deploy(undefined, undefined, { call: '--kit', times: 2 });
  expect(status).toBe(0);
  const kit = 'node scripts/smoke.mjs https://os.example.com --kit';
  expect(calls.slice(-4)).toEqual([kit, kit, kit, 'npx tsx scripts/check-config.ts --live https://os.example.com']);
  expect(stdout).toContain('The kit checked out on try 3.');
});

test('a kit that stays wrong fails the deploy after ten tries, and the running site is still checked', () => {
  const { status, stderr, calls } = deploy('--kit');
  expect(status).toBe(1);
  expect(calls.filter((c) => c.endsWith('--kit'))).toHaveLength(10);
  expect(calls.at(-1)).toBe('npx tsx scripts/check-config.ts --live https://os.example.com');
  expect(stderr).toContain('devices will refuse its agent kit (above), after 10 tries');
  expect(stderr).not.toContain('its own configuration has the problem above');
});

test('the check run before a deploy names each missing variable and exits 1', () => {
  const run = spawnSync(join(hub, 'node_modules/.bin/tsx'), [join(hub, 'scripts/check-config.ts')], {
    // A shell with only a database address and nothing else.
    env: {
      PATH: process.env.PATH,
      ATLAS_DATABASE_URL: 'postgresql://u:p@db.example.com/postgres',
      NODE_OPTIONS: `--import=${join(dir, 'fetch.mjs')}`,
    },
    encoding: 'utf8',
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Production is not configured, so nothing was deployed.');
  for (const name of [
    'CRON_SECRET',
    'WORKOS_API_KEY',
    'ATLAS_PUBLIC_URL',
    'WHAT_CHANGED_ENCRYPTION_KEY',
    'ATLAS_DEVMODE_KEYS',
  ])
    expect(run.stderr).toContain(`  - ${name} is not set`);
  expect(run.stderr).not.toContain('postgresql://');
  // And says where they come from, since a variable on Vercel but not in the vault looks missing here.
  expect(run.stderr).toContain('vault inject Atlas .env.deploy --format shell');
  expect(run.stderr).toContain('missing here has to be added to the vault project Atlas');
});

test('the check of the running site reports what it says, and a site that will not say', async () => {
  const live = (reply: string) => {
    const stub = join(dir, 'live.mjs');
    writeFileSync(
      stub,
      `globalThis.fetch = async (url, init) => { globalThis.__asked = [String(url), init.headers.authorization]; return ${reply}; };\n`,
    );
    return spawnSync(
      join(hub, 'node_modules/.bin/tsx'),
      [join(hub, 'scripts/check-config.ts'), '--live', 'https://os.example.com'],
      {
        env: { PATH: process.env.PATH, CRON_SECRET: 'cron-secret', NODE_OPTIONS: `--import=${stub}` },
        encoding: 'utf8',
      },
    );
  };
  const bad = live(
    `Response.json({ ok: false, config: ['ATLAS_DEVMODE_KEYS is not set, so the published key set is empty.'] }, { status: 503 })`,
  );
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('https://os.example.com is running with a problem:');
  expect(bad.stderr).toContain('  - ATLAS_DEVMODE_KEYS is not set');
  const refused = live(`Response.json({ error: 'forbidden' }, { status: 403 })`);
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('would not give its configuration (403 forbidden)');
  const fine = live(`Response.json({ ok: true, config: [] })`);
  expect(fine.status).toBe(0);
  expect(fine.stdout).toContain('The running site is configured.');
});
