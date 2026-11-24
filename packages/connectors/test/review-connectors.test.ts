// Regression tests for the Phase 3A review: egress, connectors and the CLI. Each block names its finding.

import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Alert, Row, SyncContext } from '../src/sdk.js';
import { main, type CliIO } from '../src/cli.js';
import { burnAlertsConnector, capAlerts, parseBurnAlertsConfig, type BurnAlertsConfig } from '../src/connectors/burn-alerts.js';
import { projection } from '../src/connectors/github.js';
import { createEgressFetch, EgressError, isBlockedAddress } from '../src/runtime/egress.js';
import { BodyTooLargeError } from '../src/runtime/http-body.js';
import { Redactor } from '../src/runtime/redact.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, item, ManualClock, MASTER_HEX, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const redactor = new Redactor();
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const ok = (async () => new Response('ok')) as typeof fetch;

// ---------------------------------------------------------------------------------------------
describe('#4 egress: addresses, ports, credentialed redirects', () => {
  it('knows which addresses are off limits', () => {
    for (const a of ['127.0.0.1', '127.8.9.10', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'not-an-ip']) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) expect(isBlockedAddress(a), a).toBe(false);
  });

  it('refuses a declared host that resolves to a private address', async () => {
    for (const address of ['10.0.0.5', '169.254.169.254', '::ffff:127.0.0.1', 'fd00::5']) {
      const f = createEgressFetch({ hosts: ['metadata.example'], redactor, fetchImpl: ok, resolve: async () => [{ address, family: address.includes(':') ? 6 : 4 }] });
      await expect(f('https://metadata.example/latest'), address).rejects.toThrow('may not reach');
    }
    // Any one bad address is enough.
    const mixed = createEgressFetch({ hosts: ['x.example'], redactor, fetchImpl: ok, resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] });
    await expect(mixed('https://x.example/')).rejects.toThrow(EgressError);
  });

  it('pins the connection: a name re-pointed after the check is still refused', async () => {
    // The pre-check is told "public"; the real lookup at connect time finds loopback.
    const f = createEgressFetch({ hosts: ['localhost'], redactor, resolve: publicDns, maxRetries: 0 });
    await expect(f('https://localhost/')).rejects.toThrow('may not reach');
  });

  it('allows port 443 only, unless a host is declared with its port', async () => {
    const plain = createEgressFetch({ hosts: ['api.example.com'], redactor, fetchImpl: ok, resolve: publicDns });
    await expect(plain('https://api.example.com:8443/x')).rejects.toThrow('Port 8443');
    expect((await plain('https://api.example.com:443/x')).status).toBe(200);
    const ported = createEgressFetch({ hosts: ['api.example.com:8443'], redactor, fetchImpl: ok, resolve: publicDns });
    expect((await ported('https://api.example.com:8443/x')).status).toBe(200);
    await expect(ported('https://api.example.com/x')).rejects.toThrow(EgressError);
  });

  it('refuses cross-origin redirects with credentials or a body, and strips credentials on any redirect', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const hops: Record<string, Response | (() => Response)> = {};
    const f = (async (input: string | URL, init: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => (headers[k] = v));
      seen.push({ url, headers });
      const hop = hops[new URL(url).pathname];
      return typeof hop === 'function' ? hop() : (hop ?? new Response('end'));
    }) as typeof fetch;
    const egress = createEgressFetch({ hosts: ['a.example', 'b.example'], redactor, fetchImpl: f, resolve: publicDns });
    hops['/cross'] = () => new Response(null, { status: 302, headers: { location: 'https://b.example/landing' } });
    hops['/same'] = () => new Response(null, { status: 302, headers: { location: '/landing' } });
    hops['/post'] = () => new Response(null, { status: 307, headers: { location: 'https://b.example/landing' } });

    await expect(egress('https://a.example/cross', { headers: { authorization: 'Bearer t0ken-value' } })).rejects.toThrow('Refusing a redirect');
    await expect(egress('https://a.example/cross', { headers: { 'x-api-key': 'k3y-value' } })).rejects.toThrow('Refusing a redirect');
    await expect(egress('https://a.example/post', { method: 'POST', body: 'payload' })).rejects.toThrow('Refusing a redirect');
    expect(seen.some((s) => s.url.startsWith('https://b.example'))).toBe(false);

    seen.length = 0;
    await egress('https://a.example/same', { headers: { authorization: 'Bearer t0ken-value', 'x-custom-token': 'abc', accept: 'application/json' } });
    expect(seen[1]).toEqual({ url: 'https://a.example/landing', headers: { accept: 'application/json' } });
    seen.length = 0;
    await egress('https://a.example/cross', { headers: { accept: 'text/plain' } });
    expect(seen.map((s) => s.url)).toEqual(['https://a.example/cross', 'https://b.example/landing']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#5 egress: response caps, deadlines, cancelled bodies', () => {
  it('caps a streamed body and refuses a declared oversized one', async () => {
    const streamed = createEgressFetch({
      hosts: ['a.example'],
      redactor,
      resolve: publicDns,
      maxResponseBytes: 1024 * 1024,
      fetchImpl: (async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(64 * 1024)) }))) as typeof fetch,
    });
    // Buffered inside the attempt: the cap is hit before egress returns.
    await expect(streamed('https://a.example/')).rejects.toThrow(BodyTooLargeError);
    const declared = createEgressFetch({
      hosts: ['a.example'],
      redactor,
      resolve: publicDns,
      maxResponseBytes: 1024,
      fetchImpl: (async () => new Response('x'.repeat(10), { headers: { 'content-length': String(10 * 1024 * 1024) } })) as typeof fetch,
    });
    await expect(declared('https://a.example/')).rejects.toThrow(BodyTooLargeError);
  });

  it('starts the deadline before reading a Request body', async () => {
    const f = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, fetchImpl: ok, timeoutMs: 30 });
    const neverEnds = new ReadableStream({ pull: () => new Promise(() => {}) });
    const req = new Request('https://a.example/upload', { method: 'POST', body: neverEnds, duplex: 'half' } as RequestInit);
    await expect(f(req)).rejects.toThrow(EgressError);
  });

  it('cancels redirect and retried bodies it does not use', async () => {
    let cancelled = 0;
    const body = () => new ReadableStream({ cancel: () => void cancelled++ });
    const replies = [new Response(body(), { status: 302, headers: { location: '/next' } }), new Response(body(), { status: 503 }), new Response('fine')];
    const f = createEgressFetch({ hosts: ['a.example'], redactor, resolve: publicDns, sleep: async () => {}, fetchImpl: (async () => replies.shift()!) as typeof fetch });
    expect(await (await f('https://a.example/')).text()).toBe('fine');
    expect(cancelled).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#7 webhook identity, billing month, ordering, end of cycle', () => {
  let tmp: ReturnType<typeof tempDir>;
  let krnl: MockKrnl;
  let server: Server;
  let base: string;
  const SECRET = 'whsec_identity_tests_0001';
  const connectors = {
    webhooks: {
      config: {
        endpoints: [
          { id: 'v', preset: 'vercel-spend', usdToInrRate: 1, currency: 'USD' },
          { id: 'g', preset: 'generic', signatureHeader: 'x-sig', rate: 1, provider: 'Cloud', account: 'main', paths: { mtd: 'mtd', timestamp: 'at' } },
        ],
      },
    },
  };
  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
  const vsig = (body: string) => ({ 'x-vercel-signature': createHmac('sha1', SECRET).update(body).digest('hex') });
  const gsig = (body: string) => ({ 'x-sig': createHmac('sha256', SECRET).update(body).digest('hex') });

  let clock: ManualClock;
  let sidecar: Awaited<ReturnType<typeof openSidecar>>['sidecar'];
  beforeEach(async () => {
    tmp = tempDir();
    krnl = await startMockKrnl();
    await seedVault(tmp.dir, 'ws_test', { 'webhooks/v': SECRET, 'webhooks/g': SECRET });
    clock = new ManualClock('2026-11-30T23:59:00Z');
    ({ sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors }));
    server = sidecar.webhookServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await sidecar.close();
    await krnl.close();
    tmp.cleanup();
  });

  it('takes the month from when the event was received, not when it is processed', async () => {
    const body = JSON.stringify({ teamId: 'team', currentSpend: 50, budgetAmount: 100 });
    expect((await post('/hooks/v', body, vsig(body))).status).toBe(200);
    clock.set('2026-12-01T00:05:00Z'); // processed after midnight
    await sidecar.drainEvents();
    expect(krnl.rows('metered').map((r) => r.values['Sync key'])).toEqual(['metered:vercel:team:2026-11']);
  });

  it('treats the same threshold payload in a later billing cycle as a new event', async () => {
    const body = JSON.stringify({ teamId: 'team', currentSpend: 50, budgetAmount: 100, thresholdPercent: 50 });
    expect(await (await post('/hooks/v', body, vsig(body))).json()).toEqual({ ok: true, duplicate: false });
    expect(await (await post('/hooks/v', body, vsig(body))).json()).toEqual({ ok: true, duplicate: true });
    clock.set('2026-12-15T10:00:00Z');
    expect(await (await post('/hooks/v', body, vsig(body))).json()).toEqual({ ok: true, duplicate: false });
    await sidecar.drainEvents();
    expect(krnl.rows('metered').map((r) => r.values['Sync key']).sort()).toEqual(['metered:vercel:team:2026-11', 'metered:vercel:team:2026-12']);
  });

  it("prefers the sender's delivery id", async () => {
    const a = JSON.stringify({ mtd: 1, at: '2026-11-30T10:00:00Z' });
    const b = JSON.stringify({ mtd: 2, at: '2026-11-30T10:00:00Z' });
    expect(await (await post('/hooks/g', a, { ...gsig(a), 'webhook-id': 'msg_1' })).json()).toEqual({ ok: true, duplicate: false });
    expect(await (await post('/hooks/g', b, { ...gsig(b), 'webhook-id': 'msg_1' })).json()).toEqual({ ok: true, duplicate: true });
  });

  it('never lets an older event overwrite newer spend', async () => {
    const newer = JSON.stringify({ mtd: 900, at: '2026-11-30T20:00:00Z' });
    const older = JSON.stringify({ mtd: 300, at: '2026-11-30T08:00:00Z' });
    await post('/hooks/g', newer, gsig(newer));
    await sidecar.drainEvents();
    await post('/hooks/g', older, gsig(older));
    await sidecar.drainEvents();
    expect(krnl.rows('metered')).toHaveLength(1);
    expect(krnl.rows('metered')[0]!.values['MTD spend']).toBe(900);
    expect(sidecar.state.eventCounts()).toMatchObject({ processed: 2, failed: 0, pending: 0 });
  });

  it('acknowledges a Vercel end-of-cycle notice without spend, and does not retry it', async () => {
    const body = JSON.stringify({ type: 'endOfBillingCycle', payload: { teamId: 'team' } });
    expect((await post('/hooks/v', body, vsig(body))).status).toBe(200);
    await sidecar.drainEvents();
    expect(sidecar.state.eventCounts()).toMatchObject({ processed: 1, pending: 0, failed: 0 });
    expect(krnl.rows('metered')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#2 / #10 github: no upstream bodies, zero corrections, catch-up, projection', () => {
  let tmp: ReturnType<typeof tempDir>;
  let krnl: MockKrnl;
  beforeEach(async () => {
    tmp = tempDir();
    krnl = await startMockKrnl();
    await seedVault(tmp.dir, 'ws_test', { 'github/pat': 'ghp_review_tests_token_000000' });
  });
  afterEach(async () => {
    await krnl.close();
    tmp.cleanup();
  });
  const connectors = { github: { config: { owner: 'acme', usdToInrRate: 85 } } };

  it('keeps upstream error bodies out of errors and logs', async () => {
    const gh = fakeGithub();
    gh.override = () => new Response('{"message":"Bad credentials","echo":"UPSTREAM_BODY_DETAIL"}', { status: 401 });
    const logs: string[] = [];
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T00:00:00Z'), connectors, egressFetch: gh.fetch, logs });
    const r = await sidecar.runStream('github', 'billing');
    expect(r.error).toMatch(/answered 401 \(check the pat secret/);
    expect(r.error).not.toContain('UPSTREAM_BODY_DETAIL');
    expect(logs.join('\n')).not.toContain('UPSTREAM_BODY_DETAIL');
    expect(JSON.stringify(sidecar.status())).not.toContain('UPSTREAM_BODY_DETAIL');
    await sidecar.close();
  });

  it('writes 0 for a charge that a correction removed', async () => {
    const gh = fakeGithub({ '2026-11': [item('2026-11-05', 'actions', 3), item('2026-11-06', 'actions', 1)] });
    const clock = new ManualClock('2026-11-20T00:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    gh.usage.set('2026-11', [item('2026-11-06', 'actions', 1), item('2026-11-05', 'actions', 0)]);
    clock.advance(6 * 3600_000);
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    const ledger = Object.fromEntries(krnl.rows('expenses').map((r) => [r.values['Sync key'], r.values.Amount]));
    expect(ledger).toEqual({ 'led:github:acme:2026-11-05:actions': 0, 'led:github:acme:2026-11-06:actions': 85 });
    await sidecar.close();
  });

  it('catches up a previous month once, even when offline past its late window', async () => {
    const gh = fakeGithub({ '2026-11': [item('2026-11-29', 'actions', 2)], '2026-12': [item('2026-12-02', 'actions', 1)] });
    const clock = new ManualClock('2026-11-20T00:00:00Z');
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, egressFetch: gh.fetch });
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true); // backfills October once
    clock.set('2026-11-21T00:00:00Z');
    gh.calls.length = 0;
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(gh.calls.map((c) => new URL(c.url).searchParams.get('month'))).toEqual(['11']);
    // Offline from Nov 21 until Dec 10: November's late usage is still fetched, once.
    clock.set('2026-12-10T00:00:00Z');
    gh.calls.length = 0;
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(gh.calls.map((c) => new URL(c.url).searchParams.get('month'))).toEqual(['11', '12']);
    clock.advance(6 * 3600_000);
    gh.calls.length = 0;
    expect((await sidecar.runStream('github', 'billing')).ok).toBe(true);
    expect(gh.calls.map((c) => new URL(c.url).searchParams.get('month'))).toEqual(['12']);
    expect(krnl.rows('expenses').map((r) => r.values['Sync key'])).toContain('led:github:acme:2026-11-29:actions');
    await sidecar.close();
  });

  it('projects from completed days only, and does not extrapolate on the 1st', () => {
    // Nov 11: 10 completed days spent 1000; today's partial 100 is not extrapolated.
    expect(projection('2026-11', new Date('2026-11-11T08:00:00Z'), 1100, 1000)).toEqual({ completedDays: 10, eom: 3000, complete: false });
    expect(projection('2026-11', new Date('2026-11-01T20:00:00Z'), 100, 0)).toEqual({ completedDays: 0, eom: 100, complete: false });
  });
});

// ---------------------------------------------------------------------------------------------
describe('#11 burn alerts: per-row caps, one currency, spike recheck', () => {
  let n = 0;
  const row = (v: Record<string, unknown>): Row => ({ id: `r${++n}`, ...v });
  const cfg = parseBurnAlertsConfig({ usdToInrRate: 85, rates: { eur: 90 } });

  it("judges each row by its own cap: one account's headroom never hides another's breach", () => {
    const rows = [
      row({ Provider: 'AWS', Account: 'prod', Month: '2026-11', 'MTD spend': 950, 'EOM projection': 950, 'Hard cap': 1000 }),
      row({ Provider: 'AWS', Account: 'dev', Month: '2026-11', 'MTD spend': 10, 'EOM projection': 10, 'Hard cap': 100_000 }),
    ];
    expect(capAlerts(rows, [], '2026-11', cfg).map((a) => a.key)).toEqual(['cap:aws:prod:2026-11:80']);
  });

  it('converts every amount to the base currency before summing and comparing', () => {
    const metered = [
      row({ Provider: 'GitHub', Account: 'a', Month: '2026-11', 'MTD spend': 2000, 'EOM projection': 3000, Currency: 'USD', 'Hard cap': 3000 }), // ₹1.7L of ₹2.55L
      row({ Provider: 'Odd', Account: 'x', Month: '2026-11', 'MTD spend': 1_000_000, Currency: 'JPY' }), // no rate: left out
    ];
    const subs = [row({ Amount: 600, Currency: 'EUR' })]; // ₹54,000 a month
    const alerts = capAlerts(metered, subs, '2026-11', cfg);
    // GitHub: 3000 projected of a 3000 USD cap → 100%. Total: 170000 + 54000 = 224000 MTD, 255000 + 54000 = 309000 EOM.
    expect(alerts.map((a) => a.key)).toEqual(['cap:github:a:2026-11:100', 'cap:total:2026-11:100']);
    expect(alerts[1]!.body).toContain('₹2,24,000');
  });

  it("rechecks the last completed days, so a spike that landed after the morning run still alerts", async () => {
    const expenses = [...Array(7).keys()].map((i) => row({ Date: `2026-11-${String(10 + i).padStart(2, '0')}`, Amount: 100, Provider: 'GitHub', Account: 'acme' }));
    expenses.push(row({ Date: '2026-11-18', Amount: 5000, Provider: 'GitHub', Account: 'acme' })); // late-arriving usage for the 18th
    const emitted: Alert[] = [];
    const ctx = {
      config: cfg,
      now: new Date('2026-11-20T12:00:00Z'),
      lastSuccessAt: new Date('2026-11-20T04:00:00Z'), // ran this morning already
      query: async (t: string) => (t === 'expenses' ? expenses : []),
      alert: { emit: async (a: Alert) => (emitted.push(a), { created: true }) },
      cursor: { get: async () => undefined, set: () => {} },
      log: () => {},
    } as unknown as SyncContext<BurnAlertsConfig>;
    await burnAlertsConnector.streams!.daily!.sync(ctx);
    expect(emitted.map((a) => a.key)).toEqual(['spike:github:acme:2026-11-18']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('#15 the CLI never echoes what was typed', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  const run = async (argv: string[]) => {
    const err: string[] = [];
    const io: CliIO = {
      stdin: Readable.from([Buffer.from('')]),
      stdout: { write: () => true },
      stderr: { write: (s: string) => err.push(s) },
      env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' },
    };
    return { code: await main(argv, io), err: err.join('') };
  };

  it('keeps misplaced secrets out of every error', async () => {
    const SECRET = 'ghp_MISPLACED_secret_value_42';
    for (const argv of [
      [`--${SECRET}`],
      ['status', `--token=${SECRET}`],
      [SECRET],
      ['secret', 'set', SECRET, 'pat'],
      ['secret', 'set', 'github', SECRET],
      ['secret', 'set', 'github', 'pat', SECRET],
      ['secret', SECRET],
      ['events', SECRET],
    ]) {
      const r = await run(argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err, argv.join(' ')).not.toContain(SECRET);
      expect(r.err).not.toContain('MISPLACED');
    }
  });
});
