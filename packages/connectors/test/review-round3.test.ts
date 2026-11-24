// Regression tests for the Round 3 sign-off review of the sidecar. Each block names its finding.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { safeErrorMessage } from '../src/cli.js';
import { capAlerts, parseBurnAlertsConfig } from '../src/connectors/burn-alerts.js';
import { createEgressFetch } from '../src/runtime/egress.js';
import { BodyTooLargeError } from '../src/runtime/http-body.js';
import { Redactor } from '../src/runtime/redact.js';
import { missingTargets, resolveBindings } from '../src/runtime/sinks.js';
import { KrnlClient } from '../src/runtime/krnl-client.js';
import { SCHEMA_VERSION, StateStore } from '../src/runtime/state.js';
import { defineConnector } from '../src/sdk.js';
import { builtinConnectors, type ConnectorFactory } from '../src/connectors/index.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, item, ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

const T0 = '2026-11-20T10:00:00Z';
const wsDir = () => join(tmp.dir, 'connectors', 'ws_test');
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const custom = (...cs: Array<ReturnType<typeof defineConnector<any>>>): ConnectorFactory[] => [...builtinConnectors, ...cs.map((c) => ({ id: c.id, create: () => c }))];

const ROUND1_SCHEMA = `
CREATE TABLE cursors (connector TEXT NOT NULL, stream TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (connector, stream, key));
CREATE TABLE stream_runs (connector TEXT NOT NULL, stream TEXT NOT NULL, last_success_at TEXT, last_attempt_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT, PRIMARY KEY (connector, stream));
CREATE TABLE webhook_events (endpoint_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at TEXT NOT NULL, processed_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, payload_json TEXT NOT NULL, UNIQUE (endpoint_id, event_id));
CREATE TABLE alerts_posted (alert_key TEXT PRIMARY KEY, message_id TEXT, posted_at TEXT NOT NULL);
`;

describe('Round 3 #1: migration preserves numeric JSON fields and leaves future DBs untouched', () => {
  it('migrates Round 1 payload without corrupting numbers that match a secret', () => {
    mkdirSync(wsDir(), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(wsDir(), 'state.db'));
    db.exec(ROUND1_SCHEMA);
    db.prepare('INSERT INTO webhook_events (endpoint_id, event_id, received_at, attempts, payload_json) VALUES (?, ?, ?, ?, ?)').run(
      'v',
      'evt_num',
      T0,
      0,
      JSON.stringify({ amount: 1234567890, note: 'leak 1234567890 here' }),
    );
    db.close();

    const r = new Redactor();
    r.add('1234567890');
    const s = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: r });
    const due = s.dueEvents(new Date(T0));
    expect(due).toHaveLength(1);
    expect(due[0]!.payload).toEqual({ amount: 1234567890, note: 'leak [REDACTED] here' });
    s.close();
  });

  it('refuses a future-version database in DELETE mode without changing its journal mode', () => {
    mkdirSync(wsDir(), { recursive: true, mode: 0o700 });
    const dbPath = join(wsDir(), 'state.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x INT); INSERT INTO t VALUES (1);');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();

    expect(() => new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() })).toThrow('newer version');

    const check = new DatabaseSync(dbPath);
    const mode = (check.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode.toLowerCase();
    expect(mode).toBe('delete');
    check.close();
  });
});

describe('Round 3 #4 & #8: binding runs before claim and shutdown does not burn delivery attempts', () => {
  it('does not claim an event while binding is in flight and preserves retry budget on shutdown', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': 'whsec_round_three_0001' });
    let startedBind = false;
    const hangingBind: typeof fetch = (async (input, init) => {
      const action = JSON.parse(String(init?.body ?? '{}')).action;
      if (action !== 'template_install') return fetch(input, init);
      startedBind = true;
      return new Promise<Response>((_, reject) => {
        const s = init?.signal;
        if (s?.aborted) return reject(s.reason);
        s?.addEventListener('abort', () => reject(s.reason), { once: true });
      });
    }) as typeof fetch;

    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock,
      connectors: { webhooks: { config: { endpoints: [{ id: 'v', preset: 'vercel-spend', usdToInrRate: 1, currency: 'USD' }] } } },
      krnlFetch: hangingBind,
    });
    sidecar.state.spoolEvent('v', 'id:e9', { id: 'e9', payload: { currentSpend: 10, teamId: 't' } }, clock.now());
    // Push the event to attempt 9 (one away from MAX_EVENT_ATTEMPTS = 10).
    const raw = new DatabaseSync(join(wsDir(), 'state.db'));
    raw.exec('UPDATE webhook_events SET attempts = 9');
    raw.close();

    const draining = sidecar.drainEvents();
    while (!startedBind) await new Promise((r) => setTimeout(r, 5));
    // Still unclaimed while binding is in progress.
    expect(sidecar.state.dueEvents(clock.now())).toHaveLength(1);
    await sidecar.close();
    await draining;

    const check = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(check.eventCounts()).toEqual({ pending: 1, failed: 0, processed: 0 });
    expect(check.dueEvents(clock.now())[0]!.attempts).toBe(9);
    check.close();
  });

  it('releases claim without incrementing attempts when shutdown aborts an in-flight handler', async () => {
    let running = false;
    const c = defineConnector<{}>({
      id: 'slowhook',
      secrets: [],
      hosts: [],
      config: () => ({}),
      webhooks: {
        sh: {
          verify: async () => true,
          eventId: () => 'ev',
          handle: async (_ev, ctx) => {
            running = true;
            await new Promise<void>((_res, rej) => ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason), { once: true }));
          },
        },
      },
    });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { slowhook: {} }, registry: custom(c) });
    sidecar.state.spoolEvent('sh', 'id:e9', {}, clock.now());
    const raw = new DatabaseSync(join(wsDir(), 'state.db'));
    raw.exec('UPDATE webhook_events SET attempts = 9');
    raw.close();

    const draining = sidecar.drainEvents();
    while (!running) await new Promise((r) => setTimeout(r, 5));
    await sidecar.close();
    await draining;

    const check = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(check.eventCounts()).toEqual({ pending: 1, failed: 0, processed: 0 });
    expect(check.dueEvents(clock.now())[0]!.attempts).toBe(9);
    check.close();
  });
});

describe('Round 3 #5 & #6: explicit GET/HEAD body blocked on cross-origin redirect; oversized 503 not retried', () => {
  it('refuses cross-origin 307 when GET or HEAD carries an explicit body', async () => {
    const redactor = new Redactor();
    for (const method of ['GET', 'HEAD'] as const) {
      const seen: string[] = [];
      const f = createEgressFetch({
        hosts: ['a.example', 'b.example'],
        redactor,
        resolve: publicDns,
        fetchImpl: (async (u: string | URL) => {
          seen.push(String(u));
          return new Response(null, { status: 307, headers: { location: 'https://b.example/target' } });
        }) as typeof fetch,
      });
      await expect(f('https://a.example/start', { method, body: 'secret-body' })).rejects.toThrow('Refusing a redirect');
      expect(seen).toEqual(['https://a.example/start']);
    }
  });

  it('does not retry a 503 whose Content-Length exceeds maxResponseBytes', async () => {
    let calls = 0;
    const f = createEgressFetch({
      hosts: ['a.example'],
      redactor: new Redactor(),
      resolve: publicDns,
      maxResponseBytes: 100,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls++;
        return new Response('x', { status: 503, headers: { 'content-length': '50000' } });
      }) as typeof fetch,
    });
    await expect(f('https://a.example/')).rejects.toThrow(BodyTooLargeError);
    expect(calls).toBe(1);
  });
});

describe('Round 3 #7: cross-worker spend ordering and non-inflating scoped budget totals', () => {
  it('serializes claims across workers so an older delivery cannot roll back newer spend', async () => {
    const endpoints = [{ id: 'g', preset: 'generic', signatureHeader: 'x-sig', rate: 1, currency: 'USD', provider: 'Cloud', account: 'main', paths: { mtd: 'mtd', timestamp: 'at' } }];
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/g': 'whsec_round_three_0002' });
    const clock = new ManualClock(T0);
    const a = (await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { webhooks: { config: { endpoints } } } })).sidecar;
    const b = (await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { webhooks: { config: { endpoints } } } })).sidecar;
    a.state.spoolEvent('g', 'id:newer', { mtd: 90, at: '2026-11-20T09:00:00Z' }, clock.now());
    a.state.spoolEvent('g', 'id:older', { mtd: 40, at: '2026-11-20T07:00:00Z' }, clock.now());

    // Direct test of StateStore claim exclusivity across two rows + monotonic cursor protection.
    const rows = a.state.dueEvents(clock.now());
    expect(rows).toHaveLength(2);
    expect(a.state.claimEvent(rows[0]!.rowid, 'A', clock.now())).not.toBeNull();
    // Worker B cannot claim row 2 while Worker A holds an active claim on row 1.
    expect(b.state.claimEvent(rows[1]!.rowid, 'B', clock.now())).toBeNull();
    a.state.releaseEventClaim(rows[0]!.rowid, 'A');

    // Run both sidecars concurrently via drainEvents and verify end-to-end ordering.
    await Promise.all([a.drainEvents(), b.drainEvents()]);
    await a.drainEvents();
    expect(krnl.rows('metered').map((r) => [r.values['Sync key'], r.values['MTD spend']])).toEqual([['metered:cloud:main:2026-11', 90]]);
    expect(a.state.getCursor('webhooks', 'webhook', 'last:metered:cloud:main:2026-11')).toBe('2026-11-20T09:00:00.000Z');
    await a.close();
    await b.close();
  });

  it('does not double-count overlapping scoped budget rows into totalCap', () => {
    const cfg = parseBurnAlertsConfig({ totalCap: 100, currency: 'USD', usdToInrRate: 1 });
    // Team row ($60) + overlapping project budget ($50) + product budget ($40): real total is $60 (< 80% of $100).
    const withTeam = [
      { id: '1', Provider: 'Vercel', Account: 'team_1', Month: '2026-11', 'MTD spend': 60, Currency: 'USD' },
      { id: '2', Provider: 'Vercel', Account: 'team_1/proj_a', Month: '2026-11', 'MTD spend': 50, Currency: 'USD', 'Hard cap': 50 },
      { id: '3', Provider: 'Vercel', Account: 'team_1/prod_bw', Month: '2026-11', 'MTD spend': 40, Currency: 'USD' },
    ];
    const alerts1 = capAlerts(withTeam, [], '2026-11', cfg).map((a) => a.key);
    expect(alerts1).toEqual(['cap:vercel:team_1-proj_a:2026-11:100']); // per-row Hard cap still fires, totalCap does NOT!

    // Scoped budgets only (no team row): overlapping $50 + $40 → max is $50 (< 80% of $100), not $90.
    const scopedOnly = [
      { id: '2', Provider: 'Vercel', Account: 'team_1/proj_a', Month: '2026-11', 'MTD spend': 50, Currency: 'USD' },
      { id: '3', Provider: 'Vercel', Account: 'team_1/prod_bw', Month: '2026-11', 'MTD spend': 40, Currency: 'USD' },
    ];
    expect(capAlerts(scopedOnly, [], '2026-11', cfg)).toEqual([]);
  });
});

describe('Round 3 #9, #10, #12, #14: whitespace binding, rollover zero-correction, backward schema clock, CLI scrubber', () => {
  it('rejects whitespace-only target IDs in bindings (#9)', async () => {
    expect(missingTargets({ expenses: ' ', metered: 'db_m', subscriptions: 'db_s' })).toEqual(['expenses']);
    krnl.intercept = (action) =>
      action === 'template_install'
        ? { status: 200, body: { result: { databases: { expenses: '   ', metered: 'db_m', subscriptions: 'db_s' } } } }
        : action === 'db_list'
          ? { status: 200, body: { result: [{ id: '  ', name: 'Expenses' }] } }
          : action === 'db_create'
            ? { status: 200, body: { result: { id: ' ' } } }
            : undefined;
    const client = new KrnlClient({ url: krnl.url, workspaceKey: krnl.workspaceKey, redactor: new Redactor() });
    await expect(resolveBindings(client, {})).rejects.toThrow('no database for: expenses');
  });

  it('preserves and zeroes a pending November charge across a Dec 31 -> Jan 1 rollover (#10)', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_round3_tests_token_00000' });
    const gh = fakeGithub({ '2026-11': [item('2026-11-15', 'actions', 10)], '2026-12': [] });
    let failNovSummary = true;
    krnl.intercept = (action, args) =>
      action === 'db_rows_add' &&
      args.database === 'db_metered' &&
      String((args.rows as Record<string, unknown>[])[0]?.prop_sync_key).endsWith('2026-11') &&
      failNovSummary
        ? { status: 400, body: { error: { code: 'invalid', message: 'fail' } } }
        : undefined;

    const clock = new ManualClock('2026-12-31T23:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { github: { config: { owner: 'acme', usdToInrRate: 85 } } }, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(false);
    expect(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount])).toEqual([['led:github:acme:2026-11-15:actions', 850]]);

    // Roll over to Jan 1; GitHub removed the November charge.
    failNovSummary = false;
    gh.usage.set('2026-11', []);
    gh.usage.set('2027-01', []);
    clock.set('2027-01-01T02:00:00Z');
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(Object.fromEntries(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount]))).toEqual({ 'led:github:acme:2026-11-15:actions': 0 });
    expect(sidecar.state.getCursor('github', 'billing', 'pending-charged')).toEqual({});
    await sidecar.close();
  });

  it('invalidates cached db_schema immediately when the clock jumps backward (#12)', async () => {
    let capId = 'p_v1';
    krnl.intercept = (action) => (action === 'db_schema' ? { status: 200, body: { result: { properties: [{ id: 'prop_sync_key', name: 'Sync key' }, { id: 'prop_mtd_spend', name: 'MTD spend' }, { id: capId, name: 'Hard cap' }] } } } : undefined);
    const writer = defineConnector<{}>({
      id: 'w',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: { s: { every: '1h', sync: async (ctx) => void (await ctx.rows('metered').upsert([{ key: 'k1', 'MTD spend': 1 }])) } },
    });
    const clock = new ManualClock('2026-11-20T12:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { w: {} }, registry: custom(writer) });
    expect((await sidecar.runStream('w', 's')).ok).toBe(true);
    expect(krnl.calls.filter((c) => c.action === 'db_schema')).toHaveLength(1);
    // Wall clock jumps backward 1 hour: cache must invalidate, not stay alive for 61 minutes.
    capId = 'p_v2';
    clock.set('2026-11-20T11:00:00Z');
    expect((await sidecar.runStream('w', 's')).ok).toBe(true);
    expect(krnl.calls.filter((c) => c.action === 'db_schema')).toHaveLength(2);
    await sidecar.close();
  });

  it('scrubs short and command-word flag values in CLI error messages (#14)', () => {
    expect(safeErrorMessage(new Error('workspace ab failed for owner run in table'), ['status', '--workspace', 'ab', '--owner=run'])).toBe(
      'workspace [argument] failed for owner [argument] in table',
    );
  });
});
