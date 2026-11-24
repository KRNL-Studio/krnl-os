import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Cell, RawRequest, SyncContext } from '../src/sdk.js';
import { dotPath } from '../src/connectors/util.js';
import { createWebhooksConnector, genericHandler, parseWebhooksConfig, vercelSpendHandler, type GenericEndpoint, type VercelEndpoint } from '../src/connectors/webhooks.js';

const SECRET = 'whsec_unit_test_secret_000001';
const secret = async (name: string) => {
  if (name !== 'hook') throw new Error(`unexpected secret ${name}`);
  return SECRET;
};
const req = (body: string, headers: Record<string, string>, receivedAt = new Date('2026-11-20T10:00:00Z')): RawRequest => ({ method: 'POST', path: '/hooks/x', headers, rawBody: Buffer.from(body), receivedAt });
const hmac = (alg: string, body: string, enc: 'hex' | 'base64' = 'hex', key = SECRET) => createHmac(alg, key).update(body).digest(enc);

function ctx(now = '2026-11-20T10:00:00Z') {
  const upserts: Array<{ target: string; rows: Array<Record<string, Cell>> }> = [];
  const cursors = new Map<string, unknown>();
  const c = {
    config: { endpoints: [] },
    now: new Date(now),
    cursor: { get: async (k = 'default') => cursors.get(k), set: (v: unknown, k = 'default') => void cursors.set(k, v) },
    rows: (target: string) => ({ upsert: async (rows: Array<Record<string, Cell>>) => (upserts.push({ target, rows }), { created: rows.length, updated: 0 }) }),
    log: () => {},
  } as unknown as SyncContext<never>;
  return { c, upserts, cursors };
}

const vercel = parseWebhooksConfig({ endpoints: [{ id: 'v', preset: 'vercel-spend', secret: 'hook', usdToInrRate: 85 }] }).endpoints[0] as VercelEndpoint;
const generic = parseWebhooksConfig({
  endpoints: [
    {
      id: 'g',
      preset: 'generic',
      secret: 'hook',
      signatureHeader: 'X-Hub-Signature',
      algorithm: 'sha1',
      prefix: 'sha1=',
      encoding: 'base64',
      rate: 1,
      currency: 'INR',
      paths: { provider: 'meta.provider', account: 'meta.accounts.0.name', mtd: 'totals.mtd', cap: 'totals.cap', month: 'meta.month', eventId: 'delivery' },
    },
  ],
}).endpoints[0] as GenericEndpoint;

describe('vercel-spend', () => {
  const body = JSON.stringify({ budgetAmount: 100, currentSpend: 80.256, teamId: 'team_x', thresholdPercent: 75 });
  const h = vercelSpendHandler(vercel);

  it('verifies SHA-1 and SHA-256 signatures over the raw body', async () => {
    expect(await h.verify(req(body, { 'x-vercel-signature': hmac('sha1', body) }), secret)).toBe(true);
    expect(await h.verify(req(body, { 'x-vercel-signature': hmac('sha256', body) }), secret)).toBe(true);
    expect(await h.verify(req(body, { 'x-vercel-signature': hmac('sha1', body, 'hex', 'other-secret') }), secret)).toBe(false);
    expect(await h.verify(req(body, { 'x-vercel-signature': hmac('sha1', body + '\n') }), secret)).toBe(false);
    expect(await h.verify(req(body, { 'x-vercel-signature': hmac('sha1', body).slice(0, 38) }), secret)).toBe(false);
    expect(await h.verify(req(body, {}), secret)).toBe(false);
  });

  it('identifies a delivery by its bytes', () => {
    expect(h.eventId(req(body, {}))).toBe(h.eventId(req(body, {})));
    expect(h.eventId(req(body, {}))).not.toBe(h.eventId(req(body + ' ', {})));
  });

  it('maps spend into a metered row, converted to rupees', async () => {
    const { c, upserts } = ctx();
    await h.handle(JSON.parse(body), c);
    expect(upserts).toEqual([
      {
        target: 'metered',
        rows: [expect.objectContaining({ key: 'metered:vercel:team_x:2026-11', Provider: 'Vercel', Account: 'team_x', Month: '2026-11', 'MTD spend': 6821.76, 'Provider cap': 8500, Currency: 'INR' })],
      },
    ]);
    // End-of-cycle notices carry no spend: acknowledged, nothing written, not retried.
    await expect(h.handle({ type: 'endOfBillingCycle', payload: { teamId: 'team_x' } }, c)).resolves.toBeUndefined();
    expect(upserts).toHaveLength(1);
  });
});

describe('generic', () => {
  const body = JSON.stringify({ delivery: 'd-1', meta: { provider: 'Hetzner', month: '2026-10', accounts: [{ name: 'Main Project' }] }, totals: { mtd: '12,500.5', cap: 20000 } });
  const h = genericHandler(generic);

  it('verifies with the configured header, algorithm, encoding and prefix', async () => {
    expect(await h.verify(req(body, { 'x-hub-signature': `sha1=${hmac('sha1', body, 'base64')}` }), secret)).toBe(true);
    expect(await h.verify(req(body, { 'x-hub-signature': hmac('sha1', body, 'base64') }), secret)).toBe(false);
    expect(await h.verify(req(body, { 'x-hub-signature': `sha1=${hmac('sha256', body, 'base64')}` }), secret)).toBe(false);
    expect(await h.verify(req(body, { 'x-other': `sha1=${hmac('sha1', body, 'base64')}` }), secret)).toBe(false);
  });

  it('takes the event id from its path, falling back to the body hash', () => {
    expect(h.eventId(req(body, {}))).toBe('id:d-1');
    expect(h.eventId(req('{"x":1}', {}))).toMatch(/^body:2026-11:[0-9a-f]{64}$/);
  });

  it('extracts provider, account, mtd, cap and month along dot-paths', async () => {
    const { c, upserts } = ctx();
    await h.handle(JSON.parse(body), c);
    expect(upserts[0]!.rows[0]).toMatchObject({ key: 'metered:hetzner:main-project:2026-10', Provider: 'Hetzner', Account: 'Main Project', 'MTD spend': 12500.5, 'Provider cap': 20000 });
    await expect(h.handle({ totals: {} }, c)).rejects.toThrow('no number at totals.mtd');
  });

  it('reads own properties only along a dot-path', () => {
    const o = JSON.parse('{"a":{"b":[{"c":1}]},"__proto__":{"polluted":1}}');
    expect(dotPath(o, 'a.b.0.c')).toBe(1);
    expect(dotPath(o, '__proto__.polluted')).toBeUndefined();
    expect(dotPath(o, 'a.constructor')).toBeUndefined();
    expect(dotPath(o, 'a.b.x')).toBeUndefined();
    expect(dotPath(o, 'a..b')).toBeUndefined();
    expect(dotPath({ a: 'str' }, 'a.length')).toBeUndefined();
  });
});

describe('webhooks connector', () => {
  it('declares one secret and one endpoint per configured endpoint', () => {
    const c = createWebhooksConnector({
      endpoints: [
        { id: 'vercel-main', preset: 'vercel-spend', usdToInrRate: 85 },
        { id: 'other', preset: 'generic', signatureHeader: 'x-sig', secret: 'shared', rate: 1, paths: { mtd: 'mtd' } },
      ],
    });
    expect(c.secrets).toEqual(['vercel-main', 'shared']);
    expect(Object.keys(c.webhooks!)).toEqual(['vercel-main', 'other']);
    expect(c.hosts).toEqual([]);
  });

  it('refuses bad configuration', () => {
    expect(() => parseWebhooksConfig({ endpoints: [{ id: 'a', preset: 'nope', rate: 1 }] })).toThrow('preset');
    expect(() => parseWebhooksConfig({ endpoints: [{ id: 'a/b', preset: 'vercel-spend', rate: 1 }] })).toThrow('endpoint id');
    expect(() => parseWebhooksConfig({ endpoints: [{ id: 'a', preset: 'vercel-spend' }] })).toThrow('usdToInrRate');
    expect(() => parseWebhooksConfig({ endpoints: [{ id: 'a', preset: 'generic', rate: 1, signatureHeader: 'x', algorithm: 'md5', paths: { mtd: 'm' } }] })).toThrow('algorithm');
    expect(() => parseWebhooksConfig({ endpoints: [{ id: 'a', preset: 'vercel-spend', rate: 1 }, { id: 'a', preset: 'vercel-spend', rate: 1 }] })).toThrow('twice');
  });
});
