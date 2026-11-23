import { httpRouter } from 'convex/server';
import { ConvexError } from 'convex/values';
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { sha256 } from './keys';
import type { SessionRef } from './lib/sessionRoute';
import { page as formPage } from './databaseFormHttp';
import { digest, gh, githubConfig, GitHubExchangeInterrupted, userToken, readState, verifySignature, GITHUB_SESSION_COOKIE, GITHUB_SETUP_COOKIE, readGithubSession, verifySetupCookie } from './lib/github';
import { githubSessionActive, readCookie } from '../server/session';
import { devmodeKeys, mintPass, passIssuer } from './lib/devmodePass';
import { BASELINE_HEADERS } from '../shared/securityHeaders';
import { INVALID_ARGUMENT_FIELD, validArgumentFields, wellFormedJsonStrings } from '../shared/agentArgs';
import { EVENTS_PATH, verifyEvent, whatsTrueHandOff } from './lib/whatsTrue';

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

/** The calling session (liveSessions.ts): undefined when none is sent, false when it is malformed. */
function sessionOf(raw: unknown): SessionRef | undefined | false {
  if (raw === undefined || raw === null) return undefined;
  const s = raw as Record<string, unknown>;
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(s).some((k) => !['cli', 'id', 'cwd'].includes(k))) return false;
  if ((s.cli !== 'claude' && s.cli !== 'codex') || typeof s.id !== 'string') return false;
  if (s.cwd !== undefined && typeof s.cwd !== 'string') return false;
  return { cli: s.cli, id: s.id, ...(typeof s.cwd === 'string' ? { cwd: s.cwd.slice(0, 500) } : {}) };
}

/**
 * The agent API: POST /api/agent
 *   Authorization: Bearer <key from Settings → Agents, or a run's own token>
 *   { "agent": "claude-code@macbook", "action": "checkin", "args": { ... } }
 * The MCP server on a device adds "session": { "cli": "claude", "id": "<Claude Code's session id>", "cwd" }.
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
      if (!wellFormedJsonStrings(body)) throw new SyntaxError('Invalid JSON string');
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const b = (body ?? {}) as { agent?: unknown; action?: unknown; args?: unknown; session?: unknown };
    // A run's own token is its agent, so it may leave the name out; a device key must give one.
    if ((b.agent !== undefined && typeof b.agent !== 'string') || typeof b.action !== 'string') {
      return json({ error: { code: 'bad_request', message: 'Send { agent, action, args }' } }, 400);
    }
    const session = sessionOf(b.session);
    if (session === false)
      return json({ error: { code: 'bad_request', message: 'session must be { cli: "claude" or "codex", id, cwd? }' } }, 400);
    if (!validArgumentFields(b.args)) return json({ error: { code: 'bad_request', message: INVALID_ARGUMENT_FIELD } }, 400);
    const agent = typeof b.agent === 'string' ? b.agent : '';
    const tokenHash = await sha256(token);
    try {
      const r = await ctx.runAction(internal.agentDispatch.dispatch, {
        tokenHash,
        agent,
        action: b.action,
        args: b.args ?? {},
        ...(session ? { session } : {}),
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
      claude?: boolean;
      jev?: boolean;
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
              claude: typeof body.claude === 'boolean' ? body.claude : undefined,
              jev: typeof body.jev === 'boolean' ? body.jev : undefined,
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
      const text = await readPairBody(req);
      if (text === null) return json({ error: { code: 'bad_request', message: 'Request body is too large' } }, 413);
      b = pairJson(text) ?? {};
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
    // Everything an agent needs to start, in this one reply. An invited key speaks as its one name; a device's key as a tool at the device (kob-479).
    const [origin, agent] = [new URL(req.url).origin, r.invited ? r.label : `agent@${b.device.toLowerCase()}`];
    return json({
      result: {
        key: r.key,
        workspace: r.workspace,
        agent,
        mcp: { url: `${origin}/api/mcp`, headers: { 'Authorization': `Bearer ${r.key}`, 'X-Atlas-Agent': agent } },
        api: {
          url: `${origin}/api/agent`,
          body: { agent, action: 'checkin', args: { doing: 'Joined KRNL OS' } },
        },
        next: `Keep the key secret. Connect over MCP with the url and headers above, or POST the api body to the api url with "Authorization: Bearer <key>". Start with checkin, as "${agent}".`,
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
    const raw = url.searchParams.get('state'), state = c ? readState(c.webhookSecret, raw) : null;
    // Changed on GitHub's side (a repository added or removed), or a stale link: nothing to do here.
    const session = c && readGithubSession(c.webhookSecret, readCookie(req, GITHUB_SESSION_COOKIE));
    const home = () => new Response(null, { status: 302, headers: { location: '/' } });
    if (!c || !state?.nonce || !raw || !session || !verifySetupCookie(c.webhookSecret, raw, session, readCookie(req, GITHUB_SETUP_COOKIE)) || !(await githubSessionActive(session))) return home();
    const back = (outcome: string) =>
      new Response(null, { status: 302, headers: { location: `/w/${state.w}/p/${state.p}/changelog?github=${outcome}` } });
    const installationId = Number(url.searchParams.get('installation_id'));
    const code = url.searchParams.get('code');
    if (!Number.isSafeInteger(installationId) || installationId <= 0 || !code) return back('failed');
    const scope = {
      workspaceId: state.w, memberId: state.m, projectId: state.p, exchange: state.nonce + '/' + installationId,
    };
    try {
      const phase = await ctx.runMutation(internal.github.beginSetupExchange, scope);
      if (phase !== 'started') return back(phase);
      const token = await userToken(c, code);
      type Installation = { id: number; account?: { login?: string; type?: string } | null };
      let found: Installation | undefined;
      for (let page = 1; page <= 5 && !found; page++) {
        const r = await gh<{ installations: Installation[] }>(`/user/installations?per_page=100&page=${page}`, token);
        found = r.installations.find((i) => i.id === installationId);
        if (r.installations.length < 100) break;
      }
      if (!found) {
        await ctx.runMutation(internal.github.finishSetupExchange, { ...scope, interrupted: false });
        return back('not-yours');
      }
      if (!(await githubSessionActive(session))) {
        await ctx.runMutation(internal.github.finishSetupExchange, { ...scope, interrupted: true });
        return home();
      }
      await ctx.runMutation(internal.github.saveInstallation, {
        workspaceId: state.w,
        memberId: state.m,
        installationId,
        account: found.account?.login ?? String(installationId),
        accountType: found.account?.type ?? 'User',
        setup: { projectId: scope.projectId, exchange: scope.exchange },
      });
      return back('connected');
    } catch (e) {
      const interrupted = e instanceof GitHubExchangeInterrupted
        || (e instanceof ConvexError && (e.data as { code?: string }).code === 'github_connection_interrupted');
      await ctx.runMutation(internal.github.finishSetupExchange, { ...scope, interrupted }).catch(() => {});
      if (interrupted) return back('interrupted');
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

/**
 * Dev mode's frame: GET /api/devmode/frame?site=<id>
 * The page the dev mode overlay (src/devmode/embed/overlay.ts) embeds to talk to KRNL OS. Only the site's own origins may
 * frame it, so the browser refuses it anywhere else; vercel.json leaves this path out of the
 * site-wide policy (shared/securityHeaders.ts), so it carries the baseline headers itself. Everything it does is in
 * src/devmode/embed/frame.ts.
 */
http.route({
  path: '/api/devmode/frame',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...BASELINE_HEADERS };
    const turn = await ctx.runMutation(internal.publicLimits.take, { page: 'devmodeFrame' });
    if (!turn.ok)
      return new Response('Too many requests. Wait a minute and try again.', {
        status: 429,
        headers: { ...headers, 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'retry-after': String(Math.ceil(turn.retryAfter / 1000)) },
      });
    const site = await ctx.runQuery(internal.devmode.frameSite, { siteId: new URL(req.url).searchParams.get('site') ?? '' });
    if (!site) return new Response('Dev mode is not set up for this site.', { status: 404, headers: { ...headers, 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" } });
    const data = JSON.stringify(site).replace(/</g, '\\u003c');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>KRNL OS dev mode</title></head><body><script type="application/json" id="krnl-site">${data}</script><script src="/devmode-frame.js"></script></body></html>`;
    const csp = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      `frame-ancestors ${site.origins.join(' ')}`,
    ].join('; ');
    return new Response(html, { headers: { ...headers, 'content-security-policy': csp } });
  }),
});

/**
 * Dev mode's calls: POST /api/devmode/call
 *   Authorization: Bearer krnl_dev_…   (the token the frame got when its member approved it)
 *   { "origin": "https://app.example.com", "action": "hello" | "pins" | "upload" | "file" | "pass" | "disconnect", "args": { … } }
 * Answers { result } or { error: { code, message } }. Only the frame calls it, from KRNL OS's own origin.
 * "pass" answers { token, expiresAt }: a pass for the app's own dev mode (lib/devmodePass.ts).
 */
http.route({
  path: '/api/devmode/call',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const token = /^Bearer\s+(krnl_dev_\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({ error: { code: 'unauthorized', message: 'Connect dev mode first' } }, 401);
    let b: { origin?: unknown; action?: unknown; args?: unknown };
    try {
      b = (await req.json()) ?? {};
    } catch {
      return json({ error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    if (typeof b.origin !== 'string' || typeof b.action !== 'string')
      return json({ error: { code: 'bad_request', message: 'Send { origin, action, args }' } }, 400);
    const call = { tokenHash: await sha256(token), origin: b.origin, action: b.action, args: b.args ?? {} };
    try {
      const r: { result?: unknown; error?: { code: string; message: string }; retryAfter?: number } =
        b.action === 'pass'
          ? await ctx.runMutation(internal.devmode.framePass, { tokenHash: call.tokenHash, origin: call.origin })
          : ['hello', 'pins'].includes(b.action)
            ? await ctx.runQuery(internal.devmode.frameRead, call)
            : await ctx.runMutation(internal.devmode.frameWrite, call);
      if (r.error) return json({ error: r.error }, STATUS[r.error.code] ?? 400, r.retryAfter ? { 'Retry-After': String(Math.ceil(r.retryAfter / 1000)) } : {});
      if (b.action !== 'pass') return json({ result: r.result });
      // Signed here, after the member's access was checked; the key never reaches the database layer.
      const keys = await devmodeKeys();
      if (!keys) return json({ error: { code: 'not_configured', message: 'This KRNL OS does not issue dev mode passes yet' } }, 503);
      const who = r.result as { member: string; site: string; origin: string };
      return json({ result: await mintPass(keys, { issuer: passIssuer(req), audience: who.origin, member: who.member, site: who.site }) }, 200, { 'cache-control': 'no-store' });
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
 * Dev mode's public keys: GET /.well-known/devmode-jwks.json
 * What an app's @krnl/devmode checks passes against (lib/devmodePass.ts). Only public halves, so
 * anyone may read it; an empty set when this KRNL OS issues no passes.
 */
http.route({
  path: '/.well-known/devmode-jwks.json',
  method: 'GET',
  handler: httpAction(async () => {
    try {
      const keys = await devmodeKeys();
      return json(keys?.jwks ?? { keys: [] }, 200, { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
    } catch (e) {
      console.error(e);
      return json({ error: 'Dev mode keys are not set up correctly' }, 503, { 'cache-control': 'no-store' });
    }
  }),
});

/**
 * Events from what's true? (docs/whats-true.md): a project's doc went stale, or its stale record was cleared or
 * dismissed. Signed with WHATS_TRUE_SECRET over "<timestamp>.<body>" and good for five minutes. whatsTrue.receive
 * acts once per event and answers a repeat as it answered the first.
 */
const EVENT_MAX_BYTES = 1_000_000;
http.route({
  path: EVENTS_PATH,
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const found = whatsTrueHandOff();
    if (!found.ok) return json({ ok: false, error: { code: 'not_configured', message: "what's true? is not set up here" } }, 404);
    if (Number(req.headers.get('content-length') ?? 0) > EVENT_MAX_BYTES) return json({ ok: false, error: { code: 'too_large', message: 'Too large' } }, 413);
    const body = await req.text();
    if (body.length > EVENT_MAX_BYTES) return json({ ok: false, error: { code: 'too_large', message: 'Too large' } }, 413);
    if (!verifyEvent(found.secrets, req.headers.get('x-whats-true-timestamp'), req.headers.get('x-whats-true-signature'), body))
      return json({ ok: false, error: { code: 'unauthorized', message: 'Bad signature' } }, 401);
    let event: unknown;
    try {
      event = JSON.parse(body);
    } catch {
      return json({ ok: false, error: { code: 'bad_request', message: 'Body must be JSON' } }, 400);
    }
    const result = await ctx.runMutation(internal.whatsTrue.receive, { event });
    return json(result.body, result.status, { 'cache-control': 'no-store' });
  }),
});

const PAIR_BODY_LIMIT = 2 * 1024 * 1024;

async function readPairBody(req: Request): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > PAIR_BODY_LIMIT) {
        void reader.cancel().catch(() => {});
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    reader.releaseLock();
  }
}

/** Apply the native JSON reader's string, nesting and finite number rules to the entire body. */
function pairJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  let depth = 0;
  for (const [token] of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token.startsWith('"')) {
      // Each token is a complete JSON string, so overwritten keys and unused values are checked too.
      if (/[\uD800-\uDFFF]/u.test(JSON.parse(token) as string)) throw new Error('Unpaired JSON surrogate');
    } else if (token === '{' || token === '[') {
      if (++depth >= 128) throw new Error('JSON depth limit');
    } else if (token === '}' || token === ']') {
      depth--;
    } else if (!Number.isFinite(Number(token))) throw new Error('JSON number out of range');
  }
  return value;
}

export default http;
