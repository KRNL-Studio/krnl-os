// Everything under /api, framework-free: (Request) => Response.
//
//   POST /api/rpc          the app's queries, mutations and actions (a batch of calls)
//   POST /api/agent        the agent API      ┐
//   POST /api/history      history import     ├ convex/http.ts, unchanged
//   POST /api/pair         device pairing     ┘
//   POST /api/storage/upload, GET /api/storage/:id   file storage
//   GET  /api/jobs         run scheduled functions that are due (cron)
import { convexToJson, jsonToConvex } from 'convex/values';
import postgres from 'postgres';
import { identify } from './auth';
import { configure, depsOf, newRoot, runAction, runDueJobs, runHttp, runMutation, runQuery, writesOf, type Root } from './engine/runtime';
import { fileStorage, handleUpload, serveFile } from './files';
import { appModules, moduleLoaders } from './modules';

const SCHEMA = 'atlas';
let sql: postgres.Sql<Record<string, never>> | null = null;

function boot() {
  if (sql) return sql;
  const url = process.env.ATLAS_DATABASE_URL;
  const secret = process.env.ATLAS_TOPIC_SECRET;
  if (!url || !secret) throw new Error('ATLAS_DATABASE_URL and ATLAS_TOPIC_SECRET must be set');
  sql = postgres(url, { prepare: false, max: 4, idle_timeout: 20, connect_timeout: 10, onnotice: () => {} });
  configure({
    sql,
    modules: moduleLoaders(),
    topicSecret: secret,
    schema: SCHEMA,
    storage: fileStorage(sql, SCHEMA, secret),
    // A plain local Postgres has no Realtime: changes are simply not announced.
    ...(process.env.ATLAS_REALTIME === 'off' ? { notify: async () => {} } : {}),
  });
  return sql;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

type Call = { kind: 'query' | 'mutation' | 'action'; path: string; args?: unknown };

async function isPublic(call: Call): Promise<boolean> {
  const [modulePath, name = 'default'] = call.path.split(':');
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
  try {
    const value = call.kind === 'query' ? await runQuery(root, path, args) : call.kind === 'mutation' ? await runMutation(root, path, args) : await runAction(root, path, args);
    return { status: 'success', value: convexToJson(value as never), deps: call.kind === 'query' ? depsOf(root) : undefined, writes: call.kind === 'query' ? undefined : writesOf(root) };
  } catch (e) {
    return errorBody(e);
  }
}

export type HandlerOptions = { waitUntil?: (p: Promise<unknown>) => void };

export async function handle(req: Request, opts: HandlerOptions = {}): Promise<Response> {
  const url = new URL(req.url);
  const path = (url.searchParams.get('__path') ? `/api/${url.searchParams.get('__path')}` : url.pathname).replace(/\/+$/, '');
  const db = boot();
  const later: Promise<unknown>[] = [];
  const settle = () => {
    if (!later.length) return;
    const all = Promise.allSettled(later);
    if (opts.waitUntil) opts.waitUntil(all);
  };
  try {
    if (path === '/api/rpc' && req.method === 'POST') {
      let identity;
      try {
        identity = await identify(req);
      } catch {
        return json({ status: 'error', errorMessage: 'Unauthenticated', code: 'unauthenticated' }, 401);
      }
      const body = (await req.json().catch(() => null)) as { calls?: Call[] } | null;
      const calls = body && Array.isArray(body.calls) ? body.calls.slice(0, 64) : [];
      const results = await Promise.all(
        calls.map(async (c) => {
          // Each call has its own root: its own reads, writes and background work.
          const root = newRoot(identity ?? null);
          const r = await runCall(root, c);
          later.push(...root.background);
          return r;
        }),
      );
      return json({ results });
    }
    if (path === '/api/storage/upload' && req.method === 'POST') return await handleUpload(db, SCHEMA, process.env.ATLAS_TOPIC_SECRET!, req);
    if (path.startsWith('/api/storage/') && req.method === 'GET') return await serveFile(db, SCHEMA, decodeURIComponent(path.slice('/api/storage/'.length)));
    if (path === '/api/jobs') {
      const want = process.env.CRON_SECRET;
      if (!want || req.headers.get('authorization') !== `Bearer ${want}`) return json({ error: 'forbidden' }, 403);
      return json({ ran: await runDueJobs() });
    }
    if (path === '/api/health') return json({ ok: true });
    // Public: where the agent kit (atlas-live.mjs) listens for changes.
    if (path === '/api/config') return json({ realtime: { url: process.env.SUPABASE_URL ?? null, key: process.env.SUPABASE_PUBLISHABLE_KEY ?? null } });
    // The HTTP routes Convex served (agent API, history, pairing), unchanged.
    const router = ((await appModules.http()) as any).default;
    const found = router.lookup(path, req.method);
    if (found) {
      const root = newRoot(null);
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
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
