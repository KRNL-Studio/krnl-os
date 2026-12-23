// Two HTTP listeners.
//
// The webhook server (`POST /hooks/:endpointId`) may face the internet through a tunnel. It caps
// the body at 256 KiB before buffering, has the endpoint's handler verify the signature over the
// raw bytes, spools the event once per (endpoint, event id) with INSERT OR IGNORE, answers 200, and
// hands the event to the runner afterwards. A bad signature is a 401 and nothing is stored.
//
// The admin server is bound to 127.0.0.1 only and refuses anything that looks forwarded or whose
// Host is not this machine (DNS rebinding). It reports health and which secrets are set — never a
// value — and, if enabled, takes a secret with `PUT /admin/secrets/:connector/:name` (write-only).

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerOptions, type ServerResponse } from 'node:http';
import type { RawRequest, WebhookHandler } from '../sdk.js';
import type { Clock } from './clock.js';
import type { Logger, Redactor } from './redact.js';
import type { StateStore } from './state.js';

import { MAX_WEBHOOK_BODY, MIN_WEBHOOK_BODY } from './config.js';
export { MAX_WEBHOOK_BODY };

/** Explicit limits, so a slow or chatty client cannot hold the listener. */
const SERVER_OPTIONS: ServerOptions = {
  requestTimeout: 30_000,
  headersTimeout: 10_000,
  keepAliveTimeout: 5_000,
  connectionsCheckingInterval: 5_000,
  maxHeaderSize: 16 * 1024,
};
const MAX_CONNECTIONS = 256;
/** Header counts past which a request is refused with 431 (webhooks; the admin API is stricter). */
export const MAX_WEBHOOK_HEADERS = 100;
export const MAX_ADMIN_HEADERS = 64;

function limited(server: Server): Server {
  server.maxConnections = MAX_CONNECTIONS;
  // No silent truncation: Node's maxHeadersCount drops headers past the limit, which would hide an
  // Origin or X-Forwarded-For from the guards below. Every header is parsed (maxHeaderSize still
  // bounds the total) and a request with too many is refused outright.
  server.maxHeadersCount = 0;
  return server;
}

/** True (after answering 431) when `req` carries more than `max` headers. */
function tooManyHeaders(req: IncomingMessage, res: ServerResponse, max: number): boolean {
  if (req.rawHeaders.length / 2 <= max) return false;
  req.resume();
  send(res, 431, { error: 'request_header_fields_too_large' }, { connection: 'close' });
  return true;
}
const ENDPOINT = /^\/hooks\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/?$/;

export interface WebhookEndpoint {
  endpointId: string;
  connectorId: string;
  handler: WebhookHandler<any>;
  secret(name: string): Promise<string>;
}

export interface WebhookServerOptions {
  endpoints: () => Map<string, WebhookEndpoint>;
  state: StateStore;
  logger: Logger;
  redactor: Redactor;
  clock: Clock;
  maxBodyBytes?: number;
  /** Called once a new event is spooled; processing happens off the request. */
  onSpooled(endpointId: string, eventId: string): void;
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

class TooLarge extends Error {}

/** The body, or TooLarge as soon as it passes `max` — the rest is discarded, never buffered. */
function readCapped(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      return reject(new TooLarge());
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        reject(new TooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function headersOf(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  return out;
}

export function createWebhookServer(opts: WebhookServerOptions): Server {
  const max = Math.min(MAX_WEBHOOK_BODY, Math.max(MIN_WEBHOOK_BODY, opts.maxBodyBytes ?? MAX_WEBHOOK_BODY));
  const server = createServer(SERVER_OPTIONS, (req, res) => {
    void handle(req, res).catch((e) => {
      opts.logger.log('error', 'Webhook request failed', { error: opts.redactor.message(e) });
      if (!res.headersSent) send(res, 500, { error: 'internal' });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (tooManyHeaders(req, res, MAX_WEBHOOK_HEADERS)) return;
    const path = (req.url ?? '/').split('?')[0]!;
    const m = ENDPOINT.exec(path);
    if (!m) return send(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const endpoint = opts.endpoints().get(m[1]!);
    if (!endpoint) {
      req.resume();
      return send(res, 404, { error: 'not_found' });
    }
    let rawBody: Buffer;
    try {
      rawBody = await readCapped(req, max);
    } catch (e) {
      if (e instanceof TooLarge) return send(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
      throw e;
    }
    const receivedAt = opts.clock.now();
    const raw: RawRequest = { method: 'POST', path, headers: headersOf(req), rawBody, receivedAt };
    let verified = false;
    try {
      verified = await endpoint.handler.verify(raw, endpoint.secret);
    } catch (e) {
      opts.logger.log('warn', 'Webhook verification errored', { endpoint: endpoint.endpointId, error: opts.redactor.message(e) });
    }
    if (verified !== true) {
      opts.logger.log('warn', 'Webhook signature rejected', { endpoint: endpoint.endpointId });
      return send(res, 401, { error: 'bad_signature' });
    }
    let eventId: string;
    let payload: unknown;
    try {
      eventId = endpoint.handler.eventId(raw);
      payload = endpoint.handler.payload ? endpoint.handler.payload(raw) : JSON.parse(rawBody.toString('utf8'));
    } catch {
      return send(res, 400, { error: 'bad_payload' });
    }
    if (typeof eventId !== 'string' || eventId.length === 0 || eventId.length > 256) return send(res, 400, { error: 'bad_event_id' });
    // synchronous=FULL: once this returns, the event survives a crash — only then is it acked.
    const fresh = opts.state.spoolEvent(endpoint.endpointId, eventId, payload, receivedAt);
    send(res, 200, { ok: true, duplicate: !fresh });
    if (fresh) opts.onSpooled(endpoint.endpointId, eventId);
  }

  return limited(server);
}

// ---- admin ----

export interface AdminServerOptions {
  status(): unknown;
  /** When given, `PUT /admin/secrets/:connector/:name` stores the body as that secret. */
  setSecret?(connector: string, name: string, value: string): Promise<void>;
  /** When given, `POST /admin/events/replay[?endpoint=id]` requeues failed webhook events. */
  replayEvents?(endpointId?: string): number;
  /**
   * When given, `POST /admin/sync[?connector=id]` starts every stream (of that connector) once, in
   * the background, and answers 202 with how many it started. The caller reads the outcome from
   * `/admin/status`. Throws for a connector that is not loaded.
   */
  sync?(connector?: string): number;
  /** The bearer token every write needs. Writes are refused without one. */
  token?: string;
  redactor: Redactor;
  logger: Logger;
}

const LOOPBACK_ADDR = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const SECRET_PATH = /^\/admin\/secrets\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;
const MAX_SECRET_BYTES = 16 * 1024;
const PROXY_HEADERS = /^(x-forwarded-.*|forwarded|x-real-ip|x-client-ip|cf-connecting-ip|true-client-ip|x-original-forwarded-for|via)$/i;

export function isLoopbackRequest(req: IncomingMessage): boolean {
  if (!LOOPBACK_ADDR.has(req.socket.remoteAddress ?? '')) return false;
  // Judged on every header received (rawHeaders), so none can be hidden past a count limit.
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const h = req.rawHeaders[i]!.toLowerCase();
    if (PROXY_HEADERS.test(h) || h === 'origin') return false;
  }
  // A tunnel or proxy on this machine also connects from loopback; what it forwards is not local.
  if (Object.keys(req.headers).some((h) => PROXY_HEADERS.test(h))) return false;
  // A browser page (any Origin) must never drive the admin API.
  if (req.headers.origin !== undefined) return false;
  return LOOPBACK_HOST.test(req.headers.host ?? '');
}

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time check of `Authorization: Bearer <token>`. */
export function bearerMatches(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return false;
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  if (!m) return false;
  return timingSafeEqual(digest(m[1]!), digest(token));
}

export function createAdminServer(opts: AdminServerOptions): Server {
  return limited(
    createServer(SERVER_OPTIONS, (req, res) => {
      void (async () => {
        if (tooManyHeaders(req, res, MAX_ADMIN_HEADERS)) return;
        if (!isLoopbackRequest(req)) return send(res, 403, { error: 'forbidden' });
        const [path, query = ''] = (req.url ?? '/').split('?') as [string, string?];
        if (path === '/admin/status') {
          if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
          return send(res, 200, opts.redactor.scrubDeep(opts.status()));
        }
        if (path === '/admin/events/replay' && opts.replayEvents) {
          if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
          req.resume();
          if (!bearerMatches(req, opts.token)) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          const endpoint = new URLSearchParams(query).get('endpoint') ?? undefined;
          return send(res, 200, { replayed: opts.replayEvents(endpoint) });
        }
        if (path === '/admin/sync' && opts.sync) {
          if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
          req.resume();
          if (!bearerMatches(req, opts.token)) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          const connector = new URLSearchParams(query).get('connector') ?? undefined;
          try {
            return send(res, 202, { started: opts.sync(connector) });
          } catch (e) {
            return send(res, 404, { error: opts.redactor.message(e) });
          }
        }
        const m = SECRET_PATH.exec(path);
        if (m && opts.setSecret) {
          if (req.method !== 'PUT') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'PUT' });
          if (!bearerMatches(req, opts.token)) {
            req.resume();
            return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
          }
          let body: Buffer;
          try {
            body = await readCapped(req, MAX_SECRET_BYTES);
          } catch (e) {
            if (e instanceof TooLarge) return send(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
            throw e;
          }
          const value = body.toString('utf8').replace(/\r?\n$/, '');
          try {
            await opts.setSecret(m[1]!, m[2]!, value);
          } catch (e) {
            return send(res, 400, { error: opts.redactor.message(e) });
          }
          res.writeHead(204, { 'cache-control': 'no-store' });
          return res.end();
        }
        req.resume();
        send(res, 404, { error: 'not_found' });
      })().catch((e) => {
        opts.logger.log('error', 'Admin request failed', { error: opts.redactor.message(e) });
        if (!res.headersSent) send(res, 500, { error: 'internal' });
      });
    }),
  );
}
