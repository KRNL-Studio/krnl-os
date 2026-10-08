import { httpRouter } from 'convex/server';
import { ConvexError } from 'convex/values';
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { sha256 } from './keys';
import { READ_ACTIONS } from './agentApi';
import { limiter } from './agentLimits';

const http = httpRouter();

const STATUS: Record<string, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const rateLimited = (retryAfter: number | undefined, reads = false) => {
  const seconds = Math.max(1, Math.ceil((retryAfter ?? 1000) / 1000));
  const message = `Too many ${reads ? 'reads' : 'calls'}; try again in ${seconds}s${reads ? '. Use the live feed instead of polling.' : ''}`;
  return json({ error: { code: 'rate_limited', message } }, 429, { 'Retry-After': String(seconds) });
};

/**
 * The agent API: POST /api/agent
 *   Authorization: Bearer <key from Settings → Agents, or a run's own token>
 *   { "agent": "claude-code@macbook", "action": "checkin", "args": { ... } }
 * A run's token speaks only as its run's agent, so "agent" may be left out with one.
 * Answers { result } or { error: { code, message } }.
 */
http.route({
  path: '/api/agent',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization') ?? '';
    const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    if (!token) return json({ error: { code: 'unauthorized', message: 'Send the key as "Authorization: Bearer <key>"' } }, 401);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const b = (body ?? {}) as { agent?: unknown; action?: unknown; args?: unknown };
    // A run's own token is its agent, so it may leave the name out; a device key must give one.
    if ((b.agent !== undefined && typeof b.agent !== 'string') || typeof b.action !== 'string') {
      return json({ error: { code: 'bad_request', message: 'Send { agent, action, args }' } }, 400);
    }
    const agent = typeof b.agent === 'string' ? b.agent : '';
    const tokenHash = await sha256(token);
    try {
      if (['doc_read', 'doc_write', 'doc_restore', 'knowledge_import', 'knowledge_export', 'knowledge_restore'].includes(b.action)) {
        const { ok, retryAfter } = await limiter.limit(ctx, ['doc_read', 'knowledge_export'].includes(b.action) ? 'agentRead' : 'agentWrite', { key: tokenHash });
        if (!ok) return rateLimited(retryAfter);
        return json({ result: await ctx.runAction(internal.knowledgeTransport.call, { tokenHash, agent, action: b.action, args: b.args ?? {} }) });
      }
      const call = { tokenHash, agent, action: b.action, args: b.args ?? {} };
      if (READ_ACTIONS.has(b.action)) {
        // Reads run as a query (no writes). Throttled per key, so a runaway poll loop cannot eat the plan.
        const { ok, retryAfter } = await limiter.limit(ctx, 'agentRead', { key: tokenHash });
        if (!ok) return rateLimited(retryAfter, true);
        const r = await ctx.runQuery(internal.agentApi.read, call);
        if (!r.needsMember) return json({ result: r.result });
      }
      const result = await ctx.runMutation(internal.agentApi.call, call);
      if (b.action === 'summon' && result && typeof result === 'object' && 'error' in result) {
        const refusal = result as { error: { code: string; message: string } };
        return json(refusal, STATUS[refusal.error.code] ?? 400);
      }
      return json({ result });
    } catch (e) {
      if (e instanceof ConvexError) {
        const d = e.data as { code?: string; message?: string };
        return json({ error: { code: d.code ?? 'error', message: d.message ?? 'Failed' } }, STATUS[d.code ?? ''] ?? 400);
      }
      console.error(e);
      return json({ error: { code: 'server_error', message: 'Something went wrong on the server' } }, 500);
    }
  }),
});

/**
 * Import history: POST /api/history { sessions: [...] } with the same device key.
 * The CLI (atlas-history.mjs) sends compact messages; with an `op` it also reads
 * and writes labels (atlas-history-label.mjs). See history.ts.
 */
http.route({
  path: '/api/history',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({ error: { code: 'unauthorized', message: 'Send the key as "Authorization: Bearer <key>"' } }, 401);
    let body: { op?: string; sessions?: unknown; limit?: number; idleMs?: number; written?: unknown; judged?: unknown; states?: unknown; reproject?: unknown; retopic?: unknown };
    try {
      body = ((await req.json()) ?? {}) as typeof body;
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const op = body.op ?? 'ingest';
    if (op === 'ingest' && !Array.isArray(body.sessions)) return json({ error: { code: 'bad_request', message: 'Send { sessions: [...] }' } }, 400);
    try {
      const tokenHash = await sha256(token);
      // Labels: the CLI reads what needs writing or judging and sends the results back (atlas-history-label.mjs).
      const result =
        op === 'ingest'
          ? await ctx.runMutation(internal.history.ingestWithKey, { tokenHash, sessions: body.sessions as never })
          : await ctx.runMutation(internal.history.labelOp, { tokenHash, op, limit: body.limit, idleMs: body.idleMs, written: body.written as never, judged: body.judged as never, states: body.states as never, reproject: body.reproject as never, retopic: body.retopic as never });
      return json({ result });
    } catch (e) {
      if (e instanceof ConvexError) {
        const d = e.data as { code?: string; message?: string };
        return json({ error: { code: d.code ?? 'error', message: d.message ?? 'Failed' } }, STATUS[d.code ?? ''] ?? 400);
      }
      // A malformed batch fails validation before it reaches the mutation body.
      return json({ error: { code: 'bad_request', message: e instanceof Error ? e.message.split('\n')[0].slice(0, 300) : 'Bad batch' } }, 400);
    }
  }),
});

/**
 * Connect a device: POST /api/pair { code, device, found }
 * Trades the one-time code from Agents → Connect a device for the device's key.
 */
http.route({
  path: '/api/pair',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    let b: { code?: unknown; device?: unknown; found?: unknown };
    try {
      b = ((await req.json()) ?? {}) as typeof b;
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    if (typeof b.code !== 'string' || typeof b.device !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(b.device)) {
      return json({ error: { code: 'bad_request', message: 'Send { code, device }' } }, 400);
    }
    const found = (Array.isArray(b.found) ? b.found : [])
      .filter((f): f is { name: string; ready: boolean; note?: string } => typeof f?.name === 'string' && typeof f?.ready === 'boolean')
      .map((f) => ({ name: f.name.slice(0, 40), ready: f.ready, ...(typeof f.note === 'string' ? { note: f.note.slice(0, 200) } : {}) }));
    const r = await ctx.runMutation(internal.keys.redeemPairing, { code: b.code.slice(0, 40), device: b.device, found });
    if (!r.ok) return json({ error: { code: 'forbidden', message: r.error } }, 403);
    // Everything an agent needs to start, so a hosted bot can connect from this one reply.
    const origin = new URL(req.url).origin;
    return json({
      result: {
        key: r.key,
        workspace: r.workspace,
        agent: r.label,
        mcp: { url: `${origin}/api/mcp`, headers: { Authorization: `Bearer ${r.key}`, 'X-Atlas-Agent': r.label } },
        api: { url: `${origin}/api/agent`, body: { agent: r.label, action: 'checkin', args: { doing: 'Joined Atlas' } } },
        next: `Keep the key secret. Connect over MCP with the url and headers above, or POST the api body to the api url with "Authorization: Bearer <key>". Start with checkin, as "${r.label}".`,
      },
    });
  }),
});

export default http;
