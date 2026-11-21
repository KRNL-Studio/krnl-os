// A test harness with the same shape as `convex-test`, running Atlas's functions on
// the real engine and a real Postgres. Each harness gets a fresh schema.
//
// Postgres comes from ATLAS_TEST_DATABASE_URL (CI starts a service container;
// locally: `docker run -d -p 54329:5432 -e POSTGRES_PASSWORD=postgres postgres:17`).
import { randomUUID } from 'node:crypto';
import type { TestConvex } from 'convex-test';
import type schema from '../convex/schema';
import postgres from 'postgres';
import {
  configure,
  newRoot,
  pathOf,
  runAction,
  runHttp,
  runInlineMutation,
  runMutation,
  runQuery,
  type Identity,
  type Root,
} from './engine/runtime';
import { ddl } from './engine/sql';
import { fileStorage } from './files';
import { appModules, moduleLoaders } from './modules';

const URL_ = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
let sql: postgres.Sql<Record<string, never>> | null = null;
const pending = new Set<Promise<unknown>>();

export type Notice = { topic: string; tables: string[] };

export type Harness = TestConvex<typeof schema> & {
  notices: Notice[];
  schema: string;
  dispose: () => Promise<void>;
  /** The same harness as seen from one network address (ctx.client.ip), for per-client limits. */
  withClient: (ip: string | null) => Harness;
};

export function pgTest(options: { currentRunner?: boolean } = {}): Harness {
  const db = (sql ??= postgres(URL_, { max: 6, onnotice: () => {}, prepare: false }));
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const notices: Notice[] = [];
  const ready = (async () => {
    await db.unsafe(ddl(schema));
  })();
  const activate = async () => {
    await ready;
    configure({
      sql: db,
      modules: moduleLoaders(),
      topicSecret: 'test-secret',
      schema,
      storage: fileStorage(db, schema, 'test-secret'),
      notify: async (_tx, topic, tables) => {
        notices.push({ topic, tables });
      },
    });
  };
  const track = async <T>(root: Root, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } finally {
      for (const p of root.background) {
        pending.add(p);
        void p.finally(() => pending.delete(p));
      }
    }
  };
  const claims = new Map<string, string>();
  // Older fixtures stand in for a current device. Wire protocol tests use the raw harness.
  const currentRunner = (call: Record<string, any>) => {
    const { action, args } = call;
    if (!options.currentRunner || !args || typeof args !== 'object' || Array.isArray(args)) return call;
    if (action === 'runner_poll') return { ...call, args: { authorize: true, ...args } };
    if (action === 'run_claim' && typeof args.id === 'string') {
      const nonce = args.nonce ?? `test-runner:${args.id}`;
      if (!claims.has(args.id)) claims.set(args.id, nonce);
      return { ...call, args: { authorize: true, nonce, ...args } };
    }
    if (action === 'run_update' && claims.has(args.id)) return { ...call, args: { nonce: claims.get(args.id), ...args } };
    return call;
  };
  const harness = (identity: Identity | null, client?: { ip: string | null }): any => ({
    notices,
    schema,
    dispose: async () => {
      await ready;
      while (pending.size) await Promise.allSettled([...pending]);
      await db.unsafe(`drop schema if exists ${schema} cascade`);
    },
    withIdentity: (id: Partial<Identity> & { subject?: string }) =>
      harness(
        {
          issuer: 'test',
          subject: id.subject ?? 'someone',
          ...id,
          tokenIdentifier: id.tokenIdentifier ?? `${id.issuer ?? 'test'}|${id.subject ?? 'someone'}`,
        },
        client,
      ),
    /** The same harness as seen from one network address (ctx.client.ip), for per-client limits. */
    withClient: (ip: string | null) => harness(identity, { ip }),
    query: async (ref: any, args: Record<string, any> = {}) => {
      await activate();
      const root = newRoot(identity, client);
      return track(root, () => runQuery(root, pathOf(ref), args));
    },
    mutation: async (ref: any, args: Record<string, any> = {}) => {
      await activate();
      const root = newRoot(identity, client);
      const path = pathOf(ref);
      return track(root, () => runMutation(root, path, path.udfPath === 'agentApi:call' ? currentRunner(args) : args));
    },
    action: async (ref: any, args: Record<string, any> = {}) => {
      await activate();
      const root = newRoot(identity, client);
      return track(root, () => runAction(root, pathOf(ref), args));
    },
    run: async (fn: (ctx: any) => any) => {
      await activate();
      const root = newRoot(identity, client);
      return track(root, () => runInlineMutation(root, fn));
    },
    fetch: async (path: string, init?: RequestInit) => {
      await activate();
      const router = ((await appModules.http()) as any).default;
      const found = router.lookup(path.split('?')[0], init?.method ?? 'GET');
      if (!found) return new Response('Not found', { status: 404 });
      const root = newRoot(identity, client);
      let request = new Request(`https://atlas.test${path}`, init);
      if (options.currentRunner && path === '/api/agent' && init?.method === 'POST' && typeof init.body === 'string') {
        const call = JSON.parse(init.body);
        const updated = call && typeof call === 'object' ? currentRunner(call) : call;
        if (updated !== call) request = new Request(request, { body: JSON.stringify(updated) });
      }
      return track(root, () => runHttp(root, found[0]._handler ?? found[0], request));
    },
    finishInProgressScheduledFunctions: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    finishAllScheduledFunctions: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  });
  return harness(null) as Harness;
}
