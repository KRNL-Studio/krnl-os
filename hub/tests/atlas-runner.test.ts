// @vitest-environment node
// The device side of sealed runs (public/agent/atlas-runner.mjs and atlas-mcp.mjs), against a fake
// hub on a local port: what the child is given, the heartbeats for a run that prints nothing, and
// the release secret on the last report. The runner runs for real, with --once, from a temp copy.
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS script
import { KIT_FILES } from '../scripts/kit-sign.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const DEVICE_KEY = 'atlas_device-key-for-the-test-0123456789';
const tempDirs: string[] = [];
const servers: http.Server[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-runner-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Call = { auth: string; agent?: string; action: string; args: Record<string, unknown> };

/** A hub that hands out one run, and answers its claim as a sealing hub does (or, with `old`, as one from before). */
async function fakeHub({ old = false } = {}) {
  const calls: Call[] = [];
  let handed = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}') as { agent?: string; action: string; args?: Record<string, unknown> };
      calls.push({ auth: req.headers.authorization ?? '', agent: b.agent, action: b.action, args: b.args ?? {} });
      let result: unknown = {};
      if (b.action === 'runner_poll') {
        result = { runs: handed ? [] : [{ id: 'run1', agent: 'fake@testbox', prompt: 'hello' }], cancelled: [], update: null };
        handed = true;
      } else if (b.action === 'run_claim') result = old ? { won: true } : { won: true, token: 'atlasrun_the-run-token', release: 'atlasrel_the-release' };
      else if (b.action === 'run_update') result = { status: 'running' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

/** Run the kit's runner once against `url`, with an agent that records its environment and then
 *  says nothing for `quietMs`. */
async function runOnce(url: string, quietMs: number) {
  const dir = tmp();
  for (const f of KIT_FILES as string[]) fs.copyFileSync(path.join(AGENT, f), path.join(dir, f));
  const out = path.join(dir, 'child-env.json');
  const child = path.join(dir, 'child.mjs');
  fs.writeFileSync(child, `import fs from 'node:fs';
const e = process.env;
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ key: e.ATLAS_KEY ?? null, token: e.ATLAS_RUN_TOKEN ?? null, run: e.ATLAS_RUN_ID, agent: e.ATLAS_AGENT }));
setTimeout(() => process.exit(0), ${quietMs});
`);
  const config = path.join(dir, 'agent.json');
  fs.writeFileSync(config, JSON.stringify({ url, key: DEVICE_KEY, device: 'testbox', agents: { fake: { cmd: [process.execPath, child] } }, dirs: { default: dir } }), { mode: 0o600 });
  const p = spawn(process.execPath, [path.join(dir, 'atlas-runner.mjs'), '--once', '--config', config], {
    // A device key in the runner's own environment must not reach a sealed run's child either.
    env: { ...process.env, HOME: dir, ATLAS_KEY: DEVICE_KEY, ATLAS_RUNNER_TAIL_MS: '40', ATLAS_RUNNER_BEAT_MS: '150' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  p.stdout.on('data', (b) => (log += b));
  p.stderr.on('data', (b) => (log += b));
  const code = await new Promise<number | null>((r) => p.on('close', r));
  return { code, log, env: JSON.parse(fs.readFileSync(out, 'utf8')) as { key: string | null; token: string | null; run: string; agent: string } };
}

test('a sealed run gets its token, not the device key; a quiet run gets heartbeats; the last report lets go', async () => {
  const hub = await fakeHub();
  const { code, log, env } = await runOnce(hub.url, 1200);
  expect(code, log).toBe(0);
  expect(env).toEqual({ key: null, token: 'atlasrun_the-run-token', run: 'run1', agent: 'fake@testbox' });

  // Everything the runner itself sends goes with the device key.
  expect(hub.calls.every((c) => c.auth === `Bearer ${DEVICE_KEY}`)).toBe(true);
  expect(hub.calls.find((c) => c.action === 'run_claim')!.args).toMatchObject({ id: 'run1', device: 'testbox', hold: true });
  const updates = hub.calls.filter((c) => c.action === 'run_update');
  // The child printed nothing, so every update but the last is a bare heartbeat, several of them.
  const beats = updates.slice(0, -1);
  expect(beats.length).toBeGreaterThanOrEqual(3);
  for (const b of beats) expect(b.args).toEqual({ id: 'run1' });
  expect(updates.at(-1)!.args).toEqual({ id: 'run1', status: 'done', exit: 0, tail: '', release: 'atlasrel_the-release' });
});

test('from a hub that issues no token, the child keeps the device key, and the kit works as before', async () => {
  const hub = await fakeHub({ old: true });
  const { code, log, env } = await runOnce(hub.url, 300);
  expect(code, log).toBe(0);
  expect(env).toMatchObject({ key: DEVICE_KEY, token: null, run: 'run1' });
  const last = hub.calls.filter((c) => c.action === 'run_update').at(-1)!;
  expect(last.args).toEqual({ id: 'run1', status: 'done', exit: 0, tail: '' });
});

test("the MCP server in a run speaks with the run's token, never the key on disk, and offers no history", async () => {
  const hub = await fakeHub();
  const dir = tmp();
  const config = path.join(dir, 'agent.json');
  fs.writeFileSync(config, JSON.stringify({ url: hub.url, key: DEVICE_KEY, agent: 'someone@testbox' }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { ...process.env, ATLAS_CONFIG: config, ATLAS_URL: hub.url, ATLAS_AGENT: 'fake@testbox', ATLAS_RUN_ID: 'run1', ATLAS_RUN_TOKEN: 'atlasrun_the-run-token' };
  delete env.ATLAS_KEY;
  const p = spawn(process.execPath, [path.join(AGENT, 'atlas-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (b) => (out += b));
  const send = (m: object) => p.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'atlas_checkin', arguments: { doing: 'testing' } } });
  for (let i = 0; i < 100 && out.split('\n').filter(Boolean).length < 3; i++) await new Promise((r) => setTimeout(r, 50));
  p.stdin.end();
  await new Promise((r) => p.on('close', r));
  const replies = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: { tools?: { name: string }[] } });
  expect(replies.find((r) => r.id === 2)!.result.tools!.map((t) => t.name).filter((n) => /history/.test(n))).toEqual([]);
  expect(hub.calls).toEqual([{ auth: 'Bearer atlasrun_the-run-token', agent: 'fake@testbox', action: 'checkin', args: { doing: 'testing' } }]);
});
