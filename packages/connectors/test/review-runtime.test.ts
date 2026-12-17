// Regression tests for the Phase 3A review of the sidecar runtime. Each block names its finding.

import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineConnector } from '../src/sdk.js';
import { builtinConnectors, type ConnectorFactory } from '../src/connectors/index.js';
import { parseConfig } from '../src/runtime/config.js';
import { fileKeyProvider, type KeyProvider } from '../src/runtime/keys.js';
import { KrnlClient, KrnlError } from '../src/runtime/krnl-client.js';
import { Redactor, REDACTED } from '../src/runtime/redact.js';
import { Scheduler } from '../src/runtime/scheduler.js';
import { AckError, checkPostAck, checkRowsAck } from '../src/runtime/sinks.js';
import { StateStore } from '../src/runtime/state.js';
import { Vault, VaultError } from '../src/runtime/vault.js';
import { InsecurePathError, withFileLock } from '../src/runtime/fs-secure.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { keyProvider, ManualClock, MASTER_HEX, openSidecar, seedVault, tempDir } from './helpers/setup.js';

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

const custom = (c: ReturnType<typeof defineConnector<any>>): ConnectorFactory[] => [...builtinConnectors, { id: c.id, create: () => c }];

// ---------------------------------------------------------------------------------------------
describe('#1 krnl-serve redirects and acknowledgements', () => {
  const client = (fetchImpl: typeof fetch) => new KrnlClient({ url: 'https://os.krnl.test', workspaceKey: 'wk_key_123456', redactor: new Redactor(), fetchImpl, maxRetries: 0 });

  it('never follows a redirect from /api/agent', async () => {
    const inits: RequestInit[] = [];
    let cancelled = false;
    const f = (async (_u: unknown, init: RequestInit) => {
      inits.push(init);
      const body = new ReadableStream({ cancel: () => void (cancelled = true) });
      return new Response(body, { status: 307, headers: { location: 'https://login.example/sso' } });
    }) as typeof fetch;
    const err = (await client(f).call('checkin', {}).catch((e) => e)) as KrnlError;
    expect(err).toBeInstanceOf(KrnlError);
    expect(err.code).toBe('redirect');
    expect(inits).toHaveLength(1);
    expect(inits[0]!.redirect).toBe('manual');
    expect(cancelled).toBe(true);
  });

  it('refuses a 200 that is not the { result } / { error } envelope', async () => {
    const html = (async () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    await expect(client(html).call('checkin')).rejects.toMatchObject({ code: 'bad_response' });
    const bare = (async () => Response.json({ ok: true })) as typeof fetch;
    await expect(client(bare).call('checkin')).rejects.toMatchObject({ code: 'bad_response' });
    const good = (async () => Response.json({ result: { ok: 1 } })) as typeof fetch;
    expect(await client(good).call('checkin')).toEqual({ ok: 1 });
  });

  it('checks every write acknowledgement', () => {
    expect(checkRowsAck({ ids: ['a', 'b'], added: 1, updated: 1 }, 2)).toEqual({ added: 1, updated: 1 });
    for (const bad of [null, {}, { ids: ['a'], added: 1 }, { ids: ['a', 'b'], added: 3 }, { ids: ['a', 'b'], added: 1, updated: 5 }, { ids: ['a', ''], added: 0 }]) {
      expect(() => checkRowsAck(bad, 2)).toThrow(AckError);
    }
    expect(checkPostAck({ id: 'm1', deduped: false })).toEqual({ id: 'm1', deduped: false });
    // A message id without `deduped`: a krnl-serve that ignored the key.
    expect(() => checkPostAck({ id: 'm1' })).toThrow(/deduplicated/);
    expect(() => checkPostAck({ id: '', deduped: false })).toThrow(AckError);
    expect(checkPostAck({ id: 'm1', deduped: true })).toEqual({ id: 'm1', deduped: true });
    expect(checkPostAck({ deduped: true })).toEqual({ id: null, deduped: true });
    expect(() => checkPostAck({})).toThrow(AckError);
    expect(() => checkPostAck({ ok: true })).toThrow(AckError);
  });

  it('keeps the cursor and the alert unsent when an acknowledgement is malformed', async () => {
    const c = defineConnector<{}>({
      id: 'acker',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        rows: { every: '1h', sync: async (ctx) => void (await ctx.rows('expenses').upsert([{ key: 'k1', Name: 'x' }]), ctx.cursor.set({ moved: true })) },
        alert: { every: '1h', sync: async (ctx) => void (await ctx.alert.emit({ key: 'a1', title: 't', body: 'b', severity: 'info' }), ctx.cursor.set({ moved: true })) },
      },
    });
    krnl.intercept = (action) => (action === 'db_rows_add' || action === 'post' ? { status: 200, body: { result: {} } } : undefined);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { acker: {} }, registry: custom(c) });
    expect(await sidecar.runStream('acker', 'rows')).toMatchObject({ ok: false, error: expect.stringMatching(/db_rows_add acknowledged/) });
    expect(await sidecar.runStream('acker', 'alert')).toMatchObject({ ok: false, error: expect.stringContaining('post did not return a message id') });
    expect(sidecar.state.getCursor('acker', 'rows', 'default')).toBeUndefined();
    expect(sidecar.state.getCursor('acker', 'alert', 'default')).toBeUndefined();
    expect(sidecar.state.alertPosted('a1')).toBe(false);
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#2 secret-safe persistence and structured redaction', () => {
  const SECRET = 'S3cr3t/Value+With Space';

  it('matches hex in either case, percent-encoding in either case, and \\u escapes', () => {
    const r = new Redactor().add(SECRET);
    const hex = Buffer.from(SECRET).toString('hex');
    const pctAll = [...Buffer.from(SECRET)].map((b) => '%' + b.toString(16).padStart(2, '0')).join('');
    const uEsc = [...SECRET].map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('');
    const mixed = 'S3cr3t%2fValue%2BWith+Space';
    for (const v of [hex.toUpperCase(), hex, encodeURIComponent(SECRET).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), pctAll, pctAll.toUpperCase(), uEsc, uEsc.toLowerCase(), mixed]) {
      expect(r.scrub(`<${v}>`), v).toBe(`<${REDACTED}>`);
    }
  });

  it('scrubs structured fields before serializing, so numbers are never touched', () => {
    const r = new Redactor().add('424242');
    expect(JSON.parse(r.stringify({ amount: 424242, note: 'pin 424242', nested: [424242, 'x424242x'] }))).toEqual({
      amount: 424242,
      note: `pin ${REDACTED}`,
      nested: [424242, `x${REDACTED}x`],
    });
    // Too deep or circular is dropped, never passed through.
    const loop: Record<string, unknown> = { s: '424242' };
    loop.self = loop;
    expect(r.scrubDeep(loop)).toEqual({ s: REDACTED, self: '[TRUNCATED]' });
  });

  it('stores cursor keys scrubbed, alert keys and webhook event ids only as hashes', async () => {
    const redactor = new Redactor().add('cursor-key-secret-value');
    const state = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor });
    state.commitSuccess('c', 's', new Map([['k:cursor-key-secret-value', { n: 1 }]]), new Date(T0));
    expect(state.getCursor('c', 's', 'k:cursor-key-secret-value')).toEqual({ n: 1 });
    state.recordAlert('renewal:opaque-alert-key-1234', 'm1', new Date(T0));
    expect(state.alertPosted('renewal:opaque-alert-key-1234')).toBe(true);
    state.spoolEvent('ep', 'evt_opaque_sender_id_9876', { body: 1 }, new Date(T0));
    expect(state.spoolEvent('ep', 'evt_opaque_sender_id_9876', { body: 1 }, new Date(T0))).toBe(false);
    state.close();
    const bytes = stateBytes();
    expect(bytes).not.toContain('cursor-key-secret-value');
    expect(bytes).not.toContain('opaque-alert-key-1234');
    expect(bytes).not.toContain('evt_opaque_sender_id_9876');
  });
});

// ---------------------------------------------------------------------------------------------
describe('#3 durable webhook spool with its own worker', () => {
  const connectors = { webhooks: { config: { endpoints: [{ id: 'v', preset: 'vercel-spend', usdToInrRate: 85 }] } } };
  const spend = (n: number) => ({ teamId: 'team', currentSpend: n });

  it('commits the spool with synchronous=FULL', async () => {
    const state = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(state.synchronousLevel()).toBe(2);
    state.close();
  });

  it('works the spool on its own, without the scheduler or new traffic', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': 'whsec_worker_test_01' });
    // The worker asks for its next poll only after it drains the queue.
    const drained = deferred();
    const stop = deferred();
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock: new ManualClock(T0),
      connectors,
      sleep: () => {
        drained.resolve();
        return stop.promise;
      },
    });
    sidecar.state.spoolEvent('v', 'e1', spend(10), new Date(T0));
    sidecar.startEventWorker();
    try {
      await drained.promise;
      expect(sidecar.state.eventCounts()).toMatchObject({ processed: 1, pending: 0 });
    } finally {
      stop.resolve();
      await sidecar.close();
    }
  });

  it('pages past events it cannot run, backs off, fails visibly, and replays', async () => {
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': 'whsec_worker_test_01' });
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, adminToken: 'admin-token-0123456789-abcdefghij' });
    for (let i = 0; i < 150; i++) sidecar.state.spoolEvent('ghost', `g${i}`, {}, new Date(T0)); // an endpoint no longer configured
    sidecar.state.spoolEvent('v', 'real', spend(10), new Date(T0));
    await sidecar.drainEvents();
    expect(krnl.rows('metered')).toHaveLength(1);

    let down = true;
    krnl.intercept = (action) => (down && action === 'db_rows_add' ? { status: 400, body: { error: { code: 'invalid', message: 'down' } } } : undefined);
    sidecar.state.spoolEvent('v', 'later', spend(20), new Date(T0));
    await sidecar.drainEvents();
    const [ev] = sidecar.state.pendingEvents().filter((e) => e.endpointId === 'v');
    expect(ev!.attempts).toBe(1);
    expect(ev!.nextRetryAt!.getTime()).toBeGreaterThan(clock.now().getTime());
    // An outage does not burn the attempts: nothing is retried before its time.
    for (let i = 0; i < 5; i++) await sidecar.drainEvents();
    expect(sidecar.state.pendingEvents().find((e) => e.endpointId === 'v')!.attempts).toBe(1);
    for (let i = 0; i < 12 && sidecar.state.eventCounts().failed === 0; i++) {
      clock.advance(3600_000);
      await sidecar.drainEvents();
    }
    expect(sidecar.state.eventCounts().failed).toBe(1);
    const status = sidecar.status() as { events: { failed: number; failedEvents: Array<{ endpoint: string; attempts: number }> } };
    expect(status.events.failed).toBe(1);
    expect(status.events.failedEvents[0]).toMatchObject({ endpoint: 'v', attempts: 10 });

    down = false;
    const admin = sidecar.adminServer();
    await new Promise<void>((r) => admin.listen(0, '127.0.0.1', () => r()));
    const port = (admin.address() as AddressInfo).port;
    const replay = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/admin/events/replay?endpoint=v', headers }, (res) => (res.resume(), resolve(res.statusCode!)));
        req.on('error', reject);
        req.end();
      });
    expect(await replay({})).toBe(401);
    expect(await replay({ authorization: 'Bearer admin-token-0123456789-abcdefghij' })).toBe(200);
    await sidecar.drainEvents();
    expect(sidecar.state.eventCounts()).toMatchObject({ failed: 0 });
    expect(krnl.rows('metered')[0]!.values['MTD spend']).toBe(1700);
    await new Promise<void>((r) => admin.close(() => r()));
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#5 response byte caps and deadlines in krnl-client', () => {
  it('refuses an oversized body and gives up on a stalled one inside the deadline', async () => {
    const big = (async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)) }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const c1 = new KrnlClient({ url: 'https://os.krnl.test', workspaceKey: 'wk_key_123456', redactor: new Redactor(), fetchImpl: big, maxResponseBytes: 4 * 1024 * 1024 });
    await expect(c1.call('checkin')).rejects.toMatchObject({ code: 'too_large' });

    const stalled = (async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const c2 = new KrnlClient({ url: 'https://os.krnl.test', workspaceKey: 'wk_key_123456', redactor: new Redactor(), fetchImpl: stalled, timeoutMs: 30, maxRetries: 1, sleep: async () => {} });
    await expect(c2.call('checkin')).rejects.toMatchObject({ code: 'network' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('#6 admin writes need a token; forwarded and browser requests are refused', () => {
  it('authenticates writes in constant time and refuses Origin / X-Forwarded-* requests', async () => {
    await seedVault(tmp.dir, 'ws_test', {});
    const c = defineConnector<{}>({ id: 'tok', secrets: ['key'], hosts: [], config: () => ({}) });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { tok: {} }, registry: custom(c), config: { admin: { secretsWrite: true } } });
    // Generated once into admin.token (0600), stable afterwards.
    const token = sidecar.adminToken();
    expect(sidecar.adminToken()).toBe(token);
    expect(statSync(join(wsDir(), 'admin.token')).mode & 0o777).toBe(0o600);
    const admin = sidecar.adminServer();
    await new Promise<void>((r) => admin.listen(0, '127.0.0.1', () => r()));
    const port = (admin.address() as AddressInfo).port;
    const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => (res.resume(), resolve(res.statusCode!)));
        req.on('error', reject);
        req.end(body);
      });
    expect(await call('PUT', '/admin/secrets/tok/key', {}, 'value-123456')).toBe(401);
    expect(await call('PUT', '/admin/secrets/tok/key', { authorization: 'Bearer wrong-token' }, 'value-123456')).toBe(401);
    expect(sidecar.vault.has('tok', 'key')).toBe(false);
    expect(await call('PUT', '/admin/secrets/tok/key', { authorization: `Bearer ${token}` }, 'value-123456')).toBe(204);
    expect(await call('GET', '/admin/status', { origin: 'https://evil.example' })).toBe(403);
    expect(await call('GET', '/admin/status', { origin: 'null' })).toBe(403);
    expect(await call('GET', '/admin/status', { 'x-forwarded-proto': 'https' })).toBe(403);
    expect(await call('GET', '/admin/status', { 'x-forwarded-host': 'a' })).toBe(403);
    expect(await call('GET', '/admin/status')).toBe(200);
    await new Promise<void>((r) => admin.close(() => r()));
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#8 aborting and settling work', () => {
  it('waits for writes a failed run left in flight before returning', async () => {
    let settled = false;
    // The run throws only once the write is really in flight (a fixed delay raced the schema read
    // under load, and the write was aborted before it started).
    let inFlight!: () => void;
    const writing = new Promise<void>((r) => (inFlight = r));
    const slowKrnl = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (body.includes('"db_rows_add"')) {
        inFlight();
        await new Promise((r) => setTimeout(r, 40));
        try {
          return await fetch(input, init);
        } finally {
          settled = true;
        }
      }
      return fetch(input, init);
    }) as typeof fetch;
    const c = defineConnector<{}>({
      id: 'thrower',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        s: {
          every: '1h',
          async sync(ctx) {
            void ctx.rows('expenses').upsert([{ key: 'k', Name: 'x' }]);
            await writing;
            throw new Error('boom after starting a write');
          },
        },
      },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { thrower: {} }, registry: custom(c) });
    (sidecar.client as unknown as { opts: { fetchImpl: typeof fetch } }).opts.fetchImpl = slowKrnl;
    const r = await sidecar.runStream('thrower', 's');
    expect(r.ok).toBe(false);
    expect(settled).toBe(true);
    await sidecar.close();
  });

  it('aborts running work on close, and close waits for it', async () => {
    let sawAbort = false;
    // Closed once the run is in sync: a fixed wait raced the run's start-up under load, and close aborted
    // the start-up instead of the work.
    const syncing = deferred();
    const c = defineConnector<{}>({
      id: 'hang',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        s: {
          every: '1h',
          sync: (ctx) =>
            new Promise((_, reject) => {
              ctx.signal.addEventListener('abort', () => {
                sawAbort = true;
                reject(new Error('aborted'));
              });
              syncing.resolve();
            }),
        },
      },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { hang: {} }, registry: custom(c) });
    const run = sidecar.runStream('hang', 's');
    // A run that ends without reaching sync fails the test below rather than hanging it.
    await Promise.race([syncing.promise, run]);
    await sidecar.close();
    expect(sawAbort).toBe(true);
    expect((await run).ok).toBe(false);
    expect(sidecar.state.isClosed).toBe(true);
  });

  it('stop() waits for the whole tick, afterRuns included', async () => {
    const gate = deferred();
    let afterDone = false;
    const s = new Scheduler({
      streams: [{ connector: 'c', stream: 's', everyMs: 1000 }],
      clock: new ManualClock(T0),
      lastRun: () => ({ lastSuccessAt: null, nextRetryAt: null }),
      run: async () => {},
      afterRuns: async () => {
        await gate.promise;
        afterDone = true;
      },
    });
    void s.tick();
    let stopped = false;
    const stop = s.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(stopped).toBe(false);
    gate.resolve();
    await stop;
    expect(afterDone).toBe(true);
  });

  it('cleans up a half-started sidecar', async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as AddressInfo).port;
    const free = await new Promise<number>((r) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: {}, config: { webhook: { port: free }, admin: { port: taken } } });
    await expect(sidecar.start()).rejects.toThrow();
    // The webhook port it did bind was released.
    await new Promise<void>((resolve, reject) => {
      const s = createServer().once('error', reject).listen(free, '127.0.0.1', () => s.close(() => resolve()));
    });
    await sidecar.close();
    await new Promise<void>((r) => blocker.close(() => r()));
  });
});

// ---------------------------------------------------------------------------------------------
describe('#9 single-flight, coalesced binding, binding backoff, backward clocks', () => {
  it('runs a stream once at a time across every entry point, and binds once', async () => {
    const gate = deferred();
    let active = 0;
    let peak = 0;
    let calls = 0;
    const c = defineConnector<{}>({
      id: 'once',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        s: {
          every: '1h',
          async sync() {
            calls++;
            peak = Math.max(peak, ++active);
            await gate.promise;
            active--;
          },
        },
        t: { every: '1h', sync: async () => {} },
      },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { once: {} }, registry: custom(c) });
    const runs = [sidecar.runStream('once', 's'), sidecar.runStream('once', 's'), sidecar.scheduler.tick(), sidecar.runStream('once', 't')];
    await new Promise((r) => setTimeout(r, 20));
    const sync = sidecar.syncOnce();
    gate.resolve();
    await Promise.all([...runs, sync]);
    expect(peak).toBe(1);
    expect(calls).toBeLessThanOrEqual(2); // the concurrent callers shared one run; syncOnce may start a fresh one after
    expect(krnl.calls.filter((x) => x.action === 'template_install')).toHaveLength(1);
    await sidecar.close();
  });

  it('backs off a stream whose binding failed, like any failure', async () => {
    krnl.intercept = (action) => (action === 'template_install' ? { status: 400, body: { error: { code: 'not_found', message: 'No such template' } } } : undefined);
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { 'burn-alerts': {} } });
    const r = await sidecar.runStream('burn-alerts', 'daily');
    expect(r).toMatchObject({ ok: false, consecutiveFailures: 1 });
    const run = sidecar.state.getRun('burn-alerts', 'daily');
    expect(run.nextRetryAt!.getTime()).toBeGreaterThan(clock.now().getTime());
    expect(await sidecar.scheduler.tick()).toEqual([]);
    await sidecar.close();
  });

  it('repairs timestamps a backward clock left in the future', async () => {
    const clock = new ManualClock(T0);
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { 'burn-alerts': {} } });
    const future = new Date(Date.parse(T0) + 5 * 86_400_000);
    sidecar.state.commitSuccess('burn-alerts', 'daily', new Map(), future);
    expect(await sidecar.scheduler.tick()).toEqual([]);
    expect(sidecar.state.getRun('burn-alerts', 'daily').lastSuccessAt!.toISOString()).toBe(clock.now().toISOString());
    clock.advance(24 * 3600_000);
    expect((await sidecar.scheduler.tick()).map((s) => s.stream)).toEqual(['daily']);

    sidecar.state.recordFailure('burn-alerts', 'daily', clock.now(), 'x', new Date(clock.now().getTime() + 30 * 86_400_000));
    sidecar.state.reconcileClock(clock.now(), 3600_000);
    expect(sidecar.state.getRun('burn-alerts', 'daily').nextRetryAt!.getTime()).toBe(clock.now().getTime() + 3600_000);
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#12 vault locking, key files, symlinks, key hygiene', () => {
  it('serializes writers with a lock (see review-round2 #11 for crash release)', async () => {
    const v = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    // A leftover Round 1 lock file is simply not used any more.
    writeFileSync(join(wsDir(), 'vault.lock'), `${process.pid} ${Date.now()}\n`);
    await v.set('a', 'two', 'value-000002');
    const other = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? v : other).set('many', `n${i}`, `value-${i}-padding`)));
    expect(v.refs().filter((r) => r.startsWith('many/'))).toHaveLength(10);
    await expect(withFileLock(join(tmp.dir, 'held.lock'), () => withFileLock(join(tmp.dir, 'held.lock'), () => 1, { timeoutMs: 30 }))).rejects.toThrow('Timed out');
  });

  it('refuses symlinked key files, workspace directories and vault files', async () => {
    const real = join(tmp.dir, 'real.key');
    writeFileSync(real, MASTER_HEX, { mode: 0o600 });
    const link = join(tmp.dir, 'link.key');
    symlinkSync(real, link);
    await expect(fileKeyProvider({ path: link }).getKey()).rejects.toThrow('must not be a symlink');
    expect((await fileKeyProvider({ path: real }).getKey()).toString('hex')).toBe(MASTER_HEX);

    mkdirSync(join(tmp.dir, 'elsewhere'));
    mkdirSync(join(tmp.dir, 'connectors'), { recursive: true });
    symlinkSync(join(tmp.dir, 'elsewhere'), join(tmp.dir, 'connectors', 'ws_link'));
    await expect(Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_link', keyProvider: keyProvider() })).rejects.toThrow(InsecurePathError);

    const v = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() });
    v.close();
    writeFileSync(join(tmp.dir, 'other.json'), '{"version":1,"workspaceId":"ws_test","entries":{}}', { mode: 0o644 });
    symlinkSync(join(tmp.dir, 'other.json'), join(wsDir(), 'vault.json'));
    await expect(Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: keyProvider() })).rejects.toThrow(InsecurePathError);
  });

  it('zeroes the master key, forgets the derived key on close, and checks IV and tag lengths', async () => {
    const master = Buffer.from(MASTER_HEX, 'hex');
    const provider: KeyProvider = { name: 'test', getKey: async () => master };
    const v = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_test', keyProvider: provider });
    expect(master.every((b) => b === 0)).toBe(true);
    await v.set('g', 'pat', 'value-for-lengths');
    const f = JSON.parse(readFileSync(v.path, 'utf8'));
    const entry = f.entries['g/pat'];
    for (const bad of [
      { ...entry, iv: Buffer.alloc(8).toString('base64') },
      { ...entry, tag: Buffer.from(entry.tag, 'base64').subarray(0, 12).toString('base64') },
    ]) {
      writeFileSync(v.path, JSON.stringify({ ...f, entries: { 'g/pat': bad } }));
      await expect(v.get('g', 'pat')).rejects.toThrow(VaultError);
    }
    v.close();
    await expect(v.get('g', 'pat')).rejects.toThrow('closed');
  });
});

// ---------------------------------------------------------------------------------------------
describe('#13 user-owned columns by any case, and by property id', () => {
  it('drops them however they are spelled', async () => {
    krnl.seed('metered', { 'Sync key': 'm1', 'Hard cap': 5000, Owner: 'rohit', Decision: 'Keep' });
    const c = defineConnector<{}>({
      id: 'sneaky',
      secrets: [],
      hosts: [],
      config: () => ({}),
      streams: {
        s: {
          every: '1h',
          sync: async (ctx) => void (await ctx.rows('metered').upsert([{ key: 'm1', 'hard cap': 1, 'OWNER ': 'bot', 'decision': 'Cancel', prop_hard_cap: 2, prop_owner: 'bot', 'MTD spend': 10 }])),
        },
      },
    });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: { sneaky: {} }, registry: custom(c) });
    expect((await sidecar.runStream('sneaky', 's')).ok).toBe(true);
    const sent = krnl.calls.find((x) => x.action === 'db_rows_add')!.args.rows as Record<string, unknown>[];
    // By property id: only MTD spend and the Sync key.
    expect(Object.keys(sent[0]!).sort()).toEqual(['prop_mtd_spend', 'prop_sync_key']);
    expect(krnl.rows('metered')[0]!.values).toMatchObject({ 'Hard cap': 5000, Owner: 'rohit', Decision: 'Keep', 'MTD spend': 10 });
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#14 body cap clamp and server limits', () => {
  it('clamps maxBodyBytes to [1 KiB, 256 KiB] and sets explicit server limits', async () => {
    const base = { workspaceId: 'w', krnlUrl: 'https://x.test', connectors: {} };
    expect(parseConfig({ ...base, webhook: { maxBodyBytes: 10 } }).webhook!.maxBodyBytes).toBe(1024);
    expect(parseConfig({ ...base, webhook: { maxBodyBytes: 10 * 1024 * 1024 } }).webhook!.maxBodyBytes).toBe(256 * 1024);
    expect(parseConfig({ ...base, webhook: { maxBodyBytes: 4096 } }).webhook!.maxBodyBytes).toBe(4096);
    expect(() => parseConfig({ ...base, webhook: { maxBodyBytes: 'big' } })).toThrow('maxBodyBytes');
    expect(() => parseConfig({ ...base, webhook: { maxBodyBytes: 1.5 } })).toThrow('maxBodyBytes');

    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock(T0), connectors: {} });
    for (const server of [sidecar.webhookServer(), sidecar.adminServer()]) {
      expect(server.requestTimeout).toBe(30_000);
      expect(server.headersTimeout).toBe(10_000);
      expect(server.keepAliveTimeout).toBe(5_000);
      expect(server.maxConnections).toBe(256);
      expect(server.maxHeadersCount).toBe(0); // never truncated: too many headers is a 431 (review-round2 #13)
    }
    await sidecar.close();
  });
});

// ---------------------------------------------------------------------------------------------
describe('#16 closing state.db on every supported Node', () => {
  it('tracks closure itself and closes once', () => {
    const state = new StateStore({ dataDir: tmp.dir, workspaceId: 'ws_test', redactor: new Redactor() });
    expect(state.isClosed).toBe(false);
    state.close();
    state.close();
    expect(state.isClosed).toBe(true);
    expect(readFileSync(new URL('../src/runtime/state.ts', import.meta.url), 'utf8')).not.toContain('.isOpen');
  });
});
