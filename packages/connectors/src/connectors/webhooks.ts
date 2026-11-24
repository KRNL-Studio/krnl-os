// Spend webhooks: providers that push their month-to-date spend. Each configured endpoint becomes
// `POST /hooks/<id>` with its own signing secret (`webhooks/<secret>` in the vault, default the
// endpoint id) and lands in `metered` as `metered:<provider>:<account>:<YYYY-MM>`.
//
// Presets:
//   vercel-spend — Vercel spend management. `x-vercel-signature` is the hex HMAC of the raw body
//                  (SHA-1, or SHA-256 when the hex is 64 long); the payload carries currentSpend,
//                  budgetAmount and teamId, in US dollars.
//   generic      — any sender: the signature header, algorithm, encoding and optional prefix
//                  (`sha256=`) are configured, and dot-paths say where provider, account, mtd, cap
//                  and month are in the JSON.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { defineConnector, type Cell, type Connector, type RawRequest, type WebhookHandler } from '../sdk.js';
import { dotPath, num, obj, round2, slug } from './util.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

interface Common {
  id: string;
  /** Vault name of the signing secret under `webhooks/`. Defaults to the endpoint id. */
  secret: string;
  currency: string;
  /** Multiplies amounts into `currency` (e.g. USD → INR). */
  rate: number;
}

export interface VercelEndpoint extends Common {
  preset: 'vercel-spend';
  account?: string;
}

export interface GenericEndpoint extends Common {
  preset: 'generic';
  signatureHeader: string;
  algorithm: 'sha256' | 'sha1';
  encoding: 'hex' | 'base64';
  prefix?: string;
  provider?: string;
  account?: string;
  paths: { provider?: string; account?: string; mtd: string; cap?: string; month?: string; eventId?: string };
}

export type Endpoint = VercelEndpoint | GenericEndpoint;
export interface WebhooksConfig {
  endpoints: Endpoint[];
}

function str(v: unknown, what: string, re?: RegExp): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200 || (re && !re.test(v))) throw new Error(`webhooks: ${what} is invalid`);
  return v;
}

function parseEndpoint(input: unknown): Endpoint {
  const o = obj(input, 'webhooks endpoint');
  const id = str(o.id, 'endpoint id', ID);
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : 'INR';
  const rate = o.usdToInrRate ?? o.rate ?? (currency === 'USD' ? 1 : undefined);
  if (typeof rate !== 'number' || !(rate > 0)) throw new Error(`webhooks: endpoint ${id} needs a positive usdToInrRate (or rate)`);
  const common = { id, secret: o.secret === undefined ? id : str(o.secret, `secret of ${id}`, ID), currency, rate };
  if (o.preset === 'vercel-spend') {
    return { ...common, preset: 'vercel-spend', account: o.account === undefined ? undefined : str(o.account, `account of ${id}`) };
  }
  if (o.preset === 'generic') {
    const p = obj(o.paths, `paths of ${id}`);
    const path = (k: string) => (p[k] === undefined ? undefined : str(p[k], `paths.${k} of ${id}`));
    const algorithm = o.algorithm ?? 'sha256';
    if (algorithm !== 'sha256' && algorithm !== 'sha1') throw new Error(`webhooks: algorithm of ${id} must be sha256 or sha1`);
    const encoding = o.encoding ?? 'hex';
    if (encoding !== 'hex' && encoding !== 'base64') throw new Error(`webhooks: encoding of ${id} must be hex or base64`);
    return {
      ...common,
      preset: 'generic',
      signatureHeader: str(o.signatureHeader, `signatureHeader of ${id}`, /^[A-Za-z0-9-]+$/).toLowerCase(),
      algorithm,
      encoding,
      prefix: o.prefix === undefined ? undefined : str(o.prefix, `prefix of ${id}`),
      provider: o.provider === undefined ? undefined : str(o.provider, `provider of ${id}`),
      account: o.account === undefined ? undefined : str(o.account, `account of ${id}`),
      paths: { provider: path('provider'), account: path('account'), mtd: str(p.mtd, `paths.mtd of ${id}`), cap: path('cap'), month: path('month'), eventId: path('eventId') },
    };
  }
  throw new Error(`webhooks: endpoint ${id} needs preset 'vercel-spend' or 'generic'`);
}

export function parseWebhooksConfig(input: unknown): WebhooksConfig {
  const o = obj(input, 'webhooks config');
  const list = o.endpoints ?? [];
  if (!Array.isArray(list)) throw new Error('webhooks: endpoints must be a list');
  const endpoints = list.map(parseEndpoint);
  const ids = new Set<string>();
  for (const e of endpoints) {
    if (ids.has(e.id)) throw new Error(`webhooks: endpoint ${e.id} is listed twice`);
    ids.add(e.id);
  }
  return { endpoints };
}

/** Constant-time comparison of a received signature with the expected bytes. */
function sameSignature(expected: Buffer, received: Buffer): boolean {
  return expected.length === received.length && expected.length > 0 && timingSafeEqual(expected, received);
}

function decodeSig(value: string, encoding: 'hex' | 'base64'): Buffer | null {
  const v = value.trim();
  if (encoding === 'hex') return /^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0 ? Buffer.from(v, 'hex') : null;
  return /^[A-Za-z0-9+/=_-]+$/.test(v) ? Buffer.from(v, v.includes('-') || v.includes('_') ? 'base64url' : 'base64') : null;
}

const bodyHash = (req: RawRequest) => `sha256:${createHash('sha256').update(req.rawBody).digest('hex')}`;

const thisMonth = (now: Date) => now.toISOString().slice(0, 7);

export function meteredFromSpend(
  ep: Common,
  at: Date,
  s: { provider: string; account: string; mtd: number; cap?: number | null; month?: string | null },
): { key: string } & Record<string, Cell> {
  const month = s.month && /^\d{4}-\d{2}$/.test(s.month) ? s.month : thisMonth(at);
  const row: { key: string } & Record<string, Cell> = {
    key: `metered:${slug(s.provider)}:${slug(s.account)}:${month}`,
    Name: `${s.provider} · ${s.account} · ${month}`,
    Provider: s.provider,
    Account: s.account,
    Month: month,
    'MTD spend': round2(s.mtd * ep.rate),
    Currency: ep.currency,
    'Last synced': at.toISOString(),
  };
  if (s.cap != null) row['Provider cap'] = round2(s.cap * ep.rate);
  return row;
}

export function vercelSpendHandler(ep: VercelEndpoint): WebhookHandler<WebhooksConfig> {
  return {
    async verify(req, secret) {
      const sig = req.headers['x-vercel-signature'];
      if (!sig) return false;
      const received = decodeSig(sig, 'hex');
      if (!received) return false;
      const algorithm = received.length === 32 ? 'sha256' : 'sha1';
      const expected = createHmac(algorithm, await secret(ep.secret)).update(req.rawBody).digest();
      return sameSignature(expected, received);
    },
    eventId: bodyHash,
    async handle(event, ctx) {
      const root = obj(event, 'Vercel payload');
      const p = root.payload && typeof root.payload === 'object' ? (root.payload as Record<string, unknown>) : root;
      const mtd = num(p.currentSpend);
      if (mtd === null) throw new Error('Vercel spend payload has no currentSpend');
      const account = ep.account ?? (typeof p.teamId === 'string' && p.teamId ? p.teamId : 'default');
      const row = meteredFromSpend(ep, ctx.now, { provider: 'Vercel', account, mtd, cap: num(p.budgetAmount) });
      await ctx.rows('metered').upsert([row]);
      ctx.log('Recorded Vercel spend', { endpoint: ep.id, account, threshold: num(p.thresholdPercent) });
    },
  };
}

export function genericHandler(ep: GenericEndpoint): WebhookHandler<WebhooksConfig> {
  return {
    async verify(req, secret) {
      let sig = req.headers[ep.signatureHeader];
      if (!sig) return false;
      if (ep.prefix) {
        if (!sig.startsWith(ep.prefix)) return false;
        sig = sig.slice(ep.prefix.length);
      }
      const received = decodeSig(sig, ep.encoding);
      if (!received) return false;
      const expected = createHmac(ep.algorithm, await secret(ep.secret)).update(req.rawBody).digest();
      return sameSignature(expected, received);
    },
    eventId(req) {
      if (ep.paths.eventId) {
        const v = dotPath(JSON.parse(req.rawBody.toString('utf8')), ep.paths.eventId);
        if ((typeof v === 'string' && v) || typeof v === 'number') return `id:${String(v).slice(0, 200)}`;
      }
      return bodyHash(req);
    },
    async handle(event, ctx) {
      const read = (path?: string) => (path ? dotPath(event, path) : undefined);
      const mtd = num(read(ep.paths.mtd));
      if (mtd === null) throw new Error(`Webhook ${ep.id}: no number at ${ep.paths.mtd}`);
      const words = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined);
      const provider = words(read(ep.paths.provider)) ?? ep.provider ?? 'generic';
      const account = words(read(ep.paths.account)) ?? ep.account ?? 'default';
      const month = words(read(ep.paths.month)) ?? null;
      const row = meteredFromSpend(ep, ctx.now, { provider, account, mtd, cap: ep.paths.cap ? num(read(ep.paths.cap)) : null, month });
      await ctx.rows('metered').upsert([row]);
      ctx.log('Recorded webhook spend', { endpoint: ep.id, provider, account });
    },
  };
}

/** The webhooks connector for a configuration: its secrets and endpoints follow the endpoints listed. */
export function createWebhooksConnector(input: unknown): Connector<WebhooksConfig> {
  const cfg = parseWebhooksConfig(input);
  const webhooks: Record<string, WebhookHandler<WebhooksConfig>> = {};
  for (const ep of cfg.endpoints) webhooks[ep.id] = ep.preset === 'vercel-spend' ? vercelSpendHandler(ep) : genericHandler(ep);
  return defineConnector<WebhooksConfig>({
    id: 'webhooks',
    secrets: [...new Set(cfg.endpoints.map((e) => e.secret))],
    hosts: [],
    config: parseWebhooksConfig,
    webhooks,
  });
}
