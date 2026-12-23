// Regression tests for the Round 2 re-review of the sidecar. Each block names its finding.

import { spawn } from 'node:child_process';
import { createServer, globalAgent as httpGlobalAgent, type Server } from 'node:http';
import { globalAgent as httpsGlobalAgent } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineConnector, type RawRequest } from '../src/sdk.js';
import { main, safeErrorMessage, type CliIO } from '../src/cli.js';
import { builtinConnectors, type ConnectorFactory } from '../src/connectors/index.js';
import { genericHandler, parseWebhooksConfig, vercelSpendHandler, type GenericEndpoint, type VercelEndpoint } from '../src/connectors/webhooks.js';
import { createEgressFetch, directAgents, guardedLookup, pinnedFetch } from '../src/runtime/egress.js';
import { InsecurePathError, withFileLock } from '../src/runtime/fs-secure.js';
import { BodyTooLargeError } from '../src/runtime/http-body.js';
import { KrnlClient, KrnlError } from '../src/runtime/krnl-client.js';
import { Redactor } from '../src/runtime/redact.js';
import { Sidecar } from '../src/runtime/sidecar.js';
import { AckError, checkRowsAck, ownedPropertyIds, SchemaError } from '../src/runtime/sinks.js';
import { EVENT_LEASE_MS, SCHEMA_VERSION, StateStore } from '../src/runtime/state.js';
import { Vault } from '../src/runtime/vault.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, item, keyProvider, ManualClock, MASTER_HEX, openSidecar, seedVault, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await krnl.close();
  tmp.cleanup();
});

const T0 = '2026-11-20T10:00:00Z';
const wsDir = () => join(tmp.dir, 'connectors', 'ws_test');
const redactor = new Redactor();
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const custom = (...cs: Array<ReturnType<typeof defineConnector<any>>>): ConnectorFactory[] => [...builtinConnectors, ...cs.map((c) => ({ id: c.id, create: () => c }))];
const state = () => new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
const stateBytes = () =>
  readdirSync(wsDir())
    .filter((f) => f.startsWith('state.db'))
    .map((f) => readFileSync(join(wsDir(), f)).toString('latin1'))
    .join('\n');

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A fetch to the mock krnl-serve that hangs (until aborted) for the given actions. */
const hangingKrnlFetch = (actions: string[]): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body ?? '{}')).action;
    if (!actions.includes(action)) return fetch(input, init);
    return new Promise<Response>((_, reject) => {
      const s = init?.signal;
      if (s?.aborted) return reject(s.reason);
      s?.addEventListener('abort', () => reject(s.reason), { once: true });
    });
  }) as typeof fetch;

const VERCEL_SECRET = 'whsec_round_two_tests_0001';
const vercelConnectors = { webhooks: { config: { endpoints: [{ id: 'v', preset: 'vercel-spend', usdToInrRate: 1, currency: 'USD' }] } } };

// The Round 1 (unversioned) and Round 2 (user_version 2) state.db schemas, verbatim.
const ROUND1_SCHEMA = `
CREATE TABLE cursors (connector TEXT NOT NULL, stream TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (connector, stream, key));
CREATE TABLE stream_runs (connector TEXT NOT NULL, stream TEXT NOT NULL, last_success_at TEXT, last_attempt_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT, PRIMARY KEY (connector, stream));
CREATE TABLE webhook_events (endpoint_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at TEXT NOT NULL, processed_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, payload_json TEXT NOT NULL, UNIQUE (endpoint_id, event_id));
CREATE TABLE alerts_posted (alert_key TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL);
`;
const ROUND2_SCHEMA = `
CREATE TABLE cursors (connector TEXT NOT NULL, stream TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (connector, stream, key));
CREATE TABLE stream_runs (connector TEXT NOT NULL, stream TEXT NOT NULL, last_success_at TEXT, last_attempt_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT, PRIMARY KEY (connector, stream));
CREATE TABLE webhook_events (endpoint_id TEXT NOT NULL, event_key TEXT NOT NULL, received_at TEXT NOT NULL, processed_at TEXT, failed_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT, payload_json TEXT NOT NULL, UNIQUE (endpoint_id, event_key));
CREATE INDEX webhook_events_due ON webhook_events (processed_at, failed_at, next_retry_at);
CREATE TABLE alerts_posted (alert_hash TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL);
PRAGMA user_version = 2;
`;

function fixture(schema: string): DatabaseSync {
  mkdirSync(wsDir(), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(wsDir(), 'state.db'));
  db.exec(schema);
  return db;
}

// ---------------------------------------------------------------------------------------------
describe('#1 upgrading state.db keeps acknowledged webhook work', () => {
  it('migrates a Round 1 file in place: the pending delivery is kept, deduped, and still processed', async () => {
    const db = fixture(ROUND1_SCHEMA);
    const ins = db.prepare('INSERT INTO webhook_events (endpoint_id, event_id, received_at, processed_at, attempts, payload_json) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('v', 'hdr:dlv_pending', '2026-11-20T09:00:00.000Z', null, 1, JSON.stringify({ type: 'budget.reached', payload: { currentSpend: 12, budgetAmount: 100, teamId: 'team_r1' } }));
    ins.run('v', 'hdr:dlv_done', '2026-11-19T09:00:00.000Z', '2026-11-19T09:00:01.000Z', 1, '{}');
    db.prepare('INSERT INTO cursors VALUES (?, ?, ?, ?, ?)').run('github', 'billing', 'default', JSON.stringify({ syncedAt: '2026-11-19T00:00:00.000Z' }), '2026-11-19T00:00:00.000Z');
    db.prepare('INSERT INTO cursors VALUES (?, ?, ?, ?, ?)').run('webhooks', 'webhook:v', 'last:metered:vercel:team_r1:2026-11', JSON.stringify('2026-11-19T09:00:00.000Z'), '2026-11-19T09:00:00.000Z');
    db.prepare('INSERT INTO alerts_posted VALUES (?, ?, ?)').run('cap:total:2026-11:80', 'msg_1', '2026-11-19T00:00:00.000Z');
    db.close();

    const s = state();
    expect(s.countEvents()).toBe(2);
    expect(s.eventCounts()).toEqual({ pending: 1, failed: 0, processed: 1 });
    expect(s.spoolEvent('v', 'hdr:dlv_pending', {}, new Date(T0))).toBe(false); // dedupe survives (hashed)
    expect(s.getCursor('github', 'billing', 'default')).toEqual({ syncedAt: '2026-11-19T00:00:00.000Z' });
    expect(s.getCursor('webhooks', 'webhook', 'last:metered:vercel:team_r1:2026-11')).toBe('2026-11-19T09:00:00.000Z');
    expect(s.alertPosted('cap:total:2026-11:80')).toBe(true);
    s.close();
    expect(stateBytes()).not.toContain('hdr:dlv_pending'); // event ids and alert keys are hashes now
    expect(stateBytes()).not.toContain('cap:total:2026-11:80');

    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': VERCEL_SECRET });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: vercelConnectors });
    await sidecar.drainEvents();
    expect(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values['MTD spend']])).toEqual([['metered:vercel:team_r1:2026-11', 12]]);
    expect(sidecar.state.eventCounts()).toEqual({ pending: 0, failed: 0, processed: 2 });
    await sidecar.close();
  });

  it('adds the claim columns to a Round 2 file without losing a failed delivery, and refuses a newer file', () => {
    const db = fixture(ROUND2_SCHEMA);
    db.prepare('INSERT INTO webhook_events (endpoint_id, event_key, received_at, failed_at, attempts, payload_json) VALUES (?, ?, ?, ?, ?, ?)').run(
      'v',
      'a'.repeat(64),
      '2026-11-20T09:00:00.000Z',
      '2026-11-20T09:30:00.000Z',
      10,
      '{}',
    );
    db.close();
    const s = state();
    expect(s.eventCounts()).toEqual({ pending: 0, failed: 1, processed: 0 });
    expect(s.replayFailedEvents()).toBe(1);
    const ev = s.dueEvents(new Date(T0))[0]!;
    expect(s.claimEvent(ev.rowid, 'w1', new Date(T0))).not.toBeNull();
    s.close();
    const v = new DatabaseSync(join(wsDir(), 'state.db'));
    expect((v.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    v.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    v.close();
    expect(() => state()).toThrow('newer version');
    const after = new DatabaseSync(join(wsDir(), 'state.db'));
    expect((after.prepare('SELECT COUNT(*) AS n FROM webhook_events').get() as { n: number }).n).toBe(1);
    after.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#2 a write acknowledgement must say how many it updated', () => {
  it('rejects an acknowledgement without `updated`, and keeps the cursor', async () => {
    expect(() => checkRowsAck({ ids: ['a', 'b'], added: 2 }, 2)).toThrow(AckError);
    expect(() => checkRowsAck({ ids: ['a', 'b'], added: 1, updated: -1 }, 2)).toThrow(AckError);
    expect(() => checkRowsAck({ ids: ['a', 'b'], added: 1, updated: 1.5 }, 2)).toThrow(AckError);
    expect(checkRowsAck({ ids: ['a', 'b'], added: 2, updated: 0 }, 2)).toEqual({ added: 2, updated: 0 });

    krnl.intercept = (action, args) => (action === 'db_rows_add' ? { status: 200, body: { result: { ids: (args.rows as unknown[]).map((_, i) => `r${i}`), added: 1 } } } : undefined);
    const c = defineConnector<{}>({
      id: 'writer',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: { s: { every: '1h', sync: async (ctx) => (await ctx.rows('metered').upsert([{ key: 'k1', 'MTD spend': 1 }]), ctx.cursor.set({ moved: true })) } },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { writer: {} }, registry: custom(c) });
    const r = await sidecar.runStream('writer', 's');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('impossible count');
    expect(sidecar.state.getCursor('writer', 's', 'default')).toBeUndefined();
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#3 response values never reach state.db verbatim', () => {
  it('keeps only plain, secret-free message ids', () => {
    const canary = 'ghp_canary_message_id_0001';
    const r = new Redactor();
    r.add(canary);
    const s = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: r });
    s.recordAlert('k1', `msg_${canary}`, new Date(T0));
    s.recordAlert('k2', 'msg_12', new Date(T0));
    s.recordAlert('k3', '<img src=x onerror=alert(1)>', new Date(T0));
    s.recordAlert('k4', 'm'.repeat(500), new Date(T0));
    expect([s.alertMessageId('k1'), s.alertMessageId('k2'), s.alertMessageId('k3'), s.alertMessageId('k4')]).toEqual([null, 'msg_12', null, null]);
    expect(s.alertPosted('k1')).toBe(true);
    s.close();
    expect(stateBytes()).not.toContain(canary);
    expect(stateBytes()).not.toContain('onerror');
  });

  it('turns malformed GitHub JSON into a fixed error that quotes nothing', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_round2_tests_token_00000' });
    const gh = fakeGithub();
    gh.override = () => new Response('{"usageItems": [UPSTREAM_LEAK_TEXT', { status: 200, headers: { 'content-type': 'application/json' } });
    const logs: string[] = [];
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock: new ManualClock(T0),
      connectors: { github: { config: { owner: 'acme', usdToInrRate: 85 } } },
      egressFetch: gh.fetch,
      logs,
    });
    const r = await sidecar.runStream('github', 'billing');
    expect(r.error).toMatch(/was not valid JSON$/);
    for (const text of [r.error!, logs.join('\n'), JSON.stringify(sidecar.status())]) expect(text).not.toContain('UPSTREAM_LEAK');
    await sidecar.close();
    expect(stateBytes()).not.toContain('UPSTREAM_LEAK');
  });
});

// ---------------------------------------------------------------------------------------------
describe('#4 one delivery, one worker: atomic claims', () => {
  it('claims atomically, recovers an expired claim, and never lets a slow worker clobber a finished event', () => {
    const a = state();
    const b = state();
    const t0 = new Date(T0);
    a.spoolEvent('e', 'evt-1', { n: 1 }, t0);
    const ev = a.dueEvents(t0)[0]!;
    expect(a.claimEvent(ev.rowid, 'A', t0)).not.toBeNull();
    expect(b.claimEvent(ev.rowid, 'B', t0)).toBeNull();
    expect(b.dueEvents(t0)).toEqual([]);

    const later = new Date(t0.getTime() + EVENT_LEASE_MS + 1);
    expect(b.dueEvents(later)).toHaveLength(1); // A's claim expired (as if A crashed)
    expect(b.claimEvent(ev.rowid, 'B', later)).not.toBeNull();
    expect(b.markEventProcessed(ev.rowid, 'B', later)).toBe(true);
    expect(a.recordEventFailure(ev.rowid, 'A', 'late failure', later, later, 10)).toBeNull();
    expect(a.markEventProcessed(ev.rowid, 'A', later)).toBe(false);
    expect(a.eventCounts()).toEqual({ pending: 0, failed: 0, processed: 1 });
    expect(a.failedEvents()).toEqual([]);
    a.close();
    b.close();
  });

  it('runs a delivery once when the daemon and `events replay` drain the same spool', async () => {
    let calls = 0;
    const gate = deferred();
    const c = defineConnector<{}>({
      id: 'hooky',
      secrets: [],
      hosts: [],
      config: () => ({}),
      webhooks: {
        h: {
          verify: async () => true,
          eventId: () => 'x',
          handle: async () => {
            calls++;
            await gate.promise;
          },
        },
      },
    });
    const clock = new ManualClock(T0);
    const daemon = (await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { hooky: {} }, registry: custom(c) })).sidecar;
    const cli = (await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { hooky: {} }, registry: custom(c) })).sidecar;
    daemon.state.spoolEvent('h', 'evt-1', {}, clock.now());
    const running = daemon.drainEvents();
    await until(() => calls === 1);
    await cli.drainEvents();
    expect(calls).toBe(1);
    gate.resolve();
    await running;
    await cli.drainEvents();
    expect(calls).toBe(1);
    expect(cli.state.eventCounts()).toEqual({ pending: 0, failed: 0, processed: 1 });
    await daemon.close();
    await cli.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#5 egress: direct agents, and body-bearing redirects', () => {
  it('connects through its own direct agents, never the global (proxy-aware) ones', async () => {
    expect(directAgents.https).not.toBe(httpsGlobalAgent);
    expect(directAgents.http).not.toBe(httpGlobalAgent);
    expect((directAgents.https as unknown as { options: { lookup: unknown } }).options.lookup).toBe(guardedLookup);
    expect((directAgents.http as unknown as { options: { lookup: unknown } }).options.lookup).toBe(guardedLookup);

    // A proxy in the environment never sees the request, and the guarded lookup still refuses loopback.
    let proxied = 0;
    const proxy = createServer((_q, s) => (proxied++, s.end('proxied')));
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const env = { ...process.env };
    process.env.HTTP_PROXY = process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    process.env.NO_PROXY = '';
    try {
      await expect(pinnedFetch('http://localhost:9/')).rejects.toMatchObject({ code: 'EBLOCKED' });
    } finally {
      process.env = env;
      await new Promise<void>((r) => proxy.close(() => r()));
    }
    expect(proxied).toBe(0);
  });

  it('refuses a cross-origin 301/302/303 of a request that carried a body', async () => {
    const seen: string[] = [];
    for (const status of [301, 302, 303]) {
      const f = createEgressFetch({
        hosts: ['a.example', 'b.example'],
        redactor,
        resolve: publicDns,
        fetchImpl: (async (u: string | URL) => (seen.push(String(u)), new Response(null, { status, headers: { location: 'https://b.example/x' } }))) as typeof fetch,
      });
      await expect(f('https://a.example/submit', { method: 'POST', body: 'payload' }), String(status)).rejects.toThrow('Refusing a redirect');
    }
    expect(seen.every((u) => u.startsWith('https://a.example'))).toBe(true);
    // Same origin, a 303 after a POST is still followed as a GET without the body.
    const hops: Array<{ method: string; body: unknown }> = [];
    const same = createEgressFetch({
      hosts: ['a.example'],
      redactor,
      resolve: publicDns,
      fetchImpl: (async (u: string | URL, init: RequestInit) => {
        hops.push({ method: String(init.method), body: init.body });
        return new URL(String(u)).pathname === '/submit' ? new Response(null, { status: 303, headers: { location: '/done' } }) : new Response('ok');
      }) as typeof fetch,
    });
    expect(await (await same('https://a.example/submit', { method: 'POST', body: 'payload' })).text()).toBe('ok');
    expect(hops).toEqual([
      { method: 'POST', body: 'payload' },
      { method: 'GET', body: undefined },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#6 egress buffers each body inside its attempt; cancels are bounded', () => {
  const never = () => new Promise<never>(() => {});
  it('retries a stalled or truncated body instead of handing it to the caller', async () => {
    const replies = [
      () => new Response(new ReadableStream({ pull: never, cancel: never })), // stalls, and its cancel hangs
      () => new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"par')), c.error(new Error('socket hang up'))) })),
      () => new Response('{"whole":true}'),
    ];
    let n = 0;
    const f = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, timeoutMs: 50, sleep: async () => {}, fetchImpl: (async () => replies[n++]!()) as typeof fetch });
    const res = await f('https://a.example/');
    expect(n).toBe(3);
    expect(await res.json()).toEqual({ whole: true });

    let m = 0;
    const once = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, timeoutMs: 50, maxRetries: 0, fetchImpl: (async () => (m++, replies[0]!())) as typeof fetch });
    await expect(once('https://a.example/')).rejects.toThrow('timed out');
    expect(m).toBe(1);
    // An oversized body is not retried.
    let k = 0;
    const big = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, maxResponseBytes: 10, fetchImpl: (async () => (k++, new Response('x'.repeat(100)))) as typeof fetch });
    await expect(big('https://a.example/')).rejects.toThrow(BodyTooLargeError);
    expect(k).toBe(1);
  });

  it('never hangs on a body whose cancel never settles (redirects, retries, krnl-serve redirects)', async () => {
    const stuck = () => new ReadableStream({ cancel: never });
    const replies = [new Response(stuck(), { status: 302, headers: { location: '/next' } }), new Response(stuck(), { status: 503 }), new Response('fine')];
    const f = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, sleep: async () => {}, fetchImpl: (async () => replies.shift()!) as typeof fetch });
    const t = Date.now();
    expect(await (await f('https://a.example/')).text()).toBe('fine');
    expect(Date.now() - t).toBeLessThan(4000);

    const client = new KrnlClient({
      url: 'https://os.krnl.test',
      workspaceKey: 'wk_round2_key_00001',
      redactor: new Redactor(),
      fetchImpl: (async () => new Response(stuck(), { status: 302, headers: { location: 'https://elsewhere.test/' } })) as typeof fetch,
    });
    await expect(client.call('checkin', {})).rejects.toBeInstanceOf(KrnlError);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#7 webhook ordering per row, and the Vercel payload', () => {
  const vercel = parseWebhooksConfig({ endpoints: [{ id: 'v', preset: 'vercel-spend', usdToInrRate: 1, currency: 'USD' }] }).endpoints[0] as VercelEndpoint;
  const req = (body: string, headers: Record<string, string> = {}): RawRequest => ({ method: 'POST', path: '/hooks/v', headers, rawBody: Buffer.from(body), receivedAt: new Date(T0) });

  it("identifies a Vercel delivery by its signed body id, unless a delivery header says otherwise", () => {
    const h = vercelSpendHandler(vercel);
    const body = JSON.stringify({ id: 'evt_abc123', type: 'budget.reached', createdAt: Date.parse(T0), payload: { currentSpend: 1 } });
    expect(h.eventId(req(body))).toBe('id:evt_abc123');
    expect(h.eventId(req(body, { 'webhook-id': 'dlv_9' }))).toBe('hdr:dlv_9');
    expect(h.eventId(req('{"payload":{}}'))).toMatch(/^body:2026-11:[0-9a-f]{64}$/);
    expect(h.eventId(req('not json'))).toMatch(/^body:/);
  });

  it('orders by Vercel createdAt, and keeps budget scopes of one team in rows of their own', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': VERCEL_SECRET });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: vercelConnectors });
    const at = (iso: string) => Date.parse(iso);
    // The newer event arrives first; the older one (createdAt earlier) arrives later and must not win.
    sidecar.state.spoolEvent('v', 'id:e2', { id: 'e2', createdAt: at('2026-11-20T09:00:00Z'), payload: { teamId: 't', budgetId: 'bdg_a', currentSpend: 80 } }, clock.now());
    sidecar.state.spoolEvent('v', 'id:e1', { id: 'e1', createdAt: at('2026-11-20T08:00:00Z'), payload: { teamId: 't', budgetId: 'bdg_a', currentSpend: 50 } }, clock.now());
    sidecar.state.spoolEvent('v', 'id:e3', { id: 'e3', createdAt: at('2026-11-20T08:30:00Z'), payload: { teamId: 't', budgetId: 'bdg_b', currentSpend: 5 } }, clock.now());
    await sidecar.drainEvents();
    const rows = Object.fromEntries(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values['MTD spend']]));
    expect(rows).toEqual({ 'metered:vercel:t-bdg_a:2026-11': 80, 'metered:vercel:t-bdg_b:2026-11': 5 });
    await sidecar.close();
  });

  it('orders two endpoints that feed the same row against each other', async () => {
    const endpoints = ['g1', 'g2'].map((id) => ({ id, preset: 'generic', signatureHeader: 'x-sig', rate: 1, currency: 'USD', provider: 'Cloud', account: 'main', paths: { mtd: 'mtd', timestamp: 'at' } }));
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/g1': VERCEL_SECRET, 'webhooks/g2': VERCEL_SECRET });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { webhooks: { config: { endpoints } } } });
    sidecar.state.spoolEvent('g1', 'id:new', { mtd: 90, at: '2026-11-20T09:00:00Z' }, clock.now());
    sidecar.state.spoolEvent('g2', 'id:old', { mtd: 40, at: '2026-11-20T07:00:00Z' }, clock.now());
    await sidecar.drainEvents();
    expect(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values['MTD spend']])).toEqual([['metered:cloud:main:2026-11', 90]]);
    expect(sidecar.state.eventCounts().processed).toBe(2);
    await sidecar.close();
    // The generic handler is unchanged for a single endpoint.
    expect(genericHandler(parseWebhooksConfig({ endpoints: [endpoints[0]] }).endpoints[0] as GenericEndpoint).eventId(req('{}'))).toMatch(/^body:/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#8 shutdown stops network waits and never commits an aborted run', () => {
  it('does not commit a run whose body ignored the abort', async () => {
    const gate = deferred();
    let started = false;
    const c = defineConnector<{}>({
      id: 'stubborn',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        s: {
          every: '1h',
          sync: async (ctx) => {
            ctx.cursor.set({ moved: true });
            started = true;
            await gate.promise; // ignores ctx.signal
          },
        },
      },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { stubborn: {} }, registry: custom(c) });
    const run = sidecar.runStream('stubborn', 's');
    await until(() => started);
    const closing = sidecar.close();
    gate.resolve();
    expect((await run).ok).toBe(false);
    await closing;
    const s = state();
    expect(s.getCursor('stubborn', 's', 'default')).toBeUndefined();
    expect(s.getRun('stubborn', 's').lastSuccessAt).toBeNull();
    s.close();
  });

  it('aborts template binding and check-ins at shutdown instead of waiting out the network', async () => {
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { 'burn-alerts': {} }, krnlFetch: hangingKrnlFetch(['template_install']) });
    const run = sidecar.runStream('burn-alerts', 'daily');
    await new Promise((r) => setTimeout(r, 20));
    let t = Date.now();
    await sidecar.close();
    expect(Date.now() - t).toBeLessThan(1000);
    expect((await run).ok).toBe(false);

    const other = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: {}, krnlFetch: hangingKrnlFetch(['checkin']), workspaceId: 'ws_two' });
    const sync = other.sidecar.syncOnce();
    await new Promise((r) => setTimeout(r, 20));
    t = Date.now();
    await other.sidecar.close();
    await sync;
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it('closes the vault and state.db when `run` fails to start', async () => {
    const env = { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' };
    const io = (stdin = ''): CliIO => ({ stdin: Readable.from([Buffer.from(stdin)]), stdout: { write: () => true }, stderr: { write: () => true }, env: { ...env }, untilStopped: async () => {} });
    const busy = createServer();
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', () => r()));
    const port = (busy.address() as AddressInfo).port;
    const cfgFile = join(tmp.dir, 'run.json');
    writeFileSync(cfgFile, JSON.stringify({ webhook: { port }, admin: { port: 0 } }));
    expect(await main(['link', '--url', krnl.url, '--config', cfgFile], io(krnl.workspaceKey))).toBe(0);
    const close = vi.spyOn(Sidecar.prototype, 'close');
    expect(await main(['run'], io())).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
    await new Promise<void>((r) => busy.close(() => r()));
  });
});

// ---------------------------------------------------------------------------------------------
describe('#9 an incomplete binding is never cached', () => {
  it('fails the run, backs off, and binds again once the template answers in full', async () => {
    let partial = true;
    // A partial template, nothing to find by name, and a create that answers without an id.
    krnl.intercept = (action) =>
      !partial
        ? undefined
        : action === 'template_install'
          ? { status: 200, body: { result: { databases: { expenses: 'db_expenses', metered: 'db_metered' } } } }
          : action === 'db_list'
            ? { status: 200, body: { result: [] } }
            : action === 'db_create'
              ? { status: 200, body: { result: {} } }
              : undefined;
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { 'burn-alerts': {} } });
    const r = await sidecar.runStream('burn-alerts', 'daily');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no database for: subscriptions');
    expect(sidecar.state.getRun('burn-alerts', 'daily').nextRetryAt).not.toBeNull();
    partial = false;
    expect((await sidecar.runStream('burn-alerts', 'daily')).ok).toBe(true);
    expect(krnl.calls.filter((c) => c.action === 'template_install')).toHaveLength(2);
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#10 github: a charge written by a failed run is still corrected', () => {
  it('ledger acked, summary failed, charge removed before the retry: the retry writes 0', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_round2_tests_token_00000' });
    const gh = fakeGithub({ '2026-11': [item('2026-11-05', 'actions', 10)] });
    let failSummary = true;
    const novemberSummary = (args: Record<string, unknown>) => args.database === 'db_metered' && String((args.rows as Record<string, unknown>[])[0]?.prop_sync_key).endsWith('2026-11');
    krnl.intercept = (action, args) => (action === 'db_rows_add' && novemberSummary(args) && failSummary ? { status: 400, body: { error: { code: 'invalid', message: 'nope' } } } : undefined);
    const clock = new ManualClock('2026-11-20T00:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { github: { config: { owner: 'acme', usdToInrRate: 85 } } }, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(false);
    expect(krnl.rows('expenses').map((r) => r.values.Amount)).toEqual([850]); // the ledger write was acked

    failSummary = false;
    gh.usage.set('2026-11', []); // GitHub dropped the charge before the retry
    clock.advance(3600_000);
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(Object.fromEntries(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount]))).toEqual({ 'led:github:acme:2026-11-05:actions': 0 });
    expect(sidecar.state.getCursor('github', 'billing', 'pending-charged')).toEqual({});
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#11 the vault lock is an OS lock; every directory on the path is checked', () => {
  it('never evicts a live holder, however long it holds the lock, and is released when the holder dies', async () => {
    const lock = join(tmp.dir, 'held.lock.db');
    await withFileLock(lock, () => {}); // creates it, private
    const holder = spawn(
      process.execPath,
      [
        '--no-warnings',
        '--input-type=module',
        '-e',
        "import { DatabaseSync } from 'node:sqlite'; const d = new DatabaseSync(process.argv[1]); d.exec('BEGIN EXCLUSIVE'); console.log('locked'); setInterval(() => {}, 1000);",
        lock,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((r) => holder.stdout!.on('data', (d) => String(d).includes('locked') && r()));
    try {
      await expect(withFileLock(lock, () => 'stolen', { timeoutMs: 400 })).rejects.toThrow('Timed out');
    } finally {
      holder.kill('SIGKILL');
      await new Promise((r) => holder.on('exit', r));
    }
    const t = Date.now();
    expect(await withFileLock(lock, () => 'mine', { timeoutMs: 2000 })).toBe('mine');
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it('serializes concurrent writers in one process', async () => {
    const lock = join(tmp.dir, 'inproc.lock.db');
    let inside = 0;
    let overlap = false;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLock(lock, async () => {
          overlap ||= ++inside > 1;
          await new Promise((r) => setTimeout(r, 3));
          inside--;
        }),
      ),
    );
    expect(overlap).toBe(false);
  });

  it('refuses a symlink anywhere below the data directory, and a symlinked lock file', async () => {
    mkdirSync(join(tmp.dir, 'elsewhere'));
    symlinkSync(join(tmp.dir, 'elsewhere'), join(tmp.dir, 'connectors'));
    await expect(Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() })).rejects.toThrow(InsecurePathError);
    expect(() => state()).toThrow(InsecurePathError);
    expect(readdirSync(join(tmp.dir, 'elsewhere'))).toEqual([]); // nothing was created through the link

    const lockTarget = join(tmp.dir, 'target.db');
    writeFileSync(lockTarget, '');
    const link = join(tmp.dir, 'linked.lock.db');
    symlinkSync(lockTarget, link);
    await expect(withFileLock(link, () => 1)).rejects.toThrow(InsecurePathError);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#12 user-owned column protection fails closed and refreshes', () => {
  const writer = (cols: Record<string, unknown>) =>
    defineConnector<{}>({
      id: 'writer',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: { s: { every: '1h', sync: async (ctx) => void (await ctx.rows('metered').upsert([{ key: 'k1', ...(cols as Record<string, number>) }])) } },
    });

  it('refuses to write when db_schema fails or answers nonsense', async () => {
    expect(() => ownedPropertyIds({})).toThrow(SchemaError);
    expect(() => ownedPropertyIds({ properties: [{ name: 'Owner' }] })).toThrow(SchemaError);
    expect([...ownedPropertyIds({ properties: [{ id: 'p1', name: ' owner ' }, { id: 'p2', name: 'MTD spend' }] })]).toEqual(['p1']);
    for (const reply of [{ status: 500, body: { error: { code: 'internal', message: 'down' } } }, { status: 200, body: { result: { properties: 'nope' } } }]) {
      krnl.intercept = (action) => (action === 'db_schema' ? reply : undefined);
      krnl.calls.length = 0;
      const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { writer: {} }, registry: custom(writer({ 'MTD spend': 1 })) });
      const r = await sidecar.runStream('writer', 's');
      expect(r.ok).toBe(false);
      expect(r.error).toContain('schema could not be read');
      expect(krnl.calls.some((c) => c.action === 'db_rows_add')).toBe(false);
      await sidecar.close();
    }
  });

  it('reads the schema again after 60s, and after a failed write', async () => {
    // The schema lists every column the stand-in has that is written (MTD spend): one it left out would be added,
    // found there already, and — still missing from a schema read again — fail the write closed (Round 3 P1-2).
    let capId = 'p_cap_v1';
    krnl.intercept = (action) => (action === 'db_schema' ? { status: 200, body: { result: { properties: [{ id: 'prop_sync_key', name: 'Sync key' }, { id: 'prop_mtd_spend', name: 'MTD spend' }, { id: capId, name: 'Hard cap' }] } } } : undefined);
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { writer: {} }, registry: custom(writer({ p_cap_v2: 1, 'MTD spend': 2 })) });
    // Columns are sent by property id where known: named here as the database calls them.
    const nameOf = (k: string) => krnl.databases.get('db_metered')!.properties.find((p) => p.id === k)?.name ?? k;
    const sent = () => krnl.calls.filter((c) => c.action === 'db_rows_add').map((c) => Object.keys((c.args.rows as Record<string, unknown>[])[0]!).map(nameOf).sort());
    const schemaReads = () => krnl.calls.filter((c) => c.action === 'db_schema').length;
    expect((await sidecar.runStream('writer', 's')).ok).toBe(true);
    capId = 'p_cap_v2'; // the column was recreated: a new property id
    clock.advance(30_000);
    expect((await sidecar.runStream('writer', 's')).ok).toBe(true);
    expect(schemaReads()).toBe(1);
    clock.advance(31_000);
    expect((await sidecar.runStream('writer', 's')).ok).toBe(true);
    expect(schemaReads()).toBe(2);
    expect(sent()).toEqual([
      ['MTD spend', 'Sync key', 'p_cap_v2'],
      ['MTD spend', 'Sync key', 'p_cap_v2'],
      ['MTD spend', 'Sync key'],
    ]);

    const fail = krnl.intercept;
    krnl.intercept = (action, args) => (action === 'db_rows_add' ? { status: 400, body: { error: { code: 'invalid', message: 'unknown property' } } } : fail!(action, args));
    expect((await sidecar.runStream('writer', 's')).ok).toBe(false);
    krnl.intercept = fail;
    expect((await sidecar.runStream('writer', 's')).ok).toBe(true);
    expect(schemaReads()).toBe(3);
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#13 the admin guard sees every header', () => {
  const raw = (port: number, lines: string[]) =>
    new Promise<string>((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => s.end([...lines, '', ''].join('\r\n')));
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('end', () => resolve(out.split('\r\n')[0]!));
      s.on('error', reject);
    });

  it('answers 431 to a padded request instead of dropping the headers past a limit', async () => {
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: {}, adminToken: 't'.repeat(40) });
    const server: Server = sidecar.adminServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const pad = (n: number) => Array.from({ length: n }, (_, i) => `X-Pad-${i}: 1`);
    const base = ['GET /admin/status HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Connection: close'];
    expect(await raw(port, base)).toMatch(/^HTTP\/1\.1 200/);
    expect(await raw(port, [...base, 'Origin: https://evil.example'])).toMatch(/^HTTP\/1\.1 403/);
    expect(await raw(port, [...base, ...pad(120), 'Origin: https://evil.example'])).toMatch(/^HTTP\/1\.1 431/);
    expect(await raw(port, [...base, ...pad(120), 'X-Forwarded-For: 203.0.113.9'])).toMatch(/^HTTP\/1\.1 431/);
    expect(await raw(port, [...base, ...pad(70)])).toMatch(/^HTTP\/1\.1 431/);
    expect(await raw(port, [...base, ...pad(40), 'X-Forwarded-For: 203.0.113.9'])).toMatch(/^HTTP\/1\.1 403/);
    await new Promise<void>((r) => server.close(() => r()));
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#14 the CLI never echoes paths or values from its arguments', () => {
  const run = async (argv: string[], stdin = '') => {
    const err: string[] = [];
    const io: CliIO = {
      stdin: Readable.from([Buffer.from(stdin)]),
      stdout: { write: () => true },
      stderr: { write: (s: string) => err.push(s) },
      env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' },
    };
    const code = await main(argv, io);
    return { code, errors: err.join('') };
  };

  it('reports file errors with a fixed sentence and an error code', async () => {
    const missing = await run(['link', '--url', 'https://os.krnl.test', '--config', join(tmp.dir, 'leaky_path_segment', 'x.json')], 'wk_key_value_000001');
    expect(missing.code).toBe(2);
    expect(missing.errors).toContain('Failed to read the --config file (ENOENT)');
    expect(missing.errors).not.toContain('leaky_path_segment');

    const bad = join(tmp.dir, 'bad.json');
    writeFileSync(bad, '{"krnlUrl": "https://x", leaky_json_value_123 }');
    const invalid = await run(['link', '--url', 'https://os.krnl.test', '--config', bad], 'wk_key_value_000001');
    expect(invalid.errors).toContain('The --config file is not valid JSON');
    expect(invalid.errors).not.toContain('leaky_json_value_123');

    const notLinked = await run(['status', '--workspace', 'ws_leaky_workspace_value']);
    expect(notLinked.code).toBe(1);
    expect(notLinked.errors).toContain('This workspace is not linked');
    expect(notLinked.errors).not.toContain('ws_leaky_workspace_value');

    // A symlink below the data directory is refused, without naming the path.
    mkdirSync(join(tmp.dir, 'real'));
    mkdirSync(join(tmp.dir, 'linked_leaky_dir'));
    symlinkSync(join(tmp.dir, 'real'), join(tmp.dir, 'linked_leaky_dir', 'connectors'));
    const linked = await run(['secret', 'set', 'github', 'pat', '--data-dir', join(tmp.dir, 'linked_leaky_dir')], 'ghp_value_000000001');
    expect(linked.errors).toContain('not a plain directory');
    expect(linked.code).toBe(1);
    expect(linked.errors).not.toContain('linked_leaky_dir');
  });

  it('strips argument values from any other error it prints', () => {
    expect(safeErrorMessage(new Error('could not open /srv/secret-dir/x for ws_value'), ['status', '--data-dir', '/srv/secret-dir', '--workspace=ws_value'])).toBe(
      'could not open [argument]/x for [argument]',
    );
    expect(safeErrorMessage(Object.assign(new Error("EACCES: permission denied, open '/home/me/.krnl/x'"), { code: 'EACCES' }), [])).toBe('A file or directory could not be used (EACCES)');
    expect(safeErrorMessage(new SyntaxError('Unexpected token l in "leaky"'), [])).toBe('A file is not valid JSON');
  });
});

