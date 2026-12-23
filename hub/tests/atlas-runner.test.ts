// @vitest-environment node
// The device side of sealed runs (public/agent/atlas-runner.mjs and atlas-mcp.mjs), against a fake
// hub on a local port: what the child is given, the heartbeats for a run that prints nothing, the
// release secret on a held run's last report, and what is left going after a run (killed for a held
// run, kept for the owner's own). The runner runs for real, mostly with --once, from a temp copy.
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS script
import { KIT_FILES } from '../scripts/kit-sign.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const DEVICE_KEY = 'atlas_device-key-for-the-test-0123456789';
const tempDirs: string[] = [];
const servers: http.Server[] = [];
const pids: number[] = []; // processes the tests' runs left going, stopped after each test
const units: string[] = []; // transient systemd units the tests started, stopped after each test
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-runner-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const unit of units.splice(0)) spawnSync('systemctl', ['--user', 'stop', unit], { stdio: 'ignore', timeout: 15_000 });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Call = { auth: string; agent?: string; action: string; args: Record<string, unknown>; at: number };

type FakeHubOptions = {
  old?: boolean;
  noToken?: boolean;
  owner?: boolean;
  id?: string;
  ids?: string[];
  dropClaims?: number;
  dropReports?: number;
  recover?: (res: http.ServerResponse) => boolean;
  loseLaunch?: boolean;
  rejectKey?: () => boolean;
  cancelled?: () => boolean;
  launchDelay?: number;
  cancelPendingLaunch?: boolean;
  update?: () => number | null;
  pollsFail?: boolean;
  onClaim?: (call: Call) => void;
};

/** A hub that hands out its runs one at a time, each until it is claimed, and answers a claim as a
 *  sealing hub does for someone else's run (or, with `owner`, for the device owner's own: no release
 *  secret; with `old`, it cannot grant launch authorisation). A claim with a nonce wins once: the same nonce
 *  asked again wins again, another nonce does not. `dropClaims` claims are won and then their answer is
 *  lost, as when the connection drops after the hub has committed. `onClaim` sees each claim as it arrives. */
async function fakeHub({ old = false, noToken = false, owner = false, id = `runner-${randomUUID()}`, ids = [id], dropClaims = 0, dropReports = 0, recover = () => false, loseLaunch = false, rejectKey = () => false, cancelled = () => false, launchDelay = 0, cancelPendingLaunch = false, update = () => null, pollsFail = false, onClaim = (_c: Call) => {} }: FakeHubOptions = {}) {
  const calls: Call[] = [];
  const claimed = new Set<unknown>();
  const winner = new Map<unknown, unknown>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}') as { agent?: string; action: string; args?: Record<string, unknown> };
      const call = { auth: req.headers.authorization ?? '', agent: b.agent, action: b.action, args: b.args ?? {}, at: Date.now() };
      calls.push(call);
      if (rejectKey()) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Bad key' } }));
        return;
      }
      let result: unknown = {};
      if (b.action === 'runner_poll' && pollsFail) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Polling unavailable' } }));
        return;
      }
      if (b.action === 'runner_poll') {
        const next = ids.find((i) => !claimed.has(i));
        result = { runs: next ? [{ id: next, agent: 'fake@testbox', prompt: 'hello' }] : [], cancelled: cancelled() ? [id] : [], update: update() };
      } else if (b.action === 'run_claim') {
        onClaim(call);
        const nonce = b.args?.nonce;
        const won = !claimed.has(b.args?.id) || (nonce !== undefined && winner.get(b.args?.id) === nonce);
        if (won) {
          claimed.add(b.args?.id);
          winner.set(b.args?.id, nonce);
        }
        if (dropClaims > 0 && won) {
          dropClaims--;
          req.socket.destroy(); // the claim is committed; its answer never arrives
          return;
        }
        // The fake agent has a command line of its own, which only an edit run may use (KOB-11).
        result = !won ? { won: false, status: 'running' } : old || noToken ? { won: true, level: 'edit' } : owner ? { won: true, token: 'atlasrun_the-run-token', level: 'edit' } : { won: true, token: 'atlasrun_the-run-token', release: 'atlasrel_the-release', level: 'edit' };
      }
      else if (b.action === 'run_update') {
        if (b.args?.recover === true && recover(res)) return;
        if (b.args?.status && dropReports > 0) {
          dropReports--;
          req.socket.destroy();
          return;
        }
        if (b.args?.launch === true && loseLaunch) {
          req.socket.destroy(); // authorisation was committed; the runner has no answer
          return;
        }
        result = b.args?.launch === true && !old ? { launched: true } : b.args?.recover === true ? { held: true } : { status: 'running' };
        if (b.args?.launch === true && launchDelay) {
          res.setHeader('content-type', 'application/json');
          setTimeout(() => res.end(JSON.stringify({ result: cancelPendingLaunch && cancelled() ? { launched: false, cancelled: true } : result })), launchDelay);
          return;
        }
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  // Every run id is unique: two test files running at once must never share a run's systemd scope.
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, id };
}

/** Run the kit's runner once against `url`, with an agent that records its environment and then
 *  says nothing for `quietMs`. */
async function runOnce(url: string, quietMs: number) {
  const { dir, ...rest } = await runChild(url, (dir) => `import fs from 'node:fs';
const e = process.env;
fs.writeFileSync(${JSON.stringify(path.join(dir, 'child-env.json'))}, JSON.stringify({ key: e.ATLAS_KEY ?? null, token: e.ATLAS_RUN_TOKEN ?? null, run: e.ATLAS_RUN_ID, agent: e.ATLAS_AGENT }));
setTimeout(() => process.exit(0), ${quietMs});
`);
  return { ...rest, env: JSON.parse(fs.readFileSync(path.join(dir, 'child-env.json'), 'utf8')) as { key: string | null; token: string | null; run: string; agent: string } };
}

/** A temp copy of the kit, with an agent whose code is `source(dir)` and a config for `url`. */
function kitCopy(url: string, source: (dir: string) => string) {
  const dir = tmp();
  for (const f of KIT_FILES as string[]) fs.copyFileSync(path.join(AGENT, f), path.join(dir, f));
  const child = path.join(dir, 'child.mjs');
  fs.writeFileSync(child, source(dir));
  const config = path.join(dir, 'agent.json');
  fs.writeFileSync(config, JSON.stringify({ url, key: DEVICE_KEY, device: 'testbox', agents: { fake: { cmd: [process.execPath, child] } }, dirs: { default: dir } }), { mode: 0o600 });
  return { dir, config, runner: path.join(dir, 'atlas-runner.mjs') };
}

function stubUpdateKit(dir: string, implementation: string) {
  fs.writeFileSync(path.join(dir, 'atlas-kit.mjs'), `import fs from 'node:fs';
export const KIT_DIR = ${JSON.stringify(dir)};
export const RESTART_CODE = 75;
export const localKitVersion = () => '1';
export const selfUpdating = () => true;
${implementation}`);
}

// A device key in the runner's own environment must not reach a sealed run's child either.
const RUNNER_ENV = { ATLAS_KEY: DEVICE_KEY, ATLAS_RUNNER_TAIL_MS: '40', ATLAS_RUNNER_BEAT_MS: '150', ATLAS_RUNNER_IDLE_MS: '200' };

/** Start the kit's runner against `url` (with `once`, for one cycle), with an agent whose code is `source(dir)`. */
function startRunner(url: string, source: (dir: string) => string, env: Record<string, string> = {}, once = true) {
  return startKit(kitCopy(url, source), env, once);
}
function startKit({ dir, config, runner }: ReturnType<typeof kitCopy>, env: Record<string, string>, once: boolean) {
  const p = spawn(process.execPath, [runner, ...(once ? ['--once'] : []), '--config', config], {
    env: { ...process.env, HOME: dir, ...RUNNER_ENV, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { dir, config, runner, p, log: '', closed: new Promise<number | null>((r) => p.on('close', r)) };
  p.stdout.on('data', (b) => (out.log += b));
  p.stderr.on('data', (b) => (out.log += b));
  return out;
}

/** Run the kit's runner once against `url`, with an agent whose code is `source(dir)`. */
async function runChild(url: string, source: (dir: string) => string, env: Record<string, string> = {}) {
  const r = startRunner(url, source, env);
  const code = await r.closed;
  return { dir: r.dir, code, log: r.log };
}

/** Wait for `ok()`, up to `ms`. */
async function until(ok: () => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error('timed out waiting');
}

/** An agent that starts a process of its own and exits at once. The process writes its pid, lives for
 *  `lifeMs` and writes when it ended. `detached` puts it in a new session (setsid), out of the agent's
 *  process group. */
const leavesBehind = (lifeMs: number, detached: boolean) => (dir: string) => `import { spawn } from 'node:child_process';
const code = ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'left.pid'))}, String(process.pid)); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'left.done'))}, String(Date.now())), ${lifeMs});`)};
const p = spawn(process.execPath, ['-e', code], { detached: ${detached}, stdio: 'ignore' });
p.unref();
await new Promise((r) => setTimeout(r, 300));
process.exit(0);
`;

/** The pid the left-behind process wrote, kept to be stopped after the test. */
function leftPid(dir: string) {
  const pid = Number(fs.readFileSync(path.join(dir, 'left.pid'), 'utf8'));
  pids.push(pid);
  return pid;
}

/** Whether runs get systemd scopes here, and if not, why: said in the test output, so CI shows whether the scope tests ran. */
const [scopes, noScopes] = ((): [boolean, string] => {
  if (process.platform !== 'linux') return [false, `not Linux (${process.platform})`];
  const r = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true'], { encoding: 'utf8', timeout: 15_000 });
  if (r.error) return [false, `systemd-run cannot be started (${r.error.message})`];
  return r.status === 0 ? [true, ''] : [false, `systemd-run --user --scope failed (exit ${r.status}): ${(r.stderr || '').trim().split('\n')[0]}`];
})();
const isActive = (unit: string) => spawnSync('systemctl', ['--user', 'is-active', unit], { encoding: 'utf8' }).stdout.trim();

// Says in the output whether the [systemd] tests run (straight to stdout: the default reporter keeps a passing test's console
// quiet). CI sets ATLAS_REQUIRE_SCOPES, so there they cannot quietly be skipped.
test('whether the systemd scope tests run here', () => {
  process.stdout.write((scopes ? 'systemd scope tests: RUN (systemd-run --user --scope works here)' : `systemd scope tests: SKIPPED, ${noScopes}`) + '\n');
  if (process.env.ATLAS_REQUIRE_SCOPES) expect(scopes, noScopes).toBe(true);
});

test('a run that prints its token or the device key sends neither up in its output (KOB-401)', async () => {
  const hub = await fakeHub();
  // The agent reads the key from the config beside it, as any program on the device can, and prints both between colour codes.
  const { code, log } = await runChild(hub.url, (dir) => `import fs from 'node:fs';
const key = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'agent.json'))}, 'utf8')).key;
const token = process.env.ATLAS_RUN_TOKEN;
process.stdout.write('token=' + token.slice(0, 5) + '\\u001b[31m' + token.slice(5) + ' key=' + key + ' again ' + token + '\\n');
`);
  expect(code, log).toBe(0);
  const tails = hub.calls.filter((c) => c.action === 'run_update' && typeof c.args.tail === 'string').map((c) => c.args.tail as string);
  const redacted = 'token=[redacted] key=[redacted] again [redacted]';
  const final = reports(hub.calls).at(-1)!.args;
  if (scopes) {
    expect(final).toMatchObject({ status: 'done', tail: redacted, release: 'atlasrel_the-release' });
  } else {
    expect(final).toMatchObject({
      status: 'done',
      retain: true,
      tail: redacted + '\n[atlas-runner] could not verify that every process stopped. The run is held.',
    });
    expect(final.release).toBeUndefined();
  }
  for (const tail of tails) expect(tail).not.toMatch(/atlasrun_the-run-token|atlas_device-key/);
});

test('a sealed run gets its token and heartbeats and reports its cleanup outcome', async () => {
  const hub = await fakeHub();
  const { code, log, env } = await runOnce(hub.url, 1200);
  expect(code, log).toBe(0);
  expect(env).toEqual({ key: null, token: 'atlasrun_the-run-token', run: hub.id, agent: 'fake@testbox' });

  // Everything the runner itself sends goes with the device key.
  expect(hub.calls.every((c) => c.auth === `Bearer ${DEVICE_KEY}`)).toBe(true);
  expect(hub.calls.find((c) => c.action === 'run_claim')!.args).toMatchObject({ id: hub.id, device: 'testbox', hold: true });
  const { nonce } = hub.calls.find((c) => c.action === 'run_claim')!.args;
  expect(hub.calls.find((c) => c.action === 'run_update')!.args).toEqual({ id: hub.id, nonce, launch: true });
  const updates = hub.calls.filter((c) => c.action === 'run_update' && !c.args.launch);
  // The child printed nothing, so every update but the last is a bare heartbeat, several of them.
  const beats = updates.slice(0, -1);
  expect(beats.length).toBeGreaterThanOrEqual(3);
  for (const b of beats) expect(b.args).toEqual({ id: hub.id, nonce });
  if (scopes) {
    expect(updates.at(-1)!.args).toEqual({ id: hub.id, nonce, status: 'done', exit: 0, tail: '', release: 'atlasrel_the-release' });
  } else {
    expect(updates.at(-1)!.args).toMatchObject({ id: hub.id, nonce, status: 'done', retain: true });
    expect(updates.at(-1)!.args.release).toBeUndefined();
  }
});

test('a missing launch authorisation holds the run and never starts its command', async () => {
  for (const options of [{ loseLaunch: true }, { old: true }]) {
    const hub = await fakeHub(options);
    const { dir, code, log } = await runChild(hub.url, (dir) =>
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(dir, 'started'))}, 'yes');`,
    );
    expect(code, log).toBe(0);
    expect(fs.existsSync(path.join(dir, 'started'))).toBe(false);
    expect(log).toContain('launch authorisation was not confirmed');
    expect(hub.calls.filter((c) => c.action === 'run_update').map((c) => c.args)).toEqual([
      { id: hub.id, nonce: hub.calls.find((c) => c.action === 'run_claim')!.args.nonce, launch: true },
    ]);
  }
});

test.skipIf(process.platform === 'win32')('restart reports a surviving attempt without starting it again (KOB-416)', async () => {
  const hub = await fakeHub();
  const env = { ATLAS_RUNNER_SCOPE: '0' };
  const first = startRunner(hub.url, (dir) => `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(path.join(dir, 'starts.log'))}, 'started\\n');
fs.writeFileSync(${JSON.stringify(path.join(dir, 'agent.pid'))}, String(process.pid));
setTimeout(() => {}, 60000);`, env);
  await until(() => fs.existsSync(path.join(first.dir, 'agent.pid')));
  const pid = pidOf(first.dir, 'agent.pid');
  first.p.kill('SIGKILL');
  expect(await first.closed).toBeNull();
  expect(alive(pid)).toBe(true);

  const second = startKit(first, env, true);
  expect(await second.closed, second.log).toBe(0);
  const nonce = hub.calls.find((c) => c.action === 'run_claim')!.args.nonce;
  expect(hub.calls.find((c) => c.args.recover === true)?.args).toEqual({
    id: hub.id, nonce, recover: true, tail: '[atlas-runner] runner restarted; its processes could not be accounted for. The run is held.',
  });
  expect(fs.readFileSync(path.join(first.dir, 'starts.log'), 'utf8')).toBe('started\n');
  expect(hub.calls.filter((c) => c.args.launch)).toHaveLength(1);
  expect(reports(hub.calls)).toEqual([]);
});

test.skipIf(!['linux', 'darwin'].includes(process.platform))('a reused runner PID and temporary recovery failure do not stop later polls (KOB-416)', async () => {
  let attempts = 0;
  const hub = await fakeHub({ ids: [], recover: (res) => {
    if (++attempts !== 1) return false;
    setTimeout(() => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Try again' } }));
    }, 650);
    return true;
  } });
  const copy = kitCopy(hub.url, () => '');
  const dir = path.join(copy.dir, '.agent.json.krnld', 'launches');
  fs.mkdirSync(path.dirname(dir), { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'old.nonce.json'), JSON.stringify({
    id: 'old', nonce: 'nonce', scope: null, owner: process.pid, ownerIdentity: 'previous process',
    url: hub.url, device: 'testbox',
  }), { mode: 0o600 });
  const runner = startKit(copy, {}, false);
  try {
    await until(() => attempts >= 2);
    const first = hub.calls.find((c) => c.args.recover === true)!;
    expect(hub.calls.some((c) => c.action === 'runner_poll' && c.at > first.at && c.at < first.at + 650)).toBe(true);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('launch recovery retries while polling fails (KOB-416)', async () => {
  let attempts = 0;
  const hub = await fakeHub({ ids: [], pollsFail: true, recover: (res) => {
    if (++attempts > 1) return false;
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Try recovery again' } }));
    return true;
  } });
  const copy = kitCopy(hub.url, () => '');
  const launches = path.join(copy.dir, '.agent.json.krnld', 'launches');
  fs.mkdirSync(launches, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(launches, 'old.nonce.json'), JSON.stringify({
    id: 'old', nonce: 'nonce', scope: null, owner: 2_147_483_647, url: hub.url, device: 'testbox',
  }), { mode: 0o600 });
  const runner = startKit(copy, {}, false);
  try {
    await until(() => attempts >= 2 && runner.log.includes('The run is held.'), 3000);
    expect(hub.calls.filter((c) => c.action === 'runner_poll')).toHaveLength(1);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('one poll examines a bounded batch of saved launches (KOB-416)', async () => {
  const hub = await fakeHub({ ids: [] });
  const copy = kitCopy(hub.url, () => '');
  const dir = path.join(copy.dir, '.agent.json.krnld', 'launches');
  fs.mkdirSync(path.dirname(dir), { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  for (let i = 0; i < 12; i++) {
    const id = `old-${i}`;
    fs.writeFileSync(path.join(dir, `${id}.nonce.json`), JSON.stringify({
      id, nonce: 'nonce', scope: null, owner: 2_147_483_647, url: hub.url, device: 'testbox',
    }), { mode: 0o600 });
  }
  const runner = startKit(copy, {}, true);
  expect(await runner.closed, runner.log).toBe(0);
  expect(hub.calls[0].action).toBe('runner_poll');
  expect(hub.calls.filter((c) => c.args.recover === true)).toHaveLength(8);
});

test.skipIf(process.platform !== 'linux')('the Node runner retains a Rust PTY claim with a surviving separate job group (KOB-419)', async () => {
  const hub = await fakeHub({ ids: [] });
  const copy = kitCopy(hub.url, () => '');
  const leader = spawn('/bin/bash', ['-c', "trap '' HUP; set -m; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid"], {
    cwd: copy.dir, detached: true, stdio: 'ignore',
  });
  await new Promise((resolve) => leader.on('close', resolve));
  const job = pidOf(copy.dir, 'left.pid');
  expect(alive(job)).toBe(true);
  expect(() => process.kill(-leader.pid!, 0)).toThrow(/ESRCH/);
  const dir = path.join(copy.dir, '.agent.json.krnld', 'launches');
  fs.mkdirSync(path.dirname(dir), { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const record = path.join(dir, 'rust.nonce.json');
  fs.writeFileSync(record, JSON.stringify({
    id: 'rust', nonce: 'nonce', url: hub.url, device: 'testbox', owner: 2_147_483_647, scope: null,
    container: 'session', cleanup: { group: leader.pid, report: { status: 'done', release: 'test-release' } },
  }), { mode: 0o600 });
  const runner = startKit(copy, {}, true);
  expect(await runner.closed, runner.log).toBe(0);
  expect(hub.calls.find((c) => c.args.recover === true)?.args.id).toBe('rust');
  expect(reports(hub.calls)).toHaveLength(0);
  expect(alive(job)).toBe(true);
  expect(fs.existsSync(record)).toBe(true);
});

test('the scratch sweep only removes old directories this configuration created (KOB-420)', async () => {
  const hub = await fakeHub({ owner: true });
  const kit = kitCopy(hub.url, () => 'console.log("started")');
  const cfg = JSON.parse(fs.readFileSync(kit.config, 'utf8'));
  fs.writeFileSync(kit.config, JSON.stringify({ ...cfg, dirs: {} }));
  const first = startKit(kit, { ATLAS_RUNNER_SCOPE: '0' }, true);
  expect(await first.closed, first.log).toBe(0);
  const own = path.join(kit.dir, 'runs', hub.id);
  const unrelated = path.join(kit.dir, 'runs', 'unrelated');
  fs.mkdirSync(unrelated);
  const old = new Date(Date.now() - 8 * 86_400_000);
  for (const dir of [own, unrelated]) fs.utimesSync(dir, old, old);
  const second = startKit(kit, { ATLAS_RUNNER_SCOPE: '0' }, true);
  expect(await second.closed, second.log).toBe(0);
  expect(fs.existsSync(own)).toBe(false);
  expect(fs.existsSync(unrelated)).toBe(true);
});

test('a legacy scratch name cannot authorise deleting a replacement (KOB-420)', async () => {
  const hub = await fakeHub({ ids: [] });
  const copy = kitCopy(hub.url, () => '');
  const replacement = path.join(copy.dir, 'runs', 'legacy');
  fs.mkdirSync(replacement, { recursive: true });
  fs.writeFileSync(path.join(replacement, 'keep'), 'replacement');
  const old = new Date(Date.now() - 8 * 86_400_000);
  fs.utimesSync(replacement, old, old);
  const state = path.join(copy.dir, '.agent.json.krnld');
  fs.mkdirSync(state, { mode: 0o700 });
  fs.writeFileSync(path.join(state, 'scratch.json'), '["legacy"]', { mode: 0o600 });
  const runner = startKit(copy, {}, true);
  expect(await runner.closed, runner.log).toBe(0);
  expect(fs.readFileSync(path.join(replacement, 'keep'), 'utf8')).toBe('replacement');
});

test.skipIf(process.platform === 'win32')('a final report lost when the runner stops is sent on restart (KOB-420)', async () => {
  const hub = await fakeHub({ owner: true, dropReports: 1 });
  const first = startRunner(hub.url, (dir) =>
    `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(dir, 'starts'))}, 'start');`,
    { ATLAS_RUNNER_SCOPE: '0' },
  );
  await until(() => reports(hub.calls).length === 1);
  first.p.kill('SIGKILL');
  expect(await first.closed).toBeNull();
  const second = startKit(first, { ATLAS_RUNNER_SCOPE: '0' }, true);
  expect(await second.closed, second.log).toBe(0);
  expect(reports(hub.calls).map((c) => c.args)).toEqual([reports(hub.calls)[0].args, reports(hub.calls)[0].args]);
  expect(fs.readFileSync(path.join(first.dir, 'starts'), 'utf8')).toBe('start');
});

test.skipIf(process.platform === 'win32')('a rejected key stops the active child and keeps its final report (KOB-434)', async () => {
  let rejected = false;
  const hub = await fakeHub({ owner: true, rejectKey: () => rejected });
  const run = startRunner(hub.url, (dir) => `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(path.join(dir, 'agent.pid'))}, String(process.pid));
setTimeout(() => {}, 60000);`, { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_POLL_MS: '75' }, false);
  await until(() => fs.existsSync(path.join(run.dir, 'agent.pid')));
  const pid = pidOf(run.dir, 'agent.pid');
  rejected = true;
  expect(await run.closed, run.log).toBe(1);
  expect(alive(pid)).toBe(false);
  expect(run.log).toContain('the key was rejected');
  const file = path.join(run.dir, '.agent.json.krnld', 'reports', `${hub.id}.json`);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(saved).toMatchObject({ id: hub.id, report: {
    status: 'failed', nonce: hub.calls.find((c) => c.action === 'run_claim')!.args.nonce,
  } });
});

test('a cancellation already seen during launch prevents the command from starting (KOB-508)', async () => {
  let cancelled = false;
  const hub = await fakeHub({ owner: true, launchDelay: 900, cancelled: () => cancelled });
  const runner = startRunner(hub.url, (dir) =>
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(dir, 'started'))}, 'yes');`,
    { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_POLL_MS: '75' },
    false,
  );
  try {
    await until(() => hub.calls.some((c) => c.args.launch === true));
    cancelled = true;
    await until(() => reports(hub.calls).length > 0);
    expect(reports(hub.calls)[0].args.status).toBe('cancelled');
    expect(fs.existsSync(path.join(runner.dir, 'started'))).toBe(false);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('a cancellation settled by the permit leaves no launch record (KOB-508)', async () => {
  let cancelled = false;
  const hub = await fakeHub({ launchDelay: 700, cancelled: () => cancelled, cancelPendingLaunch: true });
  const runner = startRunner(hub.url, (dir) =>
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(dir, 'started'))}, 'yes');`,
  );
  await until(() => hub.calls.some((call) => call.args.launch));
  cancelled = true;
  expect(await runner.closed, runner.log).toBe(0);
  expect(fs.existsSync(path.join(runner.dir, 'started'))).toBe(false);
  expect(fs.readdirSync(path.join(runner.dir, '.agent.json.krnld', 'launches'))).toEqual([]);
  expect(reports(hub.calls)).toHaveLength(0);
});

test.skipIf(process.platform === 'win32')('the kit waits for a newer Update press before applying a waiting release (KOB-483)', async () => {
  let update = 0;
  let cancelled = false;
  const hub = await fakeHub({ owner: true, launchDelay: 1250, cancelled: () => cancelled, update: () => update });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, `let checks = 0;
export async function checkForUpdate() {
  const version = String(++checks + 1);
  if (checks === 2) {
    fs.writeFileSync(KIT_DIR + '/refreshing', '');
    while (!fs.existsSync(KIT_DIR + '/ready')) await new Promise((r) => setTimeout(r, 20));
  }
  return { available: true, current: '1', latest: version, manifest: { version } };
}
export async function applyUpdate(_cfg, manifest) {
  fs.writeFileSync(KIT_DIR + '/applied', manifest.version);
}`);
  const runner = startKit(copy, { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_POLL_MS: '50' }, false);
  try {
    await until(() => hub.calls.some((c) => c.args.launch === true));
    update = 1;
    await until(() => runner.log.includes('kit 2 is available'));
    update = 2;
    await until(() => fs.existsSync(path.join(copy.dir, 'refreshing')));
    cancelled = true;
    await until(() => reports(hub.calls).length > 0);
    await new Promise((r) => setTimeout(r, 250));
    fs.writeFileSync(path.join(copy.dir, 'ready'), '');
    expect(await runner.closed, runner.log).toBe(75);
    expect(fs.readFileSync(path.join(copy.dir, 'applied'), 'utf8')).toBe('3');
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test.skipIf(process.platform === 'win32')('a failed pressed refresh cannot install the older waiting kit (KOB-483)', async () => {
  let update = 0;
  let cancelled = false;
  const hub = await fakeHub({ owner: true, launchDelay: 1500, cancelled: () => cancelled, update: () => update });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, `let checked = false;
export async function checkForUpdate() {
  if (fs.existsSync(KIT_DIR + '/restore')) return { available: true, current: '1', latest: '3', manifest: { version: '3' } };
  if (checked) throw Error('release refresh unavailable');
  checked = true;
  return { available: true, current: '1', latest: '2', manifest: { version: '2' } };
}
export async function applyUpdate(_cfg, manifest) {
  fs.writeFileSync(KIT_DIR + '/applied', manifest.version);
}`);
  const first = startKit(copy, { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_POLL_MS: '50' }, false);
  let second: typeof first | undefined;
  try {
    await until(() => hub.calls.some((c) => c.args.launch === true));
    update = 1;
    await until(() => first.log.includes('kit 2 is available'));
    update = 2;
    await until(() => first.log.includes('release refresh unavailable'));
    cancelled = true;
    await until(() => reports(hub.calls).length > 0);
    const request = path.join(copy.dir, 'kit-request');
    const applied = path.join(copy.dir, 'applied');
    await new Promise((r) => setTimeout(r, 300));
    expect(fs.existsSync(applied)).toBe(false);
    expect(fs.readFileSync(request, 'utf8')).toBe('-2');
    first.p.kill('SIGKILL');
    await first.closed;
    fs.writeFileSync(path.join(copy.dir, 'restore'), '');
    second = startKit(copy, {}, false);
    expect(await second.closed, second.log).toBe(75);
    expect(fs.readFileSync(applied, 'utf8')).toBe('3');
    expect(fs.readFileSync(request, 'utf8')).toBe('2');
  } finally {
    for (const runner of [first, second]) {
      runner?.p.kill('SIGTERM');
      await runner?.closed;
    }
  }
});

test('a failed newer Update refresh supersedes an in-flight download (KOB-483)', async () => {
  let update = 1;
  const hub = await fakeHub({ ids: [], update: () => update });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, `let checks = 0;
export async function checkForUpdate() {
  if (++checks > 1) throw Error('release refresh unavailable');
  return { available: true, current: '1', latest: '2', manifest: { version: '2' } };
}
export async function applyUpdate(_cfg, manifest, opts) {
  fs.writeFileSync(KIT_DIR + '/downloading', '');
  while (!fs.existsSync(KIT_DIR + '/ready')) await new Promise((r) => setTimeout(r, 20));
  const commit = opts?.beforeCommit?.() ?? true;
  fs.writeFileSync(KIT_DIR + '/downloaded', '');
  if (!commit) return { superseded: true };
  fs.writeFileSync(KIT_DIR + '/applied', manifest.version);
}`);
  const runner = startKit(copy, {}, false);
  try {
    await until(() => fs.existsSync(path.join(copy.dir, 'downloading')));
    update = 2;
    await until(() => runner.log.includes('release refresh unavailable'));
    fs.writeFileSync(path.join(copy.dir, 'ready'), '');
    await until(() => fs.existsSync(path.join(copy.dir, 'downloaded')));
    expect(fs.existsSync(path.join(copy.dir, 'applied'))).toBe(false);
    expect(fs.readFileSync(path.join(copy.dir, 'kit-request'), 'utf8')).toBe('-2');
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('a failed Update acknowledgement is retried without another press (KOB-483)', async () => {
  const hub = await fakeHub({ ids: [], update: () => 1 });
  const copy = kitCopy(hub.url, () => '');
  const marker = path.join(copy.dir, 'kit-request');
  stubUpdateKit(copy.dir, `export async function checkForUpdate() {
    fs.renameSync(KIT_DIR + '/kit-request', KIT_DIR + '/pending-press');
    fs.mkdirSync(KIT_DIR + '/kit-request');
    setImmediate(() => console.log('first check finished'));
    return { available: false, current: '1' };
  }`);
  const runner = startKit(copy, {}, false);
  try {
    await until(() => fs.existsSync(path.join(copy.dir, 'pending-press')));
    expect(fs.readFileSync(path.join(copy.dir, 'pending-press'), 'utf8')).toBe('-1');
    await until(() => runner.log.includes('first check finished'));
    fs.rmdirSync(marker);
    await until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === '1', 3000);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test.skipIf(process.platform === 'win32')('a restart picks up a durable Update press whose check had not finished (KOB-480)', async () => {
  let update: number | null = 1;
  const hub = await fakeHub({ ids: [], update: () => update });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, String.raw`export async function checkForUpdate() {
  fs.appendFileSync(KIT_DIR + '/checks', 'check\n');
  while (!fs.existsSync(KIT_DIR + '/ready')) await new Promise((r) => setTimeout(r, 20));
  return { available: false, current: '1' };
}`);
  const first = startKit(copy, {}, false);
  let second: typeof first | undefined;
  const request = path.join(copy.dir, 'kit-request');
  const checks = path.join(copy.dir, 'checks');
  try {
    await until(() => fs.existsSync(checks));
    first.p.kill('SIGKILL');
    await first.closed;
    expect(fs.readFileSync(request, 'utf8')).toBe('-1');

    update = null;
    fs.writeFileSync(path.join(copy.dir, 'ready'), '');
    second = startKit(copy, {}, false);
    await until(() => fs.readFileSync(request, 'utf8') === '1');
    expect(fs.readFileSync(checks, 'utf8')).toBe('check\ncheck\n');
  } finally {
    for (const runner of [first, second]) {
      if (!runner) continue;
      runner.p.kill('SIGTERM');
      await runner.closed;
    }
  }
});

test.skipIf(process.platform === 'win32')('a saved Update press runs while an unsent report keeps failing (KOB-480)', async () => {
  const hub = await fakeHub({ ids: [], dropReports: 1000 });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, `export async function checkForUpdate() {
    fs.writeFileSync(KIT_DIR + '/checked', '');
    return { available: false, current: '1' };
  }`);
  const request = path.join(copy.dir, 'kit-request');
  fs.writeFileSync(request, '-1', { mode: 0o600 });
  const dir = path.join(copy.dir, '.agent.json.krnld', 'reports');
  fs.mkdirSync(path.dirname(dir), { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const saved = path.join(dir, 'old.json');
  fs.writeFileSync(saved, JSON.stringify({ id: 'old', url: hub.url, device: 'testbox',
    report: { nonce: 'original', status: 'failed', tail: 'old report' },
  }), { mode: 0o600 });
  const runner = startKit(copy, {}, false);
  try {
    await until(() => fs.readFileSync(request, 'utf8') === '1' && reports(hub.calls).length >= 2
      && hub.calls.filter((c) => c.action === 'runner_poll').length >= 2, 5000);
    expect(fs.existsSync(path.join(copy.dir, 'checked'))).toBe(true);
    expect(fs.existsSync(saved)).toBe(true);
  } finally {
    runner.p.kill('SIGKILL');
    await runner.closed;
  }
});

test('saved report replay retries while polling fails (KOB-480)', async () => {
  const hub = await fakeHub({ ids: [], pollsFail: true, dropReports: 1 });
  const copy = kitCopy(hub.url, () => '');
  const dir = path.join(copy.dir, '.agent.json.krnld', 'reports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const saved = path.join(dir, 'old.json');
  fs.writeFileSync(saved, JSON.stringify({ id: 'old', url: hub.url, device: 'testbox',
    report: { nonce: 'original', status: 'failed', tail: 'old report', retain: true },
  }), { mode: 0o600 });
  const runner = startKit(copy, {}, false);
  try {
    await until(() => !fs.existsSync(saved), 3000);
    expect(reports(hub.calls).map((c) => c.args)).toEqual([
      { id: 'old', nonce: 'original', status: 'failed', tail: 'old report', retain: true },
      { id: 'old', nonce: 'original', status: 'failed', tail: 'old report', retain: true },
    ]);
    expect(hub.calls.filter((c) => c.action === 'runner_poll')).toHaveLength(1);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('an Update press is retried after its request file can be written (KOB-481)', async () => {
  let update: number | null = 1;
  const hub = await fakeHub({ ids: [], update: () => update });
  const copy = kitCopy(hub.url, () => '');
  stubUpdateKit(copy.dir, `export async function checkForUpdate() {
  fs.writeFileSync(KIT_DIR + '/checked', fs.readFileSync(KIT_DIR + '/kit-request', 'utf8'));
  return { available: false, current: '1' };
}`);
  const request = path.join(copy.dir, 'kit-request');
  const checked = path.join(copy.dir, 'checked');
  fs.mkdirSync(request);
  const runner = startKit(copy, {}, false);
  try {
    await until(() => hub.calls.filter((c) => c.action === 'runner_poll').length >= 2);
    expect(fs.existsSync(checked)).toBe(false);
    update = null;
    fs.rmdirSync(request);
    await until(() => fs.existsSync(request) && fs.readFileSync(request, 'utf8') === '1', 3500);
    expect(fs.readFileSync(checked, 'utf8')).toBe('-1');
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test("a claim whose answer is lost is asked again with the same nonce, and the child starts once", async () => {
  // The nonce is on disk before the claim goes out, and the same one is sent again when the answer is lost.
  let nonceOnDisk: string | undefined;
  let r: ReturnType<typeof startRunner> | undefined;
  const hub = await fakeHub({
    dropClaims: 1,
    onClaim: () => {
      if (!nonceOnDisk && r) nonceOnDisk = JSON.parse(fs.readFileSync(path.join(r.dir, 'claims.json'), 'utf8')).nonce;
    },
  });
  r = startRunner(hub.url, (dir) => `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(path.join(dir, 'starts.log'))}, process.env.ATLAS_RUN_ID + '\\n');
setTimeout(() => process.exit(0), 300);
`, { ATLAS_RUNNER_RETRY_MS: '20' });
  const code = await r.closed;
  expect(code, r.log).toBe(0);

  const claims = hub.calls.filter((c) => c.action === 'run_claim');
  expect(claims).toHaveLength(2);
  expect(claims[0].args.nonce).toEqual(expect.any(String));
  expect(claims[1].args).toMatchObject({ id: hub.id, hold: true, nonce: claims[0].args.nonce });
  expect(nonceOnDisk).toBe(claims[0].args.nonce);
  // The child started exactly once, and the claim file is gone once the claim was answered.
  expect(fs.readFileSync(path.join(r.dir, 'starts.log'), 'utf8').trim().split('\n')).toEqual([hub.id]);
  expect(fs.existsSync(path.join(r.dir, 'claims.json'))).toBe(false);
});

test('if an authorising hub issues no token the child keeps the device key', async () => {
  const hub = await fakeHub({ noToken: true });
  const { code, log, env } = await runOnce(hub.url, 300);
  expect(code, log).toBe(0);
  expect(env).toMatchObject({ key: DEVICE_KEY, token: null, run: hub.id });
  const last = hub.calls.filter((c) => c.action === 'run_update').at(-1)!;
  expect(last.args).toMatchObject({ id: hub.id, status: 'done', exit: 0, tail: '' });
});

test("the MCP server in a run speaks with the run's token, never the key on disk, and offers no history", async () => {
  const hub = await fakeHub();
  const dir = tmp();
  const config = path.join(dir, 'agent.json');
  fs.writeFileSync(config, JSON.stringify({ url: hub.url, key: DEVICE_KEY, agent: 'someone@testbox' }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { ...process.env, ATLAS_CONFIG: config, ATLAS_URL: hub.url, ATLAS_AGENT: 'fake@testbox', ATLAS_RUN_ID: hub.id, ATLAS_RUN_TOKEN: 'atlasrun_the-run-token' };
  delete env.ATLAS_KEY;
  const p = spawn(process.execPath, [path.join(AGENT, 'atlas-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (b) => (out += b));
  const send = (m: object) => p.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'checkin', arguments: { doing: 'testing' } } });
  // A session or script written before the rename still says atlas_checkin: it answers, and nothing lists it.
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'atlas_checkin', arguments: { doing: 'testing again' } } });
  for (let i = 0; i < 100 && out.split('\n').filter(Boolean).length < 4; i++) await new Promise((r) => setTimeout(r, 50));
  p.stdin.end();
  await new Promise((r) => p.on('close', r));
  const replies = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: { tools?: { name: string }[]; serverInfo?: object } });
  expect(replies.find((r) => r.id === 1)!.result.serverInfo).toMatchObject({ name: 'krnl-os', title: 'KRNL OS' });
  const listed = replies.find((r) => r.id === 2)!.result.tools!;
  expect(listed.map((t) => t.name).filter((n) => /history/.test(n))).toEqual([]);
  expect(listed.map((t) => t.name)).toContain('checkin');
  expect(JSON.stringify(listed)).not.toMatch(/atlas_|aliases/);
  expect(hub.calls.map(({ at: _at, ...c }) => c)).toEqual([
    { auth: 'Bearer atlasrun_the-run-token', agent: 'fake@testbox', action: 'checkin', args: { doing: 'testing' } },
    { auth: 'Bearer atlasrun_the-run-token', agent: 'fake@testbox', action: 'checkin', args: { doing: 'testing again' } },
  ]);
});

const reports = (calls: Call[]) => calls.filter((c) => c.action === 'run_update' && c.args.status);

async function scopedSigpipe(standIn: boolean) {
  const hub = await fakeHub({ owner: true });
  const copy = kitCopy(hub.url, () => '');
  const config = JSON.parse(fs.readFileSync(copy.config, 'utf8'));
  config.agents.fake.cmd = ['/bin/sh', '-c', 'kill -PIPE $$'];
  fs.writeFileSync(copy.config, JSON.stringify(config));
  let env: Record<string, string> = { ATLAS_RUNNER_SCOPE: '1' };
  if (standIn) {
    const probe = path.join(copy.dir, 'platform.cjs');
    fs.writeFileSync(probe, "Object.defineProperty(process, 'platform', { value: 'linux' });");
    fs.writeFileSync(path.join(copy.dir, 'systemd-run'), [
      '#!/bin/sh', 'while [ "$1" != "--" ]; do shift; done', 'shift', 'exec "$@"', '',
    ].join('\n'), { mode: 0o700 });
    fs.writeFileSync(path.join(copy.dir, 'systemctl'), '#!/bin/sh\nprintf inactive\n', { mode: 0o700 });
    env = { ...env, PATH: `${copy.dir}:${process.env.PATH}`, NODE_OPTIONS: `--require "${probe}"` };
  }
  const runner = startKit(copy, env, true);
  try {
    expect(await runner.closed, runner.log).toBe(0);
    expect(reports(hub.calls)).toHaveLength(1);
    expect(reports(hub.calls)[0].args).toMatchObject({ status: 'failed', tail: expect.stringContaining('killed by SIGPIPE') });
    expect(reports(hub.calls)[0].args).not.toHaveProperty('exit');
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
}

test.skipIf(process.platform === 'win32')('a scoped SIGPIPE uses the target result through a scope stand-in (KOB-396)', () => scopedSigpipe(true));
test.skipIf(!scopes)('a systemd-scoped target killed by SIGPIPE is reported failed (KOB-396)', () => scopedSigpipe(false));

test.skipIf(!scopes)("[systemd] a held run is not let go of while a process it left going lives, even in a new session", async () => {
  const id = `test-${randomUUID()}`;
  const hub = await fakeHub({ id });
  // It outlives the agent by about 1.5 s, inside the 10 s grace, and ends by itself.
  const { dir, code, log } = await runChild(hub.url, leavesBehind(1500, true), { ATLAS_RUNNER_GRACE_MS: '10000' });
  expect(code, log).toBe(0);
  leftPid(dir);
  const doneAt = Number(fs.readFileSync(path.join(dir, 'left.done'), 'utf8'));
  const [ended, letGo, ...more] = reports(hub.calls);
  expect(more).toEqual([]);
  // The run ends when the agent exits, without the release secret; the secret goes only after the process is gone.
  expect(ended.args).toMatchObject({ id, status: 'done', exit: 0 });
  expect(ended.args.release).toBeUndefined();
  expect(ended.at).toBeLessThan(doneAt);
  expect(letGo.args).toMatchObject({ id, status: 'done', release: 'atlasrel_the-release' });
  expect(letGo.at).toBeGreaterThanOrEqual(doneAt);
  expect(log).toContain(`atlas-run-${id}.scope`);
});

test.skipIf(!scopes)('[systemd] what a held run leaves going is killed after the grace, and then the run is let go of', async () => {
  const id = `test-${randomUUID()}`;
  const hub = await fakeHub({ id });
  const { dir, code, log } = await runChild(hub.url, leavesBehind(60_000, true), { ATLAS_RUNNER_GRACE_MS: '300' });
  expect(code, log).toBe(0);
  const pid = leftPid(dir);
  expect(alive(pid)).toBe(false);
  expect(fs.existsSync(path.join(dir, 'left.done'))).toBe(false);
  expect(reports(hub.calls)[0].args.release).toBeUndefined();
  expect(reports(hub.calls).at(-1)!.args).toMatchObject({ id, status: 'done', release: 'atlasrel_the-release' });
});

test('without systemd, a held run stays held when its leader was reaped and its group may still exist (KOB-404)', async () => {
  const hub = await fakeHub();
  const { dir, code, log } = await runChild(hub.url, leavesBehind(60_000, false), { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_GRACE_MS: '300' });
  expect(code, log).toBe(0);
  const pid = leftPid(dir);
  expect(alive(pid)).toBe(true);
  expect(reports(hub.calls)).toHaveLength(1);
  expect(reports(hub.calls)[0].args).toMatchObject({ status: 'done' });
  expect(reports(hub.calls)[0].args.release).toBeUndefined();
  expect(log).toContain('could not verify that every process stopped');
});

test('without systemd, an empty leading group does not release a run (KOB-419)', async () => {
  const hub = await fakeHub();
  const { dir, code, log } = await runChild(hub.url, leavesBehind(60_000, true), { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_GRACE_MS: '300' });
  expect(code, log).toBe(0);
  const pid = leftPid(dir);
  expect(alive(pid)).toBe(true);
  expect(reports(hub.calls)).toHaveLength(1);
  expect(reports(hub.calls)[0].args).toMatchObject({ status: 'done', retain: true });
  expect(reports(hub.calls)[0].args.release).toBeUndefined();
});

test.skipIf(process.platform !== 'darwin')('a macOS cancellation holds a run when a detached job can survive (KOB-404)', async () => {
  let cancelled = false;
  const hub = await fakeHub({ cancelled: () => cancelled });
  const runner = startRunner(hub.url, (dir) => `import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    const job = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    job.unref();
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'left.pid'))}, String(job.pid));
    setTimeout(() => {}, 60000);`, { ATLAS_RUNNER_SCOPE: '0', ATLAS_RUNNER_POLL_MS: '50' }, false);
  try {
    await until(() => fs.existsSync(path.join(runner.dir, 'left.pid')));
    const job = pidOf(runner.dir, 'left.pid');
    cancelled = true;
    await until(() => reports(hub.calls).length > 0);
    expect(reports(hub.calls)[0].args).toMatchObject({ status: 'cancelled', retain: true });
    expect(reports(hub.calls)[0].args.release).toBeUndefined();
    expect(alive(job)).toBe(true);
  } finally {
    runner.p.kill('SIGTERM');
    await runner.closed;
  }
});

test('the runner says it holds its runs when it polls', async () => {
  const hub = await fakeHub();
  await runOnce(hub.url, 50);
  expect(hub.calls.find((c) => c.action === 'runner_poll')!.args).toMatchObject({ sealed: true, authorize: true, device: 'testbox' });
});

test.skipIf(process.platform === 'win32')('a target with a missing interpreter never reports started (KOB-396)', async () => {
  const modes: Record<string, string>[] = [{ ATLAS_RUNNER_SCOPE: '0' }];
  if (scopes) modes.push({});
  for (const env of modes) {
    const hub = await fakeHub();
    const copy = kitCopy(hub.url, () => '');
    const file = path.join(copy.dir, 'unstartable');
    fs.writeFileSync(file, '#!/nonexistent/krnl-test-interpreter\nexit 0\n', { mode: 0o700 });
    const cfg = JSON.parse(fs.readFileSync(copy.config, 'utf8'));
    cfg.agents.fake.cmd = [file];
    fs.writeFileSync(copy.config, JSON.stringify(cfg));
    const runner = startKit(copy, env, true);
    expect(await runner.closed, runner.log).toBe(0);
    expect(runner.log).not.toContain(`started run ${hub.id}`);
    expect(reports(hub.calls)[0]?.args).toMatchObject({ status: 'failed', tail: expect.stringContaining('could not start') });
  }
});

/* The device owner's own runs: the hub gives them no release secret, since they narrow nothing. What
   they start (a dev server the owner asked for) keeps going after they end, and after the runner
   stops; only a cancel, a timeout or the runner stopping while the run is still going stops it all. */

/** An agent that starts a process of its own, in its own scope or group, writes `<run id>.left` with
 *  its pid and exits. A run whose id ends in "busy" writes `<run id>.pid` and stays going instead. */
const startsSomething = (dir: string) => `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const id = process.env.ATLAS_RUN_ID;
const at = (n) => path.join(${JSON.stringify(dir)}, id + '.' + n);
const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
p.unref();
fs.writeFileSync(at('left'), String(p.pid));
fs.writeFileSync(at('pid'), String(process.pid));
setTimeout(() => process.exit(0), id.endsWith('busy') ? 120000 : 300);
`;

/** The agent writes its own pid last, so once it is there both pids are. A file can exist before it has its words. */
const wrotePids = (dir: string, id: string) => {
  const file = path.join(dir, `${id}.pid`);
  return fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== '';
};

/** The pid a run's agent or what it started wrote, kept to be stopped after the test. */
function pidOf(dir: string, file: string) {
  const pid = Number(fs.readFileSync(path.join(dir, file), 'utf8'));
  pids.push(pid);
  return pid;
}

const modes: { name: string; on: boolean; env: Record<string, string> }[] = [
  { name: 'systemd', on: scopes, env: {} },
  { name: 'process group', on: process.platform !== 'win32', env: { ATLAS_RUNNER_SCOPE: '0' } },
];

for (const mode of modes) {
  test.skipIf(!mode.on)(`[${mode.name}] the owner's own run is reported at once, and what it started keeps running`, async () => {
    const id = `test-${randomUUID()}`;
    const hub = await fakeHub({ owner: true, id });
    const t0 = Date.now();
    // A grace long enough that waiting for it would show.
    const { dir, code, log } = await runChild(hub.url, startsSomething, { ...mode.env, ATLAS_RUNNER_GRACE_MS: '30000' });
    expect(code, log).toBe(0);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const left = pidOf(dir, `${id}.left`);
    // One report, the end, with no release secret: nothing was held.
    const { nonce } = hub.calls.find((c) => c.action === 'run_claim')!.args;
    expect(reports(hub.calls).map((c) => c.args)).toEqual([{ id, nonce, status: 'done', exit: 0, tail: '' }]);
    expect(log).toContain('they keep running');
    expect(log).not.toContain('stopping what is left');
    // The runner is gone; what the run started is not (the test stops it).
    expect(alive(left)).toBe(true);
    if (mode.name === 'systemd') expect(isActive(`atlas-run-${id}.scope`)).toBe('active');
  });

  test.skipIf(!mode.on)(`[${mode.name}] when the runner stops, it stops the runs still going, not what finished owner runs left`, async () => {
    const id = `test-${randomUUID()}`;
    const [finished, busy] = [`${id}-done`, `${id}-busy`];
    const hub = await fakeHub({ owner: true, ids: [finished, busy] });
    const r = startRunner(hub.url, startsSomething, mode.env, false);
    await until(() => wrotePids(r.dir, busy) && reports(hub.calls).some((c) => c.args.id === finished));
    const kept = pidOf(r.dir, `${finished}.left`);
    const [busyAgent, busyLeft] = [pidOf(r.dir, `${busy}.pid`), pidOf(r.dir, `${busy}.left`)];
    r.p.kill('SIGTERM');
    expect(await r.closed, r.log).toBe(0);
    expect(r.log).toContain('stopping 1 run(s)');
    // The run still going, and everything it started, is stopped and reported.
    expect(alive(busyAgent)).toBe(false);
    expect(alive(busyLeft)).toBe(false);
    expect(reports(hub.calls).find((c) => c.args.id === busy)!.args).toMatchObject({ status: 'failed', tail: expect.stringContaining('runner stopped') });
    if (mode.name === 'process group') expect(reports(hub.calls).find((c) => c.args.id === busy)!.args)
      .toMatchObject({ retain: true, tail: expect.stringContaining('could not verify that every process stopped') });
    // What the finished run started lives on.
    expect(alive(kept)).toBe(true);
    if (mode.name === 'systemd') {
      expect(isActive(`atlas-run-${finished}.scope`)).toBe('active');
      expect(isActive(`atlas-run-${busy}.scope`)).not.toBe('active');
    }
  });
}

test.skipIf(!scopes)("[systemd] what an owner run started outlives the runner's own service being stopped (as on an update or restart)", async () => {
  const id = `test-${randomUUID()}`;
  const hub = await fakeHub({ owner: true, id });
  const { dir, config, runner } = kitCopy(hub.url, startsSomething);
  // The runner as a user service, as install.sh sets it up: stopping a service kills everything in its cgroup.
  const service = `atlas-runner-test-${randomUUID()}.service`;
  units.push(service);
  const setenv = Object.entries({ HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', ...RUNNER_ENV }).map(([k, v]) => `--setenv=${k}=${v}`);
  const started = spawnSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=${service}`, ...setenv, '--', process.execPath, runner, '--config', config], { encoding: 'utf8', timeout: 15_000 });
  expect(started.status, started.stderr).toBe(0);
  await until(() => wrotePids(dir, id) && reports(hub.calls).length > 0);
  const left = pidOf(dir, `${id}.left`);
  const scope = `atlas-run-${id}.scope`;
  // It is in the run's scope, not in the runner's service.
  expect(fs.readFileSync(`/proc/${left}/cgroup`, 'utf8')).toContain(scope);
  expect(spawnSync('systemctl', ['--user', 'stop', service], { timeout: 30_000 }).status).toBe(0);
  expect(isActive(service)).not.toBe('active');
  expect(alive(left)).toBe(true);
  expect(isActive(scope)).toBe('active');
});
