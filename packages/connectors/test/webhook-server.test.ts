// Acceptance 3: a bad signature is a 401 with nothing spooled, an oversized body is a 413, and a
// duplicate delivery of a valid event is a 200 that writes only one row.

import { createHmac } from 'node:crypto';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sidecar } from '../src/runtime/sidecar.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const VERCEL_SECRET = 'whsec_vercel_signing_secret_0001';
const GENERIC_SECRET = 'whsec_generic_signing_secret_0002';
const connectors = {
  webhooks: {
    config: {
      endpoints: [
        { id: 'vercel-main', preset: 'vercel-spend', usdToInrRate: 85 },
        {
          id: 'cloud',
          preset: 'generic',
          signatureHeader: 'X-Signature',
          algorithm: 'sha256',
          prefix: 'sha256=',
          provider: 'Cloud',
          usdToInrRate: 85,
          paths: { account: 'account.id', mtd: 'spend.mtd', cap: 'spend.cap', month: 'period', eventId: 'id' },
        },
      ],
    },
  },
};

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
let sidecar: Sidecar;
let server: Server;
let base: string;
let clock: ManualClock;
const ADMIN_TOKEN = 'admin-token-for-tests-0123456789abcdef';

beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  await seedVault(tmp.dir, 'ws_test', { 'webhooks/vercel-main': VERCEL_SECRET, 'webhooks/cloud': GENERIC_SECRET });
  clock = new ManualClock('2026-11-20T10:00:00Z');
  ({ sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors, config: { admin: { secretsWrite: true } }, adminToken: ADMIN_TOKEN }));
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

const sign = (alg: 'sha1' | 'sha256', secret: string, body: string) => createHmac(alg, secret).update(body).digest('hex');
const vercelBody = JSON.stringify({ type: 'spend', payload: { teamId: 'team_acme', currentSpend: 120.5, budgetAmount: 200, thresholdPercent: 50 } });

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

describe('webhook server', () => {
  it('answers 401 to a bad signature and spools nothing', async () => {
    for (const sig of [sign('sha1', 'wrong-secret-value', vercelBody), 'nothex', '', sign('sha1', VERCEL_SECRET, vercelBody + ' ')]) {
      const res = await post('/hooks/vercel-main', vercelBody, sig ? { 'x-vercel-signature': sig } : {});
      expect(res.status).toBe(401);
    }
    await sidecar.drainEvents();
    expect(sidecar.state.countEvents()).toBe(0);
    expect(krnl.rows('metered')).toHaveLength(0);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add')).toHaveLength(0);
  });

  it('answers 413 to a body over 256 KiB, declared or streamed, before buffering it', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const declared = await post('/hooks/vercel-main', big, { 'x-vercel-signature': sign('sha1', VERCEL_SECRET, big) });
    expect(declared.status).toBe(413);

    const streamed = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/hooks/vercel-main`, { method: 'POST', headers: { 'transfer-encoding': 'chunked', 'x-vercel-signature': sign('sha1', VERCEL_SECRET, big) } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', reject);
      for (let i = 0; i < 300; i++) req.write('x'.repeat(1024));
      req.end();
    });
    expect(streamed).toBe(413);
    expect(sidecar.state.countEvents()).toBe(0);
  });

  it('accepts a valid delivery once: the duplicate is a 200 and writes no second row', async () => {
    const headers = { 'x-vercel-signature': sign('sha1', VERCEL_SECRET, vercelBody) };
    const first = await post('/hooks/vercel-main', vercelBody, headers);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, duplicate: false });
    const again = await post('/hooks/vercel-main', vercelBody, headers);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    await sidecar.drainEvents();

    expect(sidecar.state.countEvents('vercel-main')).toBe(1);
    expect(sidecar.state.pendingEvents()).toEqual([]);
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add')).toHaveLength(1);
    expect(krnl.rows('metered').map((r) => r.values)).toEqual([
      expect.objectContaining({ 'Sync key': 'metered:vercel:team_acme:2026-11', 'MTD spend': 10242.5, 'Provider cap': 17000, Provider: 'Vercel' }),
    ]);
  });

  it('accepts SHA-256 Vercel signatures and generic signed events, deduplicated by their event id', async () => {
    const v = await post('/hooks/vercel-main', vercelBody, { 'x-vercel-signature': sign('sha256', VERCEL_SECRET, vercelBody) });
    expect(v.status).toBe(200);
    const body1 = JSON.stringify({ id: 'evt_1', account: { id: 'prod' }, period: '2026-11', spend: { mtd: 10, cap: 50 } });
    const body2 = JSON.stringify({ id: 'evt_1', account: { id: 'prod' }, period: '2026-11', spend: { mtd: 10, cap: 50 }, retry: 1 });
    expect((await post('/hooks/cloud', body1, { 'x-signature': `sha256=${sign('sha256', GENERIC_SECRET, body1)}` })).status).toBe(200);
    const dup = await post('/hooks/cloud', body2, { 'x-signature': `sha256=${sign('sha256', GENERIC_SECRET, body2)}` });
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });
    expect((await post('/hooks/cloud', body1, { 'x-signature': sign('sha256', GENERIC_SECRET, body1) })).status).toBe(401); // prefix missing
    await sidecar.drainEvents();
    expect(krnl.rows('metered').map((r) => r.values['Sync key']).sort()).toEqual(['metered:cloud:prod:2026-11', 'metered:vercel:team_acme:2026-11']);
  });

  it('answers 404 to unknown endpoints and 405 to other methods', async () => {
    expect((await post('/hooks/nope', '{}')).status).toBe(404);
    expect((await fetch(`${base}/hooks/vercel-main`)).status).toBe(405);
    expect((await post('/admin/status', '{}')).status).toBe(404);
  });

  it('keeps an event whose processing failed, and retries it', async () => {
    let fail = true;
    krnl.intercept = (action) => (fail && action === 'db_rows_add' ? { status: 400, body: { error: { code: 'invalid', message: 'nope' } } } : undefined);
    expect((await post('/hooks/vercel-main', vercelBody, { 'x-vercel-signature': sign('sha1', VERCEL_SECRET, vercelBody) })).status).toBe(200);
    await sidecar.drainEvents();
    expect(sidecar.state.pendingEvents()).toHaveLength(1);
    fail = false;
    // Backing off: not retried before its time…
    await sidecar.drainEvents();
    expect(sidecar.state.pendingEvents()).toHaveLength(1);
    clock.advance(3600_000);
    await sidecar.drainEvents();
    expect(sidecar.state.pendingEvents()).toHaveLength(0);
    expect(krnl.rows('metered')).toHaveLength(1);
  });
});

describe('admin server', () => {
  let admin: Server;
  let port: number;
  beforeEach(async () => {
    admin = sidecar.adminServer();
    await new Promise<void>((r) => admin.listen(0, '127.0.0.1', () => r()));
    port = (admin.address() as AddressInfo).port;
  });
  afterEach(() => new Promise<void>((r) => admin.close(() => r())));

  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text }));
      });
      req.on('error', reject);
      req.end(body);
    });

  it('reports health and which secrets are set, never their values', async () => {
    const r = await call('GET', '/admin/status');
    expect(r.status).toBe(200);
    const status = JSON.parse(r.body);
    expect(status.connectors[0]).toMatchObject({ id: 'webhooks', loaded: true, secrets: [{ name: 'vercel-main', set: true }, { name: 'cloud', set: true }] });
    expect(r.body).not.toContain(VERCEL_SECRET);
    expect(r.body).not.toContain(GENERIC_SECRET);
  });

  it('refuses forwarded requests and foreign Host headers', async () => {
    expect((await call('GET', '/admin/status', { 'x-forwarded-for': '203.0.113.9' })).status).toBe(403);
    expect((await call('GET', '/admin/status', { forwarded: 'for=203.0.113.9' })).status).toBe(403);
    expect((await call('GET', '/admin/status', { host: 'evil.example' })).status).toBe(403);
  });

  it('takes a declared secret write-only, and refuses undeclared names', async () => {
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
    expect((await call('PUT', '/admin/secrets/webhooks/cloud', auth, 'whsec_rotated_value_00003\n')).status).toBe(204);
    expect(await sidecar.vault.get('webhooks', 'cloud')).toBe('whsec_rotated_value_00003');
    expect((await call('PUT', '/admin/secrets/webhooks/other', auth, 'x'.repeat(10))).status).toBe(400);
    expect((await call('GET', '/admin/secrets/webhooks/cloud')).status).toBe(405);
  });
});
