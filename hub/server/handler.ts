// Everything under /api, framework-free: (Request) => Response.
//
//   POST /api/rpc          the app's queries, mutations and actions (a batch of calls)
//   POST /api/agent        the agent API      ┐
//   POST /api/history      history import     ├ convex/http.ts, unchanged
//   POST /api/pair         device pairing     ┘
//   POST /api/storage/upload, GET /api/storage/:id   file storage
//   POST /api/client-error an error the browser caught (convex/clientErrors.ts)
//   GET  /api/jobs         run scheduled functions that are due (cron)
import { convexToJson, jsonToConvex } from 'convex/values';
import postgres from 'postgres';
import { createHash } from 'node:crypto';
import { identify } from './auth';
import { handleSession } from './session';
import { handleSso, ssoBackend } from './sso';
import { realtimePass } from './realtime';
import { agentTopicAccess, authorizedDepsOf, cleanupWriteReceipts, configure, newRoot, topicAccess, type TopicAccess, runAction, runDueJobs, runHttp, runMutation, runQuery, writesOf, type Root } from './engine/runtime';
import { cleanupExpiredUploads, fileStorage, handleAttachment, handleUpload, serveFile, sweepFiles } from './files';
import { backupFromEnv, handleBackup } from './backup';
import { blobsFromEnv, type Blobs } from './blobs';
import { handleMcp, type McpTool } from './mcp';
import { clientAddress } from './clientAddress';
import { purgeRpcCalls, rpcCaller, takeRpcCalls } from './rpcLimit';
import { requestIdOf, withRequestId } from './requestLog';
import { databaseReachable, engineSchema } from './engine/runtime';
import { configuredMcpOrigin, mcpResource } from './mcpConfig';
import { checkConfig } from './configCheck';
import { deployedCommit } from './version';
import { callersOwn, handleClientError, reportServerError } from './clientErrors';
import { createTools } from '../public/agent/atlas-tools.mjs';
import { legacyTools } from '../shared/coreOnlyTools';
import { isDocsTool } from '../convex/lib/whatsTrue';
import { githubSetupCookie } from '../convex/lib/github';
import { appModules, moduleLoaders } from './modules';
import { FROZEN_MESSAGE, writesFrozen } from './freeze';

// `atlas` in every deployment. Tests set ATLAS_SCHEMA so each run boots on its own schema and
// never resets one another suite is using. It is spliced into SQL, so only a plain name is accepted.
const SCHEMA = process.env.ATLAS_SCHEMA ?? 'atlas';
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(SCHEMA)) throw new Error(`Invalid ATLAS_SCHEMA: ${SCHEMA}`);
let sql: postgres.Sql<Record<string, never>> | null = null;
// Where file bytes go: R2 when its variables are set, Postgres otherwise (see server/blobs.ts).
let blobs: Blobs | null = null;

function boot() {
  if (sql) return sql;
  const url = process.env.ATLAS_DATABASE_URL;
  const secret = process.env.ATLAS_TOPIC_SECRET;
  if (!url || !secret) throw new Error('ATLAS_DATABASE_URL and ATLAS_TOPIC_SECRET must be set');
  sql = postgres(url, {
    prepare: false,
    max: 4,
    idle_timeout: 20,
    connect_timeout: 10,
    // realtime.send reports a notice it could not send only as a warning, so warnings are logged: a lost notice
    // leaves runners and open pages unaware of a change, with nothing else to show for it.
    onnotice: (n) => {
      if (n.severity === 'WARNING') console.warn(`[postgres] ${n.message}`);
    },
  });
  blobs = blobsFromEnv(process.env, sql, SCHEMA);
  configure({
    sql,
    modules: moduleLoaders(),
    topicSecret: secret,
    schema: SCHEMA,
    storage: fileStorage(sql, SCHEMA, secret, blobs),
    // A plain local Postgres has no Realtime: changes are simply not announced. The verify instance has a
    // stand-in for it in this process (hub/verify/realtimeStandin.ts), which is handed each notice.
    ...(process.env.ATLAS_REALTIME === 'off' ? { notify: async () => {} } : {}),
    ...(process.env.ATLAS_REALTIME === 'local' && !process.env.VERCEL ? { notify: localNotify } : {}),
  });
  return sql;
}

/** A change notice for the verify instance's Realtime stand-in, which listens in this process. */
async function localNotify(_tx: unknown, topic: string, tables: string[]) {
  const deliver = (globalThis as Record<symbol, unknown>)[Symbol.for('atlas.verify.realtime')];
  if (typeof deliver === 'function') deliver(topic, 'changed', { tables });
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

/** A route that writes outside the engine, while writes are frozen for the move (server/freeze.ts). */
const frozenResponse = () => json({ error: FROZEN_MESSAGE, frozen: true }, 503, { 'retry-after': '600' });

/** `opId` is a browser write's id: resent with the same id, it returns the first result (SEC-11). */
type Call = { kind: 'query' | 'mutation' | 'action'; path: string; args?: unknown; opId?: unknown };
const OP_ID = /^[A-Za-z0-9_-]{16,64}$/;

async function isPublic(call: Call): Promise<boolean> {
  // `users:me:anything` is not a function: the engine would run users:me, and the whole path would be what
  // the error digest shows of a failure (KOB-39).
  const parts = call.path.split(':');
  if (parts.length > 2) return false;
  const [modulePath, name = 'default'] = parts;
  const load = (appModules as Record<string, () => Promise<Record<string, any>>>)[modulePath];
  if (!load) return false;
  const fn = (await load())[name];
  if (!fn?.isPublic) return false;
  return call.kind === 'query' ? !!fn.isQuery : call.kind === 'mutation' ? !!fn.isMutation : !!fn.isAction;
}

function errorBody(e: unknown) {
  const err = e as { data?: unknown; message?: string };
  if (e && typeof e === 'object' && Symbol.for('ConvexError') in e) {
    return { status: 'error', errorMessage: err.message ?? 'Error', errorData: convexToJson((err.data ?? null) as never) };
  }
  console.error(e);
  return { status: 'error', errorMessage: 'Server Error' };
}

async function runCall(root: Root, call: Call) {
  if (!call || typeof call.path !== 'string' || !['query', 'mutation', 'action'].includes(call.kind)) return { status: 'error', errorMessage: 'Bad call' };
  if (!(await isPublic(call))) return { status: 'error', errorMessage: `Could not find public function for '${call.path}'` };
  const args = (call.args === undefined ? {} : jsonToConvex(call.args as never)) as Record<string, any>;
  const path = { component: '', udfPath: call.path };
  if (call.opId !== undefined && (call.kind !== 'mutation' || typeof call.opId !== 'string' || !OP_ID.test(call.opId))) return { status: 'error', errorMessage: 'Bad call' };
  // Receipts are kept per caller, so one person's id never returns another's result.
  const receipt = typeof call.opId === 'string' ? { owner: root.identity?.tokenIdentifier ?? '', opId: call.opId } : undefined;
  try {
    const value = call.kind === 'query' ? await runQuery(root, path, args) : call.kind === 'mutation' ? await runMutation(root, path, args, undefined, receipt) : await runAction(root, path, args);
    return { status: 'success', value: convexToJson(value as never), deps: call.kind === 'query' ? ([] as { topic: string; tables: string[] }[]) : undefined, writes: call.kind === 'query' ? undefined : await writesOf(root) };
  } catch (e) {
    // An error the function threw on purpose (ConvexError) is the app talking. Anything else is a bug or an outage.
    if (!(e && typeof e === 'object' && Symbol.for('ConvexError') in e) && !callersOwn(root.identity, e)) root.background.push(reportServerError(call.path, e));
    return errorBody(e);
  }
}

export type HandlerOptions = {
  waitUntil?: (p: Promise<unknown>) => void;
  /** The socket's address, where the server reports one (npm run dev). Vercel uses its forwarded header. */
  remoteAddress?: string | null;
};

const withoutAgentArg = (tool: McpTool): McpTool => {
  const properties = { ...(tool.inputSchema.properties as Record<string, unknown>) };
  delete properties.agent;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties, required: ((tool.inputSchema.required as string[]) ?? []).filter((key) => key !== 'agent') } };
};

/** The search/fetch pair that ChatGPT's knowledge connectors and deep research call. */
const KNOWLEDGE_PAIR: McpTool[] = [
  {
    name: 'search',
    description: "Search the user's KRNL OS knowledge base (documents, database rows, chat, issues, boards). Returns result ids for fetch.",
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    action: 'search',
    readOnly: true,
  },
  {
    name: 'fetch',
    description: 'Read the full text of one KRNL OS search result by its id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    action: 'fetch',
    readOnly: true,
  },
];

/** Tools the device kit runs itself, because they read a local file. */
const LOCAL_FILE_TOOLS = new Set(['board_image', 'db_row_file']);
/** For an agent: search/fetch and the kit's whole catalog, named by the key or the connection instead
 *  of an `agent` argument. Not the uploads, which read a local file, nor the owner's history. */
let agentCatalog: McpTool[] | null = null;
function agentTools(): McpTool[] {
  return (agentCatalog ??= [
    ...KNOWLEDGE_PAIR,
    ...legacyTools(createTools())
      .filter((tool) => !LOCAL_FILE_TOOLS.has(tool.action) && !/history/.test(tool.action))
      .map(withoutAgentArg),
  ]);
}

/** The remote MCP catalog for a person's connection: search/fetch and the local kit's tools without
 *  its device `agent` name. Built once per instance. */
let remoteCatalog: McpTool[] | null = null;
function remoteTools(): McpTool[] {
  return (remoteCatalog ??= [...KNOWLEDGE_PAIR, ...legacyTools(createTools()).map(withoutAgentArg).map(withoutPrepare)]);
}

/** A person's connection cannot store a query's formula and rollup values (agentApi.ts, remoteMember), so its
 *  db_query neither takes prepare nor suggests it, and says to open such a view in KRNL OS instead. */
function withoutPrepare(tool: McpTool): McpTool {
  if (tool.action !== 'db_query') return tool;
  const { prepare: _prepare, ...properties } = tool.inputSchema.properties as Record<string, unknown>;
  const [before] = tool.description.split(' To filter, sort, group or total on a formula or rollup');
  return {
    ...tool,
    description: `${before} To filter, sort, group or total on a formula or rollup, open a view with that filter in KRNL OS once, which stores those values.`,
    inputSchema: { ...tool.inputSchema, properties },
  };
}

/** ChatGPT's knowledge connectors expect search → {results:[{id,title,url}]} and fetch → one full result. */
async function knowledgePair(action: 'search' | 'fetch', args: Record<string, unknown>, read: (name: string, a: Record<string, unknown>) => Promise<any>) {
  if (action === 'search') {
    const found = await read('knowledge_search', { query: args.query, limit: 20 });
    return { results: found.results.map((hit: { type: string; id: string; title: string; url: string; snippet: string }) => ({ id: `${hit.type}:${hit.id}`, title: hit.title, url: hit.url, text: hit.snippet })) };
  }
  const hit = await read('knowledge_fetch', { id: args.id });
  const { id, title, text, url, ...metadata } = hit;
  return { id, title, text, url, metadata };
}

export async function handle(req: Request, opts: HandlerOptions = {}): Promise<Response> {
  const id = requestIdOf(req);
  const res = await withRequestId(id, () => route(req, opts));
  // A Response from fetch() or Response.redirect() has immutable headers: copy it.
  try {
    res.headers.set('x-request-id', id);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    copy.headers.set('x-request-id', id);
    return copy;
  }
}

/** The cron secret, as Vercel's cron and the deploy script send it. */
const isCron = (req: Request) => {
  const want = process.env.CRON_SECRET;
  return !!want && req.headers.get('authorization') === `Bearer ${want}`;
};

/** Health: the function is up and its database answers, within a few seconds, and which commit it is
 *  running. With `?deep=1` (and the cron secret) it also checks its own configuration
 *  (server/configCheck.ts) and answers 503, naming each problem in `config`, when something is
 *  missing. */
async function health(req: Request): Promise<Response> {
  const deep = new URL(req.url).searchParams.get('deep') === '1';
  if (deep && !isCron(req)) return json({ error: 'forbidden' }, 403);
  const started = Date.now();
  try {
    await Promise.race([
      databaseReachable(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 3000).unref?.()),
    ]);
  } catch (err) {
    console.error('[health] database check failed', err);
    return json({ ok: false, database: 'unreachable', commit: deployedCommit() }, 503);
  }
  const ms = Date.now() - started;
  const commit = deployedCommit();
  // The move to the Rust core checks the freeze here (docs/cutover.md).
  const frozen = writesFrozen() ? { frozen: true } : {};
  if (!deep) return json({ ok: true, database: 'ok', ms, commit, ...frozen });
  const config = await checkConfig(process.env);
  return json({ ok: !config.length, database: 'ok', ms, commit, config, ...frozen }, config.length ? 503 : 200);
}

async function route(req: Request, opts: HandlerOptions): Promise<Response> {
  const url = new URL(req.url);
  const rewritten = url.searchParams.get('__path');
  const path = (rewritten ? `${rewritten.startsWith('.well-known/') ? '/' : '/api/'}${rewritten}` : url.pathname).replace(/\/+$/, '');
  url.pathname = path;
  url.searchParams.delete('__path');
  req = new Request(url, req);
  // A file under /assets that the build does not have (an old tab after a deploy asks for one), or a dev
  // mode overlay version that was never released. Vercel serves the files that exist itself and sends
  // only the missing ones here (vercel.json). The answer is a 404 and never the app shell, and never
  // cached: both places are cached for a year, so a missing file would stay missing.
  if (path === '/api/missing-asset') {
    const body = req.method === 'HEAD' ? null : 'Not found';
    return new Response(body, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (path === '/api/backup' || path.startsWith('/api/backup/')) {
    if (writesFrozen() && req.method !== 'GET' && req.method !== 'HEAD') return frozenResponse();
    return handleBackup(req, path, () => backupFromEnv(boot(), SCHEMA, process.env));
  }
  // HEAD is answered only above (curl -I on a missing file, KOB-39). Anything else could act on a GET, such
  // as a sign-in link that is used up when it opens, so a link scanner's HEAD never reaches it.
  if (req.method === 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, POST, PUT, DELETE, OPTIONS', 'cache-control': 'no-store' } });
  }
  const db = boot();
  const files = blobs!;
  // Per-client limits (pairing, OAuth) are keyed by this, never by the global bucket alone.
  const client = { ip: clientAddress(req, opts.remoteAddress) };
  const later: Promise<unknown>[] = [];
  const settle = () => {
    if (!later.length) return;
    const all = Promise.allSettled(later);
    if (opts.waitUntil) opts.waitUntil(all);
  };
  try {
    // KRNL OS signing people in to what changed? and what's true? (server/sso.ts). It comes first because the sign-in below
    // answers every other path under /api/auth/.
    const sso = await handleSso(
      req,
      ssoBackend(async (fn, args) => {
        const root = newRoot(null, client);
        try {
          return await runMutation(root, { component: '', udfPath: `sso:${fn}` }, args);
        } finally {
          later.push(...root.background);
        }
      }),
    );
    if (sso) return sso;
    // Sign-in (server/session.ts) needs no identity. Its code requests and attempts are counted in the
    // database first (convex/signInLimits.ts), per address and per client, so open sign-up has a ceiling.
    const session = await handleSession(
      req,
      async (action, emailHash) => {
        const root = newRoot(null, client);
        const turn = await runMutation(root, { component: '', udfPath: 'signInLimits:take' }, { action, emailHash });
        later.push(...root.background);
        return turn;
      },
      // When each session starts, for the recent sign-in that deleting asks for (convex/signIns.ts).
      async (sid) => {
        const root = newRoot(null, client);
        await runMutation(root, { component: '', udfPath: 'signIns:started' }, { sid });
        later.push(...root.background);
      },
    );
    if (session) return session;
    if (path === '/api/mcp' || path.startsWith('/api/mcp/') || path.startsWith('/.well-known/oauth-')) {
      let origin: string;
      try { origin = configuredMcpOrigin(); } catch { return json({ error: 'Remote MCP is not configured' }, 503); }
      const remote = await handleMcp(req, {
        origin, tools: remoteTools(), agentTools: agentTools(),
        authenticate: async (token, request) => {
          const tokenHash = createHash('sha256').update(token).digest('hex');
          const p = await runQuery(newRoot(null), { component: '', udfPath: 'mcpOAuth:authenticate' }, { tokenHash, resource: mcpResource() });
          // A connection approved as an agent speaks as that agent, with the key made for it.
          if (p?.agent) return { kind: 'agent' as const, tokenHash: p.agent.tokenHash, agent: p.agent.name, scope: 'write' as const, grantTokenHash: tokenHash };
          if (p) return { grantId: p.grantId, memberId: p.memberId, workspaceId: p.workspaceId, scope: p.scope, tokenHash };
          // Not an OAuth token: an agent key works too, so a bot with no browser can connect.
          const key = await runQuery(newRoot(null), { component: '', udfPath: 'keys:agentKey' }, { tokenHash });
          if (!key) return null;
          const named = (request.headers.get('x-atlas-agent') ?? '').trim().slice(0, 60);
          return { kind: 'agent' as const, tokenHash, agent: named && !/[<>\n]/.test(named) ? named : key.label, scope: 'write' as const };
        },
        oauth: async (operation, args) => {
          const root = newRoot(null, client);
          const result = await runMutation(root, { component: '', udfPath: `mcpOAuth:${operation}` }, { args });
          later.push(...root.background);
          return result;
        },
        call: async (p, action, args) => {
          if (p.kind === 'agent') {
            // The agent API decides everything an agent may do, with its own limits.
            const dispatch = async (name: string, a: Record<string, unknown>) => {
              const root = newRoot(null);
              root.credential = { tokenHash: p.tokenHash, agent: p.agent, ...(p.grantTokenHash ? { grant: p.grantTokenHash } : {}) };
              try {
                const reply = await runAction(root, { component: '', udfPath: 'agentDispatch:dispatch' }, { tokenHash: p.tokenHash, agent: p.agent, action: name, args: a, ...(p.grantTokenHash ? { grantTokenHash: p.grantTokenHash } : {}) });
                if ('error' in reply) throw new Error(reply.error.message);
                return reply.result;
              } finally { later.push(...root.background); }
            };
            return action === 'search' || action === 'fetch' ? await knowledgePair(action, args, dispatch) : await dispatch(action, args);
          }
          const root = newRoot(null);
          root.credential = { tokenHash: p.tokenHash, agent: '', mcp: true };
          try {
            if (['doc_read', 'doc_write', 'doc_restore', 'knowledge_import', 'knowledge_export'].includes(action)) {
              return await runAction(root, { component: '', udfPath: 'knowledgeTransport:call' }, { mcpTokenHash: p.tokenHash, action, args });
            }
            if (action === 'db_import_sheet') return await runAction(root, { component: '', udfPath: 'databaseSheets:call' }, { mcpTokenHash: p.tokenHash, args });
            if (isDocsTool(action)) return await runAction(root, { component: '', udfPath: 'whatsTrue:agentCall' }, { mcpTokenHash: p.tokenHash, action, args });
            if (['doc_metadata', 'doc_move', 'db_create', 'db_property_add', 'db_rows_add', 'db_rows_update', 'board_create', 'board_add', 'board_edit'].includes(action) || (action === 'db_row_page' && (args.markdown !== undefined || args.blocks !== undefined))) return await runMutation(root, { component: '', udfPath: 'agentApi:remoteCall' }, { tokenHash: p.tokenHash, action, args });
            const read = (name: string, a: Record<string, unknown>) => runQuery(root, { component: '', udfPath: 'agentApi:remoteRead' }, { tokenHash: p.tokenHash, action: name, args: a });
            if (action === 'search' || action === 'fetch') return await knowledgePair(action, args, read);
            return await read(action, args);
          } finally { later.push(...root.background); }
        },
      });
      if (remote) return remote;
    }
    // Starting an attachment upload writes its session beside the engine; its chunks and finish are refused there.
    if (path.startsWith('/api/attachments/') && req.method !== 'GET' && req.method !== 'HEAD' && writesFrozen()) return frozenResponse();
    const attachment = await handleAttachment(req, {
      sql: db, schema: SCHEMA, secret: process.env.ATLAS_TOPIC_SECRET!, blobs: files,
      authenticate: async (request) => {
        const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
        if (!token) return null;
        if (token.startsWith('atlas')) {
          return { identity: null, credential: { tokenHash: createHash('sha256').update(token).digest('hex'), agent: request.headers.get('x-atlas-agent') ?? '', ...(token.startsWith('atlas_mcp_') ? { mcp: true } : {}) } };
        }
        try { const identity = await identify(request); return identity ? { identity } : null; } catch { return null; }
      },
    });
    if (attachment) return attachment;
    if (path === '/api/rpc' && req.method === 'POST') {
      let identity;
      try {
        identity = await identify(req);
      } catch {
        return json({ status: 'error', errorMessage: 'Unauthenticated', code: 'unauthenticated' }, 401);
      }
      const body = (await req.json().catch(() => null)) as { calls?: Call[] } | null;
      const calls = body && Array.isArray(body.calls) ? body.calls.slice(0, 64) : [];
      // Refused before anything runs, so the client knows no write in the batch happened.
      const allowed = await takeRpcCalls(db, engineSchema(), rpcCaller(identity ?? null, client.ip), calls.length || 1);
      if (!allowed.ok) {
        const results = calls.map(() => ({ status: 'error', errorMessage: 'Too many requests. Wait a moment and try again.', code: 'rate_limited' }));
        return json({ results }, 429, { 'retry-after': String(allowed.retryAfter) });
      }
      const done = await Promise.all(
        calls.map(async (c) => {
          // Each call has its own root: its own reads, writes and background work.
          const root = newRoot(identity ?? null);
          const r = await runCall(root, c);
          later.push(...root.background);
          return { root, r };
        }),
      );
      // Topics are handed out after every call has run, against the caller's memberships as
      // they stand now (a call in this batch may have just created one). The agent kit's live
      // queries sign in with the device key in their arguments instead (agentLive.ts).
      let access: Promise<TopicAccess> | undefined;
      const accessFor = (c: Call) => {
        const key = (c?.args as { token?: unknown } | undefined)?.token;
        if (!identity && typeof c?.path === 'string' && c.path.startsWith('agentLive:') && typeof key === 'string') return agentTopicAccess(key);
        return (access ??= topicAccess(identity ?? null));
      };
      const results = await Promise.all(
        done.map(async ({ root, r }, i) => ('deps' in r && r.deps ? { ...r, deps: await authorizedDepsOf(root, accessFor(calls[i])) } : r)),
      );
      // `receipts` tells the client it may resend a write with an opId after a lost response.
      const response = json({ results, receipts: true });
      const setup = results.slice().reverse().find((r, i) => identity && calls[results.length - 1 - i]?.path === 'github:connectUrl' && r.status === 'success' && 'value' in r && typeof r.value === 'string');
      if (setup && typeof identity?.sessionId === 'string' && identity.sessionId && 'value' in setup && typeof setup.value === 'string') {
        const cookie = githubSetupCookie(setup.value, { user: identity.subject, sid: identity.sessionId }, url.protocol === 'https:');
        if (cookie) response.headers.append('set-cookie', cookie);
      }
      return response;
    }
    if (path === '/api/client-error' && req.method === 'POST') return await handleClientError(req, { sql: db, schema: engineSchema(), ip: client.ip });
    if (path === '/api/storage/upload' && req.method === 'POST' && writesFrozen()) return frozenResponse();
    if (path === '/api/storage/upload' && req.method === 'POST') return await handleUpload(db, SCHEMA, process.env.ATLAS_TOPIC_SECRET!, req, files);
    if (path.startsWith('/api/storage/') && req.method === 'GET') return await serveFile(db, SCHEMA, decodeURIComponent(path.slice('/api/storage/'.length)), req, process.env.ATLAS_TOPIC_SECRET ?? '', files);
    if (path === '/api/jobs') {
      if (!isCron(req)) return json({ error: 'forbidden' }, 403);
      await purgeRpcCalls(db, engineSchema()).catch((error) => console.error('rpc limit purge failed', error));
      // Frozen, nothing scheduled runs: jobs write, and so does the file sweep. Old call counts still go, above.
      if (writesFrozen()) return frozenResponse();
      // Upload and file housekeeping never holds back the scheduled functions.
      await cleanupExpiredUploads(db, SCHEMA).catch((error) => console.error('upload cleanup failed', error));
      await cleanupWriteReceipts(db, SCHEMA).catch((error) => console.error('write receipt cleanup failed', error));
      await sweepFiles(db, SCHEMA, files).catch((error) => console.error('file sweep failed', error));
      const ran = await runDueJobs();
      await runMutation(newRoot(null), { component: '', udfPath: 'deletions:sweep' }, {}).catch((error) =>
        console.error('purge recovery failed', error),
      );
      await runMutation(newRoot(null), { component: '', udfPath: 'runs:repairLegacyQueue' }, {}).catch((error) =>
        console.error('legacy run queue repair failed', error),
      );
      // Changes on their way to what changed? whose try was lost with the server that ran it (convex/releaseFeeds.ts).
      await runMutation(newRoot(null), { component: '', udfPath: 'releaseFeeds:sweep' }, {}).catch((error) =>
        console.error('release feed sweep failed', error),
      );
      // Once a day, owners hear about the errors the app hit (convex/clientErrors.ts); most runs read one row. After
      // the scheduled functions, so a long digest never holds them back.
      await runMutation(newRoot(null), { component: '', udfPath: 'clientErrors:digest' }, {}).catch((error) =>
        console.error('error digest failed', error),
      );
      // And about each project's issues that have gone stale (convex/issueAging.ts, KOB-129).
      await runMutation(newRoot(null), { component: '', udfPath: 'issueAging:digest' }, {}).catch((error) =>
        console.error('stale digest failed', error),
      );
      await Promise.resolve().then(() => backupFromEnv(db, SCHEMA, process.env)?.sweep())
        .catch(() => console.error('Hosted backup sweep failed'));
      return json({ ran });
    }
    if (path === '/api/health') return await health(req);
    // A pass to listen on Realtime (server/realtime.ts): for the signed-in person, or for the agent
    // kit's device key. It names the workspaces the caller is a member of now.
    if (path === '/api/realtime-token' && req.method === 'POST') {
      const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
      let who: TopicAccess = null;
      if (bearer?.startsWith('atlas')) who = await agentTopicAccess(bearer);
      else {
        try {
          who = await topicAccess((await identify(req)) ?? null);
        } catch {
          who = null;
        }
      }
      if (!who) return json({ error: 'unauthenticated' }, 401);
      return json({ pass: realtimePass(who) });
    }
    // Public: where the agent kit (atlas-live.mjs) listens for changes.
    // devmodeHandoff: how dev mode's Connect is approved here. The hosted app has no app window: a browser signs in
    // (krnl-api lib.rs `config` says the same of a server core).
    if (path === '/api/config')
      return json({
        realtime: { url: process.env.SUPABASE_URL ?? null, key: process.env.SUPABASE_PUBLISHABLE_KEY ?? null },
        devmodeHandoff: 'sign-in',
      });
    // The HTTP routes Convex served (agent API, history, pairing), unchanged.
    const router = ((await appModules.http()) as any).default;
    const found = router.lookup(path, req.method);
    if (found) {
      const root = newRoot(null, client);
      if (path.startsWith('/api/forms/')) {
        // The form action caps the request stream before parsing it.
        const res = await runHttp(root, found[0]._handler ?? found[0], req);
        later.push(...root.background);
        return res;
      }
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
      if (path === '/api/agent') {
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
        if (token) {
          let agent = '';
          try { const parsed = JSON.parse(body ?? '{}'); if (typeof parsed.agent === 'string') agent = parsed.agent; } catch { /* HTTP route returns the validation error. */ }
          root.credential = { tokenHash: createHash('sha256').update(token).digest('hex'), agent };
        }
      }
      const routed = new Request(new URL(path + url.search.replace(/[?&]__path=[^&]*/, ''), url.origin), { method: req.method, headers: req.headers, body });
      const res = await runHttp(root, found[0]._handler ?? found[0], routed);
      later.push(...root.background);
      return res;
    }
    return json({ error: 'not_found' }, 404);
  } finally {
    settle();
  }
}
