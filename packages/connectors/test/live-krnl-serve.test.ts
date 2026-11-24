// krnl-serve ↔ @krnl/connectors, end to end.
//
// - "contract parity" always runs: the stand-in (helpers/mock-krnl.ts, in its burn-tracker@v1
//   mode) must answer as krnl-serve's /api/agent does (krnl/crates/krnl-api/src/functions/
//   agent_api), and the full scenario must pass against it.
// - "live krnl-serve" runs only with KRNL_SERVE_BIN pointing at a built krnl-serve
//   (`cargo build -p krnl-api --bin krnl-serve`): it starts one on a temporary database and a free
//   loopback port, signs in, makes a workspace, a Finance project and a workspace key, runs the same
//   scenario, then checks that no canary secret reached its database or its logs.
//
//   KRNL_SERVE_BIN=/path/to/target/debug/krnl-serve npx vitest run test/live-krnl-serve.test.ts

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KrnlClient, KrnlError } from '../src/runtime/krnl-client.js';
import { Redactor } from '../src/runtime/redact.js';
import { KrnlSinks, alertRef, checkPostAck, checkRowsAck, parseSchema, resolveBindings, SYNC_KEY } from '../src/runtime/sinks.js';
import { StateStore } from '../src/runtime/state.js';
import { CANARIES, runBurnScenario, type Backend, type ScenarioResult } from './helpers/burn-scenario.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { tempDir } from './helpers/setup.js';

const BIN = process.env.KRNL_SERVE_BIN;
const silent = { log: () => {} };

/** What every backend must make of the scenario. */
function expectScenario(r: ScenarioResult) {
  expect(r.errors).toEqual([]);
  const [one, two, three] = r.snapshots;
  // Three replays change nothing: not a row, not an alert.
  expect(two).toEqual(one);
  expect(three).toEqual(one);
  // 8 days × 2 products + the day-9 spike from GitHub, and the Vercel receipt from Gmail.
  expect(one!.expenses).toBe(18);
  // GitHub November and October, and the webhook's cloud account.
  expect(one!.metered).toBe(3);
  expect(one!.subscriptions).toBe(1);
  // The spike and the cap, once each. No renewal: the Vercel receipt moved "Renews on" to Dec 3.
  expect(one!.alerts).toEqual(['spike:github:acme:2026-11-09', 'cap:github:acme:2026-11:100'].map(alertRef).sort());
  // The person's columns survived every write; the connectors' columns were added beside them.
  expect(r.meteredGithub).toMatchObject({ 'Hard cap': 5000, Owner: 'rohit', 'MTD spend': 7140 });
  expect(r.vercel).toMatchObject({ Owner: 'rohit', Amount: 20, Currency: 'USD' });
  expect(JSON.stringify(r.vercel['Last charged'])).toContain('2026-11-03');
  expect(JSON.stringify(r.vercel['Renews on'])).toContain('2026-12-03');
  expect(r.columns.expenses).toEqual(expect.arrayContaining(['Item', SYNC_KEY, 'Provider', 'Amount', 'Date']));
  expect(r.columns.subscriptions).toEqual(expect.arrayContaining(['Service', SYNC_KEY, 'Last charged']));
  expect(r.columns.metered).toEqual(expect.arrayContaining(['Name', SYNC_KEY, 'MTD spend', 'Hard cap']));
  // Nothing the sidecar sent krnl-serve, nor anything it logged, carries a secret.
  const sent = r.bodies.join('\n') + r.logs.join('\n');
  for (const c of Object.values(CANARIES)) expect(sent).not.toContain(c);
  expect(r.bodies.some((b) => b.includes('dedupe_key'))).toBe(false);
}

// ---------------------------------------------------------------------------------------------
/**
 * The /api/agent contract the sinks rely on, as krnl-serve answers it. Run against the stand-in
 * always, and against a real krnl-serve (a fresh workspace for each case) with KRNL_SERVE_BIN.
 */
function contractCases(fresh: () => Promise<Backend & { close(): Promise<void> }>) {
  let backend: Backend & { close(): Promise<void> };
  let client: KrnlClient;
  beforeEach(async () => {
    backend = await fresh();
    client = new KrnlClient({ url: backend.url, workspaceKey: backend.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {} });
  }, 90_000);
  afterEach(() => backend.close(), 30_000);

  it('template_install: Expenses ("Item") and Subscriptions ("Service") with typed properties and refs, no Metered; again, installed false', async () => {
    const first = await client.call<{ installed: boolean; databases: Array<{ ref: string; id: string; name: string; properties: Array<{ id: string; name: string; type: string }> }> }>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    expect(first.installed).toBe(true);
    expect(first.databases.map((d) => [d.ref, d.name])).toEqual([
      ['db_burn_expenses', 'Expenses'],
      ['db_burn_subscriptions', 'Subscriptions'],
    ]);
    expect(first.databases[0]!.properties.map((p) => [p.name, p.type])).toEqual([
      ['Item', 'title'],
      ['Vendor', 'text'],
      ['Category', 'select'],
      ['Date', 'date'],
      ['Amount', 'number'],
      ['Recurring', 'checkbox'],
    ]);
    expect(first.databases[1]!.properties.map((p) => p.name)).toEqual(['Service', 'Status', 'Owner', 'Renews on', 'Monthly cost']);
    expect((await client.call<{ installed: boolean }>('template_install', { template: 'burn-tracker@v1', project: 'Finance' })).installed).toBe(false);
    await expect(client.call('template_install', { template: 'burn-tracker@v1', project: 'Nowhere' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('db_schema / db_property_add / db_rows_add / db_query / db_rows_update shapes and error codes', async () => {
    const { databases } = await client.call<{ databases: Array<{ id: string }> }>('template_install', { template: 'burn-tracker@v1', project: 'Finance' });
    const ex = databases[0]!.id;
    const schema = parseSchema(await client.call('db_schema', { database: ex }));
    expect(schema.title).toBe('Item');
    await expect(client.call('db_schema', { database: 'nope' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // An unknown property is refused, whole: krnl-serve never drops a column silently.
    await expect(client.call('db_rows_add', { database: ex, rows: [{ [SYNC_KEY]: 'k1' }], key_property: SYNC_KEY })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('No property') });
    expect(await client.call('db_property_add', { database: ex, property: { name: SYNC_KEY, type: 'text' } })).toMatchObject({ name: SYNC_KEY, type: 'text', id: expect.any(String) });
    await expect(client.call('db_property_add', { database: ex, property: { name: SYNC_KEY, type: 'text' } })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('Invalid or duplicate property') });
    const add = (item: string) => client.call('db_rows_add', { database: ex, rows: [{ [SYNC_KEY]: 'k1', Item: item, Date: '2026-11-02', Amount: 13 }], key_property: SYNC_KEY });
    expect(checkRowsAck(await add('X'), 1)).toEqual({ added: 1, updated: 0 });
    expect(checkRowsAck(await add('Y'), 1)).toEqual({ added: 0, updated: 1 });
    const q = await client.call<{ rows: Array<{ id: string; values: Record<string, unknown> }>; cursor: string | null; total: number }>('db_query', { database: ex, limit: 200 });
    expect(q).toMatchObject({ cursor: null, total: 1 });
    // Every property by name, unset ones null; a date as { start }.
    expect(q.rows[0]!.values).toEqual({ Item: 'Y', Vendor: null, Category: null, Date: { start: '2026-11-02' }, Amount: 13, Recurring: null, [SYNC_KEY]: 'k1' });
    expect(await client.call('db_rows_update', { database: ex, edits: [{ id: q.rows[0]!.id, values: { Item: 'Z' } }] })).toMatchObject({ updated: 1, cursor: null, totalMatched: 1 });
    // A well-formed id of a row that is not there (one character changed).
    const id = q.rows[0]!.id;
    const gone = id.slice(0, -1) + (id.endsWith('z') ? 'y' : 'z');
    await expect(client.call('db_rows_update', { database: ex, edits: [{ id: gone, values: { Item: 'Z' } }] })).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('post takes no dedupe_key and needs an existing channel; channel_add, messages, checkin, bad keys', async () => {
    await expect(client.call('post', { channel: 'burn-alerts', project: 'Finance', text: 'x', dedupe_key: 'a' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('does not take "dedupe_key"') });
    await expect(client.call('post', { channel: 'burn-alerts', project: 'Finance', text: 'x' })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('No channel #burn-alerts here') });
    expect(await client.call('channel_add', { project: 'Finance', name: 'burn-alerts' })).toMatchObject({ name: 'burn-alerts', project: 'Finance' });
    await expect(client.call('channel_add', { project: 'Finance', name: 'burn-alerts' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    const posted = await client.call('post', { channel: 'burn-alerts', project: 'Finance', kind: 'status', text: 'hi `alert 0123456789abcdef`' });
    expect(checkPostAck(posted)).toEqual({ id: expect.any(String), deduped: false });
    expect(posted).toEqual({ id: expect.any(String), thread: expect.any(String) });
    const listed = await client.call<Array<Record<string, unknown>>>('messages', { project: 'Finance', limit: 5 });
    expect(listed).toEqual([expect.objectContaining({ id: (posted as { id: string }).id, by: 'Connectors', kind: 'status', text: 'hi `alert 0123456789abcdef`', where: 'Finance #burn-alerts' })]);
    expect(await client.call('checkin', { doing: 'x' })).toMatchObject({ you: 'Connectors' });
    const bad = new KrnlClient({ url: backend.url, workspaceKey: 'atlas_bad', redactor: new Redactor() });
    await expect(bad.call('checkin', {})).rejects.toMatchObject({ code: 'unauthorized', status: 401, message: expect.stringContaining('That key is not valid') });
    await expect(client.call('no_such_action', {})).rejects.toBeInstanceOf(KrnlError);
  });
}

describe('contract parity: the stand-in answers as krnl-serve does', () => {
  contractCases(async () => {
    const m = await startMockKrnl({ template: 'burn-tracker@v1' });
    return { url: m.url, workspaceKey: m.workspaceKey, close: () => m.close() };
  });

  let krnl: MockKrnl;
  let client: KrnlClient;
  beforeEach(async () => {
    krnl = await startMockKrnl({ template: 'burn-tracker@v1' });
    client = new KrnlClient({ url: krnl.url, workspaceKey: krnl.workspaceKey, redactor: new Redactor(), sleep: async () => {} });
  });
  afterEach(() => krnl.close());

  it('the sinks square a fresh template: Metered made once, columns added, Name is the title, #burn-alerts made', async () => {
    const t = tempDir();
    const state = new StateStore({ dataDir: t.dir, workspaceId: 'ws_parity', redactor: new Redactor() });
    try {
      const b = await resolveBindings(client, { project: 'Finance' });
      expect(Object.keys(b).sort()).toEqual(['expenses', 'metered', 'subscriptions']);
      expect(krnl.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
      // Bound again (a restart): the Metered database is found by name, never made twice.
      expect(await resolveBindings(client, { project: 'Finance' })).toEqual(b);
      expect(krnl.calls.filter((c) => c.action === 'db_create')).toHaveLength(1);
      const sinks = new KrnlSinks(client, b, state, { project: 'Finance', logger: silent as never });
      await sinks.upsert('expenses', [{ key: 'led:x:1', Name: 'GitHub · 2026-11-01', Date: '2026-11-01', Provider: 'GitHub', Amount: 170, Owner: 'not mine' }]);
      const [row] = krnl.rows('expenses');
      expect(row!.values).toEqual({ [SYNC_KEY]: 'led:x:1', Item: 'GitHub · 2026-11-01', Date: { start: '2026-11-01' }, Provider: 'GitHub', Amount: 170 });
      expect((await sinks.query('expenses'))[0]).toMatchObject({ Name: 'GitHub · 2026-11-01', Item: 'GitHub · 2026-11-01' });
      expect(await sinks.emitAlert({ key: 'k1', title: 'T', body: 'B', severity: 'info' }, new Date())).toEqual({ created: true });
      expect(krnl.channels.has('Finance/#burn-alerts')).toBe(true);
    } finally {
      state.close();
      t.cleanup();
    }
  });

  it('runs the whole scenario against a fresh burn-tracker@v1 workspace', async () => {
    const t = tempDir();
    try {
      expectScenario(await runBurnScenario({ url: krnl.url, workspaceKey: krnl.workspaceKey }, t.dir));
    } finally {
      t.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------------------------
interface LiveServer extends Backend {
  dir: string;
  child: ChildProcess;
  stderr: () => string;
  stop(): Promise<void>;
}

async function startKrnlServe(bin: string): Promise<LiveServer> {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-live-'));
  const child = spawn(bin, ['--db', join(dir, 'krnl.db'), '--key-hex', randomBytes(32).toString('hex'), '--port', '0', '--name', 'Live Test', '--email', 'live@example.test'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RUST_LOG: 'info', NO_COLOR: '1' },
  });
  let err = '';
  child.stderr!.on('data', (c) => (err += c));
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };
  const info = await new Promise<{ url: string; token: string }>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`krnl-serve did not listen in time:\n${err.slice(-2000)}`)), 60_000);
    child.stdout!.on('data', (c) => {
      out += c;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`krnl-serve printed something other than its address: ${line}`));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`krnl-serve exited (${code}) before it listened:\n${err.slice(-2000)}`));
    });
  }).catch(async (e) => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  });
  // The launch token signs in the one person; a workspace, a project and a workspace key follow.
  const rpc = async <T>(kind: 'query' | 'mutation', path: string, args: Record<string, unknown>): Promise<T> => {
    const res = await fetch(`${info.url}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` }, body: JSON.stringify({ calls: [{ kind, path, args }] }) });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    const r = ((await res.json()) as { results: Array<{ status: string; value?: unknown; errorMessage?: string }> }).results[0]!;
    if (r.status !== 'success') throw new Error(`${path}: ${JSON.stringify(r).slice(0, 300)}`);
    return r.value as T;
  };
  await rpc('mutation', 'users:ensure', { name: 'Live Test', email: 'live@example.test' });
  const workspaceId = await rpc<string>('mutation', 'workspaces:create', { name: 'Live Studio' });
  await rpc('mutation', 'projects:create', { workspaceId, name: 'Finance' });
  const { key } = await rpc<{ key: string }>('mutation', 'keys:create', { workspaceId, label: 'Connectors live test' });
  return { url: info.url, workspaceKey: key, dir, child, stderr: () => err, stop };
}

describe.skipIf(!BIN)(`live krnl-serve${BIN ? '' : ' (skipped: set KRNL_SERVE_BIN to a built krnl-serve to run it)'}`, { timeout: 120_000 }, () => {
  let server: LiveServer;
  beforeAll(async () => {
    if (!existsSync(BIN!)) throw new Error(`KRNL_SERVE_BIN does not exist: ${BIN}`);
    server = await startKrnlServe(BIN!);
  }, 90_000);
  afterAll(async () => {
    if (!server) return;
    await server.stop();
    rmSync(server.dir, { recursive: true, force: true });
  }, 30_000);

  describe('answers the contract the stand-in mirrors', () => {
    // A krnl-serve of its own for each case (one account may make only 3 workspaces).
    contractCases(async () => {
      const own = await startKrnlServe(BIN!);
      return {
        url: own.url,
        workspaceKey: own.workspaceKey,
        close: async () => {
          await own.stop();
          rmSync(own.dir, { recursive: true, force: true });
        },
      };
    });
  });

  it('refuses dedupe_key, unknown databases and bad keys', async () => {
    const client = new KrnlClient({ url: server.url, workspaceKey: server.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {} });
    expect(await client.call('checkin', { doing: 'contract check' })).toMatchObject({ you: 'Connectors' });
    await expect(client.call('post', { channel: 'general', project: 'Finance', text: 'x', dedupe_key: 'a' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('dedupe_key') });
    await expect(client.call('db_schema', { database: 'nope' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const bad = new KrnlClient({ url: server.url, workspaceKey: 'atlas_not_a_key', redactor: new Redactor() });
    await expect(bad.call('checkin', {})).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
  }, 60_000);

  it('syncs GitHub, a webhook, burn alerts and Gmail into a fresh workspace; three replays change nothing; no secret reaches krnl-serve', async () => {
    const t = tempDir();
    try {
      const r = await runBurnScenario({ url: server.url, workspaceKey: server.workspaceKey }, t.dir);
      expectScenario(r);
    } finally {
      t.cleanup();
    }
    // The database (and its WAL) and krnl-serve's own log hold no canary — in any common encoding.
    await server.stop();
    const files = readdirSync(server.dir).map((f) => readFileSync(join(server.dir, f)));
    const haystacks = [...files.map((b) => b.toString('latin1')), server.stderr()];
    for (const c of Object.values(CANARIES)) {
      for (const needle of [c, Buffer.from(c).toString('base64'), Buffer.from(c).toString('hex'), encodeURIComponent(c)]) {
        for (const h of haystacks) expect(h.includes(needle)).toBe(false);
      }
    }
  }, 180_000);
});
