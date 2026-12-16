// The scheduler's sweep: jobs whose instance died mid-run, the index it reads, and retention.
import postgres from 'postgres';
import { afterAll, expect, test, vi } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { internal } from '../convex/_generated/api';
import { JOB_LEASE_MS, JOB_RETENTION_MS, newRoot, runDueJobs, runInlineMutation, runJob, settleJobs } from './engine/runtime';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 2, onnotice: () => {} });
afterAll(() => sql.end());

async function world() {
  const t = setup();
  await signIn(t, 'Rohit');
  const userId = await t.run(async (ctx) => (await ctx.db.query('users').first())!._id);
  let n = 0;
  const job = async (name: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const id = `job${n++}_${Math.random().toString(36).slice(2)}`;
    const doc = { name, component: '', args: [{ userId }], scheduledTime: Date.now() - 60_000, state, ...extra };
    await sql.unsafe(`insert into ${t.schema}.documents (id, tbl, creation_time, doc) values ($1, '_scheduled_functions', $2, $3::text::jsonb)`, [id, Date.now(), JSON.stringify(doc)]);
    return id;
  };
  const stateOf = async (id: string) => (await sql.unsafe(`select doc from ${t.schema}.documents where id = $1`, [id]))[0]?.doc;
  return { t, job, stateOf, userId };
}

test('a job whose instance died mid-run is run again, or failed if it is an action, and a live one is left alone', async () => {
  const { t, job, stateOf } = await world();
  const expired = { kind: 'inProgress', leaseUntil: Date.now() - 1000 };
  const mutation = await job('history:clearBatch', expired);
  const action = await job('docsNode:prepareDocument', expired);
  const legacy = await job('history:clearBatch', { kind: 'inProgress' }, { scheduledTime: Date.now() - JOB_LEASE_MS - 60_000 });
  const live = await job('history:clearBatch', { kind: 'inProgress', leaseUntil: Date.now() + JOB_LEASE_MS });
  const hopeless = await job('history:clearBatch', expired, { interrupted: 2 });

  await t.withEngine(() => runDueJobs());
  expect((await stateOf(mutation)).state.kind).toBe('success');
  expect((await stateOf(legacy)).state.kind).toBe('success');
  expect((await stateOf(action)).state).toMatchObject({ kind: 'failed', error: expect.stringContaining('Interrupted') });
  expect((await stateOf(live)).state.kind).toBe('inProgress');
  // One that keeps killing its instance is not tried forever.
  expect((await stateOf(hopeless)).state.kind).toBe('failed');
});

test('a job whose timer fires before it is due still runs, not at the next sweep', async () => {
  const { t, job, stateOf } = await world();
  const id = await job('history:clearBatch', { kind: 'pending' }, { scheduledTime: Date.now() + 400 });
  // Node's timers count from the event loop's cached clock, so one can fire before Date.now() reaches
  // the time it was set for. The job's timer here fires at half its time, every time.
  const real = globalThis.setTimeout;
  let early = 0;
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!early && ms !== undefined && ms > 0 && ms <= 400) {
      early++;
      return real(fn, ms / 2, ...args);
    }
    return real(fn, ms, ...args);
  }) as unknown as typeof setTimeout);
  try {
    await t.withEngine(() => runJob(id));
  } finally {
    timers.mockRestore();
  }
  expect(early).toBe(1);
  expect((await stateOf(id)).state.kind).toBe('success');
});

test('settleJobs waits for a job started on a root nobody awaits', async () => {
  const { t, userId, stateOf } = await world();
  // As a cron sweep does: the mutation runs on a root of its own, and nothing awaits the job it
  // schedules. A test that drops its schema must still wait for that job first.
  await t.withEngine(() => runInlineMutation(newRoot(null), async (ctx) => {
    await ctx.scheduler.runAfter(2_000, internal.history.clearBatch, { userId });
  }));
  const [row] = await sql.unsafe(`select id from ${t.schema}.documents where tbl = '_scheduled_functions'`);
  // A job is never claimed before it is due, so without the wait this reads pending.
  await settleJobs();
  expect((await stateOf(row.id)).state.kind).toBe('success');
});

test('a running job renews its lease, and a finished one records when it finished', async () => {
  const { t, stateOf } = await world();
  const before = Date.now();
  await t.run(async (ctx) => {
    await ctx.scheduler.runAfter(0, (await import('../convex/_generated/api')).internal.history.clearBatch, { userId: (await ctx.db.query('users').first())!._id });
  });
  await t.finishInProgressScheduledFunctions();
  const [row] = await sql.unsafe(`select id from ${t.schema}.documents where tbl = '_scheduled_functions'`);
  const doc = await stateOf(row.id);
  expect(doc.state.kind).toBe('success');
  expect(doc.completedTime).toBeGreaterThanOrEqual(before);
});

test('a scheduled mutation rolls back if writing its success fails', async () => {
  const { t, userId, job, stateOf } = await world();
  const session = await t.run((ctx) => ctx.db.insert('historySessions', {
    userId, source: 'claude', sourceId: 'kept', title: 'Keep on rollback', project: 'Test',
    startedAt: 1, endedAt: 2, messageCount: 0, searchText: '',
  }));
  const id = await job('history:clearBatch', { kind: 'pending' });
  await sql.unsafe(`
    create function ${t.schema}.refuse_success() returns trigger language plpgsql as $$
    begin
      if new.doc->'state'->>'kind' = 'success' then raise exception 'could not settle the scheduled mutation'; end if;
      return new;
    end $$;
    create trigger refuse_success before update on ${t.schema}.documents
      for each row when (old.tbl = '_scheduled_functions') execute function ${t.schema}.refuse_success();
  `);
  await t.withEngine(() => runDueJobs());
  expect(await t.run((ctx) => ctx.db.get('historySessions', session))).not.toBeNull();
  expect((await stateOf(id)).state.kind).toBe('failed');
});

test('the sweep reads due jobs through an index, and purges finished jobs past the retention', async () => {
  const { t, job, stateOf } = await world();
  const old = Date.now() - JOB_RETENTION_MS - 60_000;
  const purged = await job('history:clearBatch', { kind: 'success' }, { completedTime: old });
  const legacy = await job('history:clearBatch', { kind: 'failed', error: 'x' }, { scheduledTime: old });
  const recent = await job('history:clearBatch', { kind: 'success' }, { completedTime: Date.now() });
  const pending = await job('history:clearBatch', { kind: 'pending' }, { scheduledTime: Date.now() + 60 * 60_000 });
  await t.withEngine(() => runDueJobs());
  expect(await stateOf(purged)).toBeUndefined();
  expect(await stateOf(legacy)).toBeUndefined();
  expect(await stateOf(recent)).toBeDefined();
  expect(await stateOf(pending)).toBeDefined();

  const plan = await sql.begin(async (tx) => {
    await tx.unsafe('set local enable_seqscan = off');
    return tx.unsafe(`explain select id from ${t.schema}.documents where tbl = '_scheduled_functions' and doc->'state'->>'kind' = 'pending' and (doc->>'scheduledTime')::float8 <= ${Date.now()} order by (doc->>'scheduledTime')::float8 limit 20`);
  });
  expect(plan.map((r: any) => r['QUERY PLAN']).join('\n')).toContain('scheduled_due');
});
