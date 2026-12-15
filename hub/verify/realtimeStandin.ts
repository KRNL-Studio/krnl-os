import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

/* Supabase Realtime for the verify instance, so two people in two browsers see each other's changes and
   presence as they would on os.krnl.studio. It speaks the part of the Phoenix protocol realtime-js uses
   (join, leave, heartbeat, a new pass, and broadcast, in text and in its binary form) on this server's
   /realtime/v1/websocket, and lets a client listen and send only where Realtime's policies would
   (atlas_listen and atlas_presence in supabase/atlas-provision.sql), with passes from /api/realtime-token.
   The server's change notices reach it in this process (ATLAS_REALTIME=local in server/handler.ts).
   Only on when the verify skill sets ATLAS_REALTIME=local, and never on Vercel. */

/** Where server/handler.ts hands a change notice to this process's stand-in. */
export const LOCAL_REALTIME = Symbol.for('atlas.verify.realtime');

type Claims = { atlas?: string; atlas_user?: string; atlas_workspaces?: Record<string, true>; exp?: number };
type Joined = { joinRef: string | null; self: boolean };
type Client = { ws: WebSocket; claims: Claims | null; topics: Map<string, Joined> };

export function realtimeStandIn(): Plugin {
  return {
    name: 'verify-realtime-standin',
    apply: 'serve',
    configureServer(server: ViteDevServer) {
      if (process.env.ATLAS_REALTIME !== 'local' || process.env.VERCEL || !server.httpServer) return;
      install(server);
    },
    // `up --built` serves the bundles with `vite preview`, and its pages need live updates as much.
    configurePreviewServer(server: PreviewServer) {
      if (process.env.ATLAS_REALTIME !== 'local' || process.env.VERCEL || !server.httpServer) return;
      install(server);
    },
  };
}

/** The pass's claims when its signature and lifetime hold, else null. */
export function readPass(token: unknown, secret: string, now = Date.now()): Claims | null {
  if (typeof token !== 'string') return null;
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) return null;
  const want = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  const got = Buffer.from(signature, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Claims;
    return claims.atlas === '1' && typeof claims.exp === 'number' && claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

/** atlas_listen: may a pass with these claims hear this topic? */
export function mayHear(claims: Claims | null, topic: string) {
  if (!claims) return false;
  const home = topic.split('-')[1] ?? '';
  if (topic.startsWith('atlas-g-')) return true;
  if (topic.startsWith('atlas-u')) return !!claims.atlas_user && home.slice(1) === claims.atlas_user;
  if (topic.startsWith('atlas-w') || topic.startsWith('atlas-p')) return !!claims.atlas_workspaces?.[home.slice(1)];
  return false;
}

/** atlas_presence: a client may send only on a workspace's presence topics. */
export function maySend(claims: Claims | null, topic: string) {
  return topic.startsWith('atlas-p') && mayHear(claims, topic);
}

function install(server: Pick<ViteDevServer | PreviewServer, 'httpServer' | 'middlewares'>) {
  const http = server.httpServer!;
  const secret = process.env.ATLAS_REALTIME_JWT_SECRET;
  if (!secret) throw new Error('ATLAS_REALTIME=local needs ATLAS_REALTIME_JWT_SECRET');
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<Client>();
  const send = (c: Client, msg: unknown[]) => c.ws.readyState === c.ws.OPEN && c.ws.send(JSON.stringify(msg));
  const reply = (c: Client, m: unknown[], status: 'ok' | 'error', response: Record<string, unknown> = {}) =>
    send(c, [m[0] ?? null, m[1] ?? null, m[2], 'phx_reply', { status, response }]);

  /** A broadcast on a topic ("realtime:atlas-…") to everyone joined there who may hear it. */
  const deliver = (full: string, event: string, payload: unknown, from?: Client) => {
    const topic = full.replace(/^realtime:/, '');
    for (const c of clients) {
      const joined = c.topics.get(full);
      if (!joined || (c === from && !joined.self) || !mayHear(c.claims, topic)) continue;
      send(c, [joined.joinRef, null, full, 'broadcast', { type: 'broadcast', event, payload }]);
    }
  };
  (globalThis as Record<symbol, unknown>)[LOCAL_REALTIME] = (topic: string, event: string, payload: unknown) =>
    deliver(`realtime:${topic}`, event, payload);

  const onText = (c: Client, m: unknown[]) => {
    const [, , full, event, payload] = m as [string | null, string | null, string, string, any];
    if (full === 'phoenix') return event === 'heartbeat' && reply(c, m, 'ok');
    const topic = String(full).replace(/^realtime:/, '');
    if (event === 'phx_join') {
      c.claims = readPass(payload?.access_token, secret) ?? c.claims;
      if (!payload?.config?.private || !mayHear(c.claims, topic))
        return reply(c, m, 'error', { reason: 'Unauthorized: you do not have permissions to read from this Channel topic' });
      c.topics.set(full, { joinRef: (m[0] as string | null) ?? null, self: !!payload.config.broadcast?.self });
      return reply(c, m, 'ok', { postgres_changes: [] });
    }
    if (event === 'access_token') {
      c.claims = readPass(payload?.access_token, secret);
      // A pass that no longer covers a topic ends the listening there, as Realtime does.
      for (const t of [...c.topics.keys()]) if (!mayHear(c.claims, t.replace(/^realtime:/, ''))) c.topics.delete(t);
      return;
    }
    if (event === 'phx_leave') {
      c.topics.delete(full);
      return reply(c, m, 'ok');
    }
    if (event === 'broadcast' && c.topics.has(full) && maySend(c.claims, topic)) {
      deliver(full, String(payload?.event ?? ''), payload?.payload, c);
      if (m[1]) reply(c, m, 'ok');
    }
  };

  /* A broadcast sent in realtime-js's binary form: kind 3, the lengths of the join ref, ref, topic, event and
     metadata, the payload's encoding (1 for JSON), those strings, then the payload. */
  const onBinary = (c: Client, buf: Buffer) => {
    if (buf[0] !== 3 || buf.length < 7) return;
    const [joinLen, refLen, topicLen, eventLen, metaLen, encoding] = [buf[1], buf[2], buf[3], buf[4], buf[5], buf[6]];
    let at = 7;
    const take = (n: number) => buf.subarray(at, (at += n)).toString();
    const joinRef = take(joinLen), ref = take(refLen), full = take(topicLen), event = take(eventLen);
    take(metaLen);
    if (encoding !== 1 || !c.topics.has(full) || !maySend(c.claims, full.replace(/^realtime:/, ''))) return;
    let payload: unknown;
    try {
      payload = JSON.parse(buf.subarray(at).toString());
    } catch {
      return;
    }
    deliver(full, event, payload, c);
    if (ref) send(c, [joinRef || null, ref, full, 'phx_reply', { status: 'ok', response: {} }]);
  };

  /* Realtime's broadcast endpoint, which a page posts its "bye" to as it closes (its socket may be gone before a
     message on it leaves): `{ messages: [{ topic, event, payload, private }] }`, with the pass as the bearer. */
  server.middlewares.use('/realtime/v1/api/broadcast', (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const claims = readPass(/^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1], secret);
      let messages: { topic?: unknown; event?: unknown; payload?: unknown; private?: unknown }[] = [];
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages?: unknown };
        if (Array.isArray(body.messages)) messages = body.messages as typeof messages;
      } catch {
        // Answered below, as nothing sent.
      }
      if (req.method !== 'POST' || !claims || !messages.length) {
        res.statusCode = claims ? 400 : 401;
        return res.end();
      }
      for (const m of messages) {
        if (m.private !== true || typeof m.topic !== 'string' || typeof m.event !== 'string' || !maySend(claims, m.topic)) continue;
        deliver(`realtime:${m.topic}`, m.event, m.payload);
      }
      res.statusCode = 202;
      res.end();
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const c: Client = { ws, claims: null, topics: new Map() };
    clients.add(c);
    ws.on('message', (data: RawData, binary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (binary) return onBinary(c, buf);
      try {
        const m = JSON.parse(buf.toString());
        if (Array.isArray(m)) onText(c, m);
      } catch {
        // Not a message this stand-in knows: ignored, as Realtime would close nothing over it either.
      }
    });
    ws.on('close', () => clients.delete(c));
  });
  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/realtime/v1/websocket') return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}
