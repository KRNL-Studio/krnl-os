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
  newRoot,
  pathOf,
  runAction,
  runHttp,
  runInlineMutation,
  runMutation,
  runQuery,
  withEngineConfig,
  type EngineConfig,
  type Identity,
  type Root,
} from './engine/runtime';
import { ddl } from './engine/sql';
import { fileStorage } from './files';
import { appModules, moduleLoaders } from './modules';

const URL_ = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
let sql: postgres.Sql<Record<string, never>> | null = null;

export type Notice = { topic: string; tables: string[] };

type ConvexHarness = TestConvex<typeof schema>;
export type Harness = Omit<ConvexHarness, 'withIdentity' | 'withRequestMetadata' | 'registerComponent'> & {
  notices: Notice[];
  schema: string;
  dispose: () => Promise<void>;
  /** Run low-level engine helpers on this fixture with a tracked request root. */
  withEngine: <T>(run: (root: Root) => T | Promise<T>) => Promise<T>;
  withIdentity: (identity: Parameters<ConvexHarness['withIdentity']>[0]) => Harness;
  /** The same harness as seen from one network address (ctx.client.ip), for per-client limits. */
  withClient: (ip: string | null) => Harness;
};

export function pgTest(): Harness {
  const db = (sql ??= postgres(URL_, { max: 6, onnotice: () => {}, prepare: false }));
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const notices: Notice[] = [];
  const active = new Set<Promise<unknown>>();
  const pending = new Set<Promise<unknown>>();
  const backgroundErrors: unknown[] = [];
  const config: EngineConfig = {
    sql: db,
    modules: moduleLoaders(),
    topicSecret: 'test-secret',
    schema,
    storage: fileStorage(db, schema, 'test-secret'),
    notify: async (_tx, topic, tables) => {
      notices.push({ topic, tables });
    },
  };
  const ready = (async () => {
    await db.unsafe(ddl(schema));
  })();
  const finish = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };
  const dispose = async () => {
    await ready;
    while (active.size || pending.size) await Promise.allSettled([...active, ...pending]);
    await db.unsafe(`drop schema if exists ${schema} cascade`);
    if (backgroundErrors.length) throw new AggregateError(backgroundErrors, 'Scheduled jobs failed outside their handlers');
  };

  const harness = (identity: Identity | null, client?: { ip: string | null }): Harness => {
    const withEngine: Harness['withEngine'] = async (run) => {
      const root = newRoot(identity, client);
      const operation = ready.then(() => withEngineConfig(config, () => run(root)));
      active.add(operation);
      try {
        return await operation;
      } finally {
        for (const job of root.background) {
          pending.add(job);
          void job.then(
            () => pending.delete(job),
            (error: unknown) => {
              pending.delete(job);
              backgroundErrors.push(error);
            },
          );
        }
        active.delete(operation);
      }
    };
    return {
      notices,
      schema,
      dispose,
      withEngine,
      withIdentity: (id: Partial<Identity>) =>
        harness(
          {
            issuer: 'test',
            subject: id.subject ?? 'someone',
            ...id,
            tokenIdentifier: id.tokenIdentifier ?? `${id.issuer ?? 'test'}|${id.subject ?? 'someone'}`,
          },
          client,
        ),
      withClient: (ip: string | null) => harness(identity, { ip }),
      query: (ref: any, args: Record<string, any> = {}) => withEngine((root) => runQuery(root, pathOf(ref), args)),
      mutation: (ref: any, args: Record<string, any> = {}) => withEngine((root) => runMutation(root, pathOf(ref), args)),
      action: (ref: any, args: Record<string, any> = {}) => withEngine((root) => runAction(root, pathOf(ref), args)),
      run: (fn: (ctx: any) => any) => withEngine((root) => runInlineMutation(root, fn)),
      fetch: (path: string, init?: RequestInit) => withEngine(async (root) => {
        const router = ((await appModules.http()) as any).default;
        const found = router.lookup(path.split('?')[0], init?.method ?? 'GET');
        if (!found) return new Response('Not found', { status: 404 });
        return runHttp(root, found[0]._handler ?? found[0], new Request(`https://atlas.test${path}`, init));
      }),
      finishInProgressScheduledFunctions: finish,
      finishAllScheduledFunctions: finish,
    };
  };
  return harness(null);
}
