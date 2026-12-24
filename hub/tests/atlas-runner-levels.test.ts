// @vitest-environment node
// How far a run reaches on the device (KOB-11, public/agent/atlas-runner.mjs and atlas-mcp.mjs). A chat run gets only the
// KRNL OS tools, in an empty folder of its own; an edit run works only inside the projects folder, or in a folder of its
// own when there is none; the old {"default": "~"} is no projects folder; --projects sets one. The runner runs for real
// with --once, from a temp copy of the kit, against a fake hub, with fake `claude` and `codex` CLIs on its PATH.
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS script
import { mergedTools } from '../public/agent/atlas-tools.mjs';
import { KIT_FILES } from '../scripts/kit-sign.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const DEVICE_KEY = 'atlas_device-key-for-the-test-0123456789';
const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Call = { action: string; args: Record<string, any> };

/** A hub with one run for `agent`, claimed at `level` (none: a hub from before levels), asking for `cwd` if given. */
async function fakeHub(agent: string | null, level?: 'chat' | 'edit', cwd?: string) {
  const calls: Call[] = [];
  const id = `levels-${randomUUID()}`;
  let claimed = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}') as { action: string; args?: Record<string, unknown> };
      calls.push({ action: b.action, args: b.args ?? {} });
      let result: unknown = {};
      if (b.action === 'runner_poll') result = { runs: claimed || !agent ? [] : [{ id, agent, prompt: 'Tidy the notes', ...(cwd ? { cwd } : {}) }], cancelled: [], update: null };
      else if (b.action === 'run_claim') {
        claimed = true;
        result = { won: true, token: 'atlasrun_the-run-token', ...(level ? { level } : {}) };
      } else if (b.action === 'run_update' && b.args?.launch === true) result = { launched: true };
      else if (b.action === 'run_update') result = { status: 'running' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, id };
}

// A fake CLI: it records its arguments, directory and level, and what its directory held when it started.
const FAKE = `
const fs = require('fs');
const path = require('path');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: path.basename(process.argv[1]), args: process.argv.slice(2), cwd: process.cwd(), level: process.env.ATLAS_RUN_LEVEL, held: fs.readdirSync('.') }) + '\\n');
console.log('ok');
`;

/** A temp home with the kit, fake CLIs on PATH, and a config with the claude and codex presets, an agent with a
 *  command line of its own (`mine`), and `dirs` (by default, a projects folder `work`). */
function device(dirs?: (d: { dir: string; work: string }) => Record<string, string>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-levels-')));
  tempDirs.push(dir);
  const kit = path.join(dir, '.atlas');
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  for (const d of [kit, bin, work]) fs.mkdirSync(d);
  for (const f of KIT_FILES as string[]) fs.copyFileSync(path.join(AGENT, f), path.join(kit, f));
  for (const cli of ['claude', 'codex', 'mine']) fs.writeFileSync(path.join(bin, cli), `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  const config = path.join(kit, 'agent.json');
  const agents = { claude: { preset: 'claude' }, codex: { preset: 'codex' }, mine: { cmd: [path.join(bin, 'mine'), '{prompt}'] } };
  fs.writeFileSync(config, JSON.stringify({ url: 'http://127.0.0.1:9', key: DEVICE_KEY, device: 'testbox', agents, dirs: dirs ? dirs({ dir, work }) : { default: work } }), { mode: 0o600 });
  return { dir, kit, bin, work, config, log: path.join(dir, 'cli.log') };
}

const inherited = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ATLAS_KEY'].includes(name)));

/** Run the runner on `d` with `args` (once against `url`, by default). */
async function runner(d: ReturnType<typeof device>, args: string[]) {
  const p = spawn(process.execPath, [path.join(d.kit, 'atlas-runner.mjs'), ...args, '--config', d.config], {
    env: { ...inherited(), HOME: d.dir, USERPROFILE: d.dir, PATH: `${d.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: d.log, ATLAS_RUNNER_TAIL_MS: '40', ATLAS_RUNNER_IDLE_MS: '200' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  p.stdout.on('data', (b) => (log += b));
  p.stderr.on('data', (b) => (log += b));
  const code = await new Promise<number | null>((r) => p.on('close', r));
  const runs = fs.existsSync(d.log) ? fs.readFileSync(d.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { cli: string; args: string[]; cwd: string; level: string; held: string[] }) : [];
  return { code, log, runs };
}

async function runOnce(d: ReturnType<typeof device>, url: string) {
  const config = JSON.parse(fs.readFileSync(d.config, 'utf8'));
  fs.writeFileSync(d.config, JSON.stringify({ ...config, url }), { mode: 0o600 });
  return runner(d, ['--once']);
}

const lastReport = (calls: Call[]) => calls.filter((c) => c.action === 'run_update' && c.args.status).at(-1)!.args;

test('a chat run has only the KRNL OS tools, in an empty folder of its own, whatever folder it asks for', async () => {
  for (const [agent, cli] of [['claude@testbox', 'claude'], ['codex@testbox', 'codex']] as const) {
    const d = device();
    fs.writeFileSync(path.join(d.work, 'secret.txt'), 'the owner’s');
    const hub = await fakeHub(agent, 'chat', d.work);
    const { code, log, runs } = await runOnce(d, hub.url);
    expect(code, log).toBe(0);
    expect(runs).toHaveLength(1);
    const own = path.join(d.kit, 'runs', hub.id);
    expect(runs[0]).toMatchObject({ cli, cwd: own, level: 'chat', held: [] });
    expect(fs.statSync(own).mode & 0o777).toBe(0o700);
    if (cli === 'claude') {
      expect(runs[0].args.slice(runs[0].args.indexOf('--tools'), runs[0].args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
      expect(runs[0].args).toContain('--restricted');
      expect(runs[0].args).not.toContain('--settings');
    } else {
      expect(runs[0].args).toEqual(expect.arrayContaining(['read-only', '--ignore-user-config', 'features.shell_tool=false']));
    }
    expect(lastReport(hub.calls)).toMatchObject({ status: 'done', exit: 0 });
    expect(hub.calls.find((c) => c.action === 'run_claim')!.args).toMatchObject({ levels: true });
  }
});

test('a claim that does not say how far the run reaches is a chat run', async () => {
  const d = device();
  const hub = await fakeHub('claude@testbox');
  const { runs } = await runOnce(d, hub.url);
  expect(runs[0]).toMatchObject({ level: 'chat', cwd: path.join(d.kit, 'runs', hub.id) });
  expect(runs[0].args).toContain('--restricted');
});

test('an agent with a command line of its own takes no chat run', async () => {
  const d = device();
  const hub = await fakeHub('mine@testbox', 'chat');
  const { runs } = await runOnce(d, hub.url);
  expect(runs).toEqual([]);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'failed', tail: expect.stringContaining('a command line of its own') });
});

test('an edit run works only inside the projects folder', async () => {
  const d = device();
  fs.mkdirSync(path.join(d.work, 'vale'));
  fs.symlinkSync(d.dir, path.join(d.work, 'out'));
  for (const cwd of [d.dir, path.join(d.work, '..'), path.join(d.work, 'out'), '/']) {
    fs.rmSync(d.log, { force: true });
    const hub = await fakeHub('claude@testbox', 'edit', cwd);
    const { runs } = await runOnce(d, hub.url);
    expect(runs, cwd).toEqual([]);
    expect(lastReport(hub.calls).tail, cwd).toMatch(/not inside any dirs entry/);
  }
  const hub = await fakeHub('claude@testbox', 'edit', path.join(d.work, 'vale'));
  const { runs } = await runOnce(d, hub.url);
  expect(runs[0]).toMatchObject({ cwd: path.join(d.work, 'vale'), level: 'edit' });
  expect(runs[0].args).toContain('--settings');
  expect(runs[0].args).not.toContain('--restricted');
});

test('the whole home folder an older setup gave is no projects folder: edit runs work in a folder of their own, and the hub is told', async () => {
  const d = device(() => ({ default: '~' }));
  const hub = await fakeHub('claude@testbox', 'edit');
  const { log, runs } = await runOnce(d, hub.url);
  expect(runs[0]).toMatchObject({ cwd: path.join(d.kit, 'runs', hub.id), level: 'edit', held: [] });
  expect(runs[0].args).toContain('--settings');
  expect(hub.calls.find((c) => c.action === 'runner_poll')!.args).toMatchObject({ levels: true, projects: false });
  expect(log).toMatch(/no projects folder.*--projects <folder>/);

  const set = device();
  const other = await fakeHub(null);
  await runOnce(set, other.url);
  expect(other.calls.find((c) => c.action === 'runner_poll')!.args).toMatchObject({ levels: true, projects: true });
});

test('--projects sets the folder edit runs work in, and never the whole home folder, a drive or the kit’s own folder', async () => {
  const d = device(() => ({ default: '~' }));
  const config = () => JSON.parse(fs.readFileSync(d.config, 'utf8')) as { dirs: Record<string, string>; key: string };
  for (const [folder, why] of [['~', /not your whole home folder/], ['/', /not your whole home folder or drive/], [d.kit, /holds this device's key/], [path.join(d.dir, 'nowhere'), /Make the folder first/]] as const) {
    const r = await runner(d, ['--projects', folder]);
    expect(r.code, folder).not.toBe(0);
    expect(r.log, folder).toMatch(why);
    expect(config().dirs).toEqual({ default: '~' });
  }
  const r = await runner(d, ['--projects', '~/work']);
  expect(r.code, r.log).toBe(0);
  expect(config()).toMatchObject({ dirs: { default: d.work }, key: DEVICE_KEY });
  expect(fs.statSync(d.config).mode & 0o777).toBe(0o600);

  // A runner already going reads it at its next run.
  const hub = await fakeHub('claude@testbox', 'edit');
  const { runs } = await runOnce(d, hub.url);
  expect(runs[0]).toMatchObject({ cwd: d.work, level: 'edit' });
});

test('owned run folders unused for a week are removed when the runner starts', async () => {
  const d = device();
  const runs = path.join(d.kit, 'runs');
  for (const name of ['old', 'recent']) fs.mkdirSync(path.join(runs, name, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(runs, 'old', 'deep', 'notes.md'), 'x');
  const state = path.join(d.kit, '.agent.json.krnld');
  fs.mkdirSync(state, { mode: 0o700 });
  const owned = Object.fromEntries(['old', 'recent'].map((name) => {
    const { dev, ino } = fs.statSync(path.join(runs, name));
    return [name, [dev, ino]];
  }));
  fs.writeFileSync(path.join(state, 'scratch.json'), JSON.stringify(owned), { mode: 0o600 });
  const week = Date.now() / 1000 - 8 * 86_400;
  fs.utimesSync(path.join(runs, 'old'), week, week);
  const hub = await fakeHub(null);
  await runOnce(d, hub.url);
  expect(fs.readdirSync(runs)).toEqual(['recent']);
});

type Listed = { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } };

/** What the kit's MCP server lets a run at `level` do (unset: a runner that did not say): each tool it lists, and each
 * one behind a merged tool. */
function listedTools(level?: string) {
  const env: NodeJS.ProcessEnv = { ...inherited(), ATLAS_URL: 'http://127.0.0.1:9', ATLAS_RUN_ID: 'run-1', ATLAS_RUN_TOKEN: 'atlasrun_the-run-token', ATLAS_CONFIG: path.join(os.tmpdir(), 'none.json') };
  if (level) env.ATLAS_RUN_LEVEL = level;
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_image', arguments: { id: 'b', path: '/etc/hostname' } } },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n';
  // Closing stdin asks the server to finish its queue before it exits.
  const r = spawnSync(process.execPath, [path.join(AGENT, 'atlas-mcp.mjs')], { env, input, encoding: 'utf8', timeout: 10_000 });
  expect(r.status, r.error?.message ?? r.stderr).toBe(0);
  const replies = r.stdout.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: { tools?: Listed[]; content?: { text: string }[] } });
  const behind = (tool: Listed) => {
    const merged = mergedTools().find((m) => m.name === tool.name);
    if (!merged) return [tool.name];
    const listed = tool.inputSchema.properties[merged.arg].enum!;
    return merged.ops.filter((o) => listed.includes(o.op)).map((o) => o.tool);
  };
  return { names: replies.find((x) => x.id === 1)!.result.tools!.flatMap(behind), call: replies.find((x) => x.id === 2)!.result.content![0].text };
}

test('in a run that is not an edit run, the MCP server offers no tool that reads the device’s files', () => {
  for (const level of ['chat', undefined]) {
    const { names, call } = listedTools(level);
    expect(names).toContain('doc_read');
    expect(names.filter((n) => ['board_image', 'db_row_file', 'delete_forever', 'delete_message'].includes(n) || n.includes('history'))).toEqual([]);
    expect(call).toBe('Error: Unknown tool: board_image');
  }
  const edit = listedTools('edit').names;
  expect(edit).toEqual(expect.arrayContaining(['board_image', 'db_row_file']));
  expect(edit.filter((n) => n.includes('history') || n === 'delete_forever')).toEqual([]);
});
