import { httpRouter } from 'convex/server';
import { ConvexError } from 'convex/values';
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { sha256 } from './keys';
import { page as formPage } from './databaseFormHttp';
import { digest, gh, githubConfig, userToken, readState, verifySignature } from './lib/github';

const http = httpRouter();
http.route({ pathPrefix: '/api/forms/', method: 'GET', handler: formPage });
http.route({ pathPrefix: '/api/forms/', method: 'POST', handler: formPage });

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
    if (!token)
      return json({ error: { code: 'unauthorized', message: 'Send the key as "Authorization: Bearer <key>"' } }, 401);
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
      const r = await ctx.runAction(internal.agentDispatch.dispatch, {
        tokenHash,
        agent,
        action: b.action,
        args: b.args ?? {},
      });
      if ('error' in r)
        return json({ error: r.error }, r.status, r.retryAfter ? { 'Retry-After': String(r.retryAfter) } : {});
      return json({ result: r.result });
    } catch (e) {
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
    if (!token)
      return json({ error: { code: 'unauthorized', message: 'Send the key as "Authorization: Bearer <key>"' } }, 401);
    let body: {
      op?: string;
      sessions?: unknown;
      limit?: number;
      idleMs?: number;
      written?: unknown;
      judged?: unknown;
      states?: unknown;
      reproject?: unknown;
      retopic?: unknown;
    };
    try {
      body = (await req.json()) ?? {};
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const op = body.op ?? 'ingest';
    if (op === 'ingest' && !Array.isArray(body.sessions))
      return json({ error: { code: 'bad_request', message: 'Send { sessions: [...] }' } }, 400);
    try {
      const tokenHash = await sha256(token);
      // Labels: the CLI reads what needs writing or judging and sends the results back (atlas-history-label.mjs).
      const result =
        op === 'ingest'
          ? await ctx.runMutation(internal.history.ingestWithKey, { tokenHash, sessions: body.sessions as never })
          : await ctx.runMutation(internal.history.labelOp, {
              tokenHash,
              op,
              limit: body.limit,
              idleMs: body.idleMs,
              written: body.written as never,
              judged: body.judged as never,
              states: body.states as never,
              reproject: body.reproject as never,
              retopic: body.retopic as never,
            });
      return json({ result });
    } catch (e) {
      if (e instanceof ConvexError) {
        const d = e.data as { code?: string; message?: string };
        return json(
          { error: { code: d.code ?? 'error', message: d.message ?? 'Failed' } },
          STATUS[d.code ?? ''] ?? 400,
        );
      }
      // A malformed batch fails validation before it reaches the mutation body.
      return json(
        {
          error: {
            code: 'bad_request',
            message: e instanceof Error ? e.message.split('\n')[0].slice(0, 300) : 'Bad batch',
          },
        },
        400,
      );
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
      b = (await req.json()) ?? {};
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    if (typeof b.code !== 'string' || typeof b.device !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(b.device)) {
      return json({ error: { code: 'bad_request', message: 'Send { code, device }' } }, 400);
    }
    const found = (Array.isArray(b.found) ? b.found : [])
      .filter(
        (f): f is { name: string; ready: boolean; note?: string } =>
          typeof f?.name === 'string' && typeof f?.ready === 'boolean',
      )
      .map((f) => ({
        name: f.name.slice(0, 40),
        ready: f.ready,
        ...(typeof f.note === 'string' ? { note: f.note.slice(0, 200) } : {}),
      }));
    const r = await ctx.runMutation(internal.keys.redeemPairing, {
      code: b.code.slice(0, 40),
      device: b.device,
      found,
    });
    if (!r.ok) return json({ error: { code: 'forbidden', message: r.error } }, 403);
    // Everything an agent needs to start, so a hosted bot can connect from this one reply.
    const origin = new URL(req.url).origin;
    return json({
      result: {
        key: r.key,
        workspace: r.workspace,
        agent: r.label,
        mcp: { url: `${origin}/api/mcp`, headers: { 'Authorization': `Bearer ${r.key}`, 'X-Atlas-Agent': r.label } },
        api: {
          url: `${origin}/api/agent`,
          body: { agent: r.label, action: 'checkin', args: { doing: 'Joined KRNL OS' } },
        },
        next: `Keep the key secret. Connect over MCP with the url and headers above, or POST the api body to the api url with "Authorization: Bearer <key>". Start with checkin, as "${r.label}".`,
      },
    });
  }),
});

/**
 * GitHub sends people back here after installing the Atlas GitHub App (docs/github.md), with
 * the signed state Atlas gave them, the installation, and a code that speaks as them. The code
 * is how Atlas knows the installation is theirs to connect; without it anyone could claim one.
 */
http.route({
  path: '/api/github/setup',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const url = new URL(req.url);
    const c = githubConfig();
    const state = c ? readState(c.webhookSecret, url.searchParams.get('state')) : null;
    // Changed on GitHub's side (a repository added or removed), or a stale link: nothing to do here.
    if (!c || !state) return new Response(null, { status: 302, headers: { location: '/' } });
    const back = (outcome: string) =>
      new Response(null, { status: 302, headers: { location: `/w/${state.w}/p/${state.p}/changelog?github=${outcome}` } });
    const installationId = Number(url.searchParams.get('installation_id'));
    const code = url.searchParams.get('code');
    if (!Number.isSafeInteger(installationId) || installationId <= 0 || !code) return back('failed');
    try {
      const token = await userToken(c, code);
      type Installation = { id: number; account?: { login?: string; type?: string } | null };
      let found: Installation | undefined;
      for (let page = 1; page <= 5 && !found; page++) {
        const r = await gh<{ installations: Installation[] }>(`/user/installations?per_page=100&page=${page}`, token);
        found = r.installations.find((i) => i.id === installationId);
        if (r.installations.length < 100) break;
      }
      if (!found) return back('not-yours');
      await ctx.runMutation(internal.github.saveInstallation, {
        workspaceId: state.w,
        memberId: state.m,
        installationId,
        account: found.account?.login ?? String(installationId),
        accountType: found.account?.type ?? 'User',
      });
      return back('connected');
    } catch (e) {
      console.error(e);
      return back(e instanceof ConvexError && (e.data as { code?: string }).code === 'conflict' ? 'taken' : 'failed');
    }
  }),
});

/** GitHub webhooks for the Atlas GitHub App. Nothing is read before the signature checks out. */
http.route({
  path: '/api/github/webhook',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const secret = process.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) return json({ error: { code: 'not_configured', message: 'GitHub is not set up' } }, 503);
    const body = await req.text();
    if (!verifySignature(secret, body, req.headers.get('x-hub-signature-256')))
      return json({ error: { code: 'unauthorized', message: 'Bad signature' } }, 401);
    const event = req.headers.get('x-github-event') ?? '';
    const delivery = req.headers.get('x-github-delivery') ?? '';
    if (event === 'ping') return json({ result: 'pong' });
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const d = digest(event, payload as Record<string, unknown>);
    if (!d || !delivery) return json({ result: 'ignored' }, 202);
    await ctx.runMutation(internal.github.ingest, { delivery: delivery.slice(0, 100), event: d });
    return json({ result: 'ok' });
  }),
});

export default http;
