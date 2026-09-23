import { httpRouter } from 'convex/server';
import { registerStaticRoutes } from '@convex-dev/static-hosting';
import { ConvexError } from 'convex/values';
import { httpAction } from './_generated/server';
import { components, internal } from './_generated/api';
import { sha256 } from './keys';

const http = httpRouter();

const STATUS: Record<string, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * The agent API: POST /api/agent
 *   Authorization: Bearer <key from Settings → Agents>
 *   { "agent": "claude-code@macbook", "action": "checkin", "args": { ... } }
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
    if (typeof b.agent !== 'string' || typeof b.action !== 'string') {
      return json({ error: { code: 'bad_request', message: 'Send { agent, action, args }' } }, 400);
    }
    const tokenHash = await sha256(token);
    try {
      if (b.action === 'doc_write') {
        const a = (b.args ?? {}) as { markdown?: unknown; mode?: unknown };
        if (typeof a.markdown !== 'string') return json({ error: { code: 'bad_request', message: 'markdown is required' } }, 400);
        const { docId, created } = await ctx.runMutation(internal.agentApi.prepareDocWrite, { tokenHash, agent: b.agent, args: b.args ?? {} });
        if (!created) {
          await ctx.runAction(internal.docsNode.writeMarkdown, { docId, markdown: a.markdown, mode: a.mode === 'append' ? 'append' : 'replace' });
        }
        return json({ result: { id: docId, created } });
      }
      const result = await ctx.runMutation(internal.agentApi.call, { tokenHash, agent: b.agent, action: b.action, args: b.args ?? {} });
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

// Everything else is the web app, with the SPA fallback to index.html.
registerStaticRoutes(http, components.staticHosting);

export default http;
