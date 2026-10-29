// KOB-129: issues that sit In review, or In progress with nothing happening, show their age and reach the owners in a
// daily digest; issues from before then get the time of their last move.
import postgres from 'postgres';
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { backfillStatusAt } from '../scripts/backfill-status-at';
import { staleSince, statusSince } from '../shared/issueView';

const DAY = 24 * 60 * 60_000;

afterEach(() => vi.useRealTimers());

async function world() {
  vi.useFakeTimers({ toFake: ['Date'] });
  // 09:00 UTC, after the hour the digests go out.
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const build = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS Build' });
  const site = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, role: 'admin' });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const file = async (projectId: Id<'projects'>, title: string) =>
    (await owner.mutation(api.issues.create, { projectId, title })).id;
  const move = (issueId: Id<'issues'>, status: 'todo' | 'in_progress' | 'in_review' | 'done') =>
    owner.mutation(api.issues.update, { issueId, status });
  const read = async (issueId: Id<'issues'>) => (await owner.query(api.issues.get, { issueId }))!.issue;
  const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY);
  const digest = () => t.mutation(internal.issueAging.digest, {});
  const staleItems = async (who = owner, done = false) =>
    (await who.query(api.inbox.list, { workspaceId: ws, done })).filter((i) => i.n.kind === 'stale').map((i) => i.n);
  return { t, owner, priya, ws, build, site, file, move, read, later, digest, staleItems };
}

test('an issue records when it entered its status, and is stale only once it has waited three days', async () => {
  const w = await world();
  const id = await w.file(w.build, 'Review the importer');
  await w.move(id, 'in_review');
  const moved = Date.now();
  expect((await w.read(id)).statusAt).toBe(moved);

  w.later(2);
  // Comments are activity, not a move: the status keeps its time.
  await w.owner.mutation(api.issues.comment, { issueId: id, body: 'Still looking' });
  expect(statusSince(await w.read(id))).toBe(moved);
  expect(staleSince(await w.read(id), Date.now())).toBeNull();
  w.later(2);
  expect(staleSince(await w.read(id), Date.now())).toBe(moved);

  // In progress goes stale only after three days with nothing on its activity.
  const busy = await w.file(w.build, 'Write the importer');
  await w.move(busy, 'in_progress');
  w.later(3);
  await w.owner.mutation(api.issues.comment, { issueId: busy, body: 'Half done' });
  w.later(2);
  expect(staleSince(await w.read(busy), Date.now())).toBeNull();
  w.later(2);
  expect(staleSince(await w.read(busy), Date.now())).not.toBeNull();
});

test("the daily digest tells each owner a project's stale issues, longest waiting first, once a day", async () => {
  const w = await world();
  const reviewed = await w.file(w.build, 'Review the importer');
  const quiet = await w.file(w.build, 'Write the importer');
  const busy = await w.file(w.build, 'Write the exporter');
  const fresh = await w.file(w.build, 'Review the exporter');
  const todo = await w.file(w.build, 'Plan the next release');
  const other = await w.file(w.site, 'Review the landing page');
  await w.move(reviewed, 'in_review');
  w.later(6);
  await w.move(quiet, 'in_progress');
  await w.move(busy, 'in_progress');
  await w.move(other, 'in_review');
  w.later(4);
  await w.owner.mutation(api.issues.comment, { issueId: busy, body: 'Nearly there' });
  await w.move(fresh, 'in_review');
  w.later(1);
  void todo;

  expect(await w.digest()).toEqual({ notices: 2, finished: true });
  const items = await w.staleItems();
  const build = items.find((n) => n.title.startsWith('KRNL OS Build'))!;
  expect(build).toMatchObject({
    title: 'KRNL OS Build: 2 issues have gone quiet',
    preview: 'KOB-1 in review for 11 days · KOB-2 in progress, quiet for 5 days',
    issueIds: [reviewed, quiet],
  });
  expect(items.find((n) => n.title.startsWith('ResumeGuru'))).toMatchObject({
    title: 'ResumeGuru: 1 issue has gone quiet',
    issueIds: [other],
  });
  // Owners hear; an admin does not.
  expect(await w.staleItems(w.priya)).toEqual([]);

  // Once a day.
  expect(await w.digest()).toBeNull();

  // The next day's digest replaces the day before's, rather than stacking up.
  w.later(1);
  await w.move(other, 'done');
  expect(await w.digest()).toEqual({ notices: 1, finished: true });
  const next = await w.staleItems();
  expect(next.map((n) => n.preview)).toEqual(['KOB-1 in review for 12 days · KOB-2 in progress, quiet for 6 days']);
  expect((await w.staleItems(w.owner, true)).map((n) => n._id).sort()).toEqual(items.map((n) => n._id).sort());
});

test('nothing goes out before the hour, for an archived project, or for a project with nothing stale', async () => {
  const w = await world();
  const id = await w.file(w.site, 'Review the landing page');
  await w.move(id, 'in_review');
  w.later(5);
  await w.owner.mutation(api.projects.update, { projectId: w.site, status: 'archived' });
  vi.setSystemTime(new Date(new Date(Date.now()).toISOString().slice(0, 10) + 'T02:00:00Z'));
  expect(await w.digest()).toBeNull();
  vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
  expect(await w.digest()).toEqual({ notices: 0, finished: true });
  expect(await w.staleItems()).toEqual([]);
});

test('the backfill gives issues from before KOB-129 the time of their last move', async () => {
  const w = await world();
  const moved = await w.file(w.build, 'Review the importer');
  const never = await w.file(w.build, 'Plan the next release');
  await w.move(moved, 'in_progress');
  w.later(2);
  await w.move(moved, 'in_review');
  w.later(1);
  await w.owner.mutation(api.issues.comment, { issueId: moved, body: 'Waiting on Priya' });
  // As they were before this change: no statusAt anywhere.
  await w.t.run(async (ctx: any) => {
    for (const id of [moved, never]) await ctx.db.patch('issues', id, { statusAt: undefined });
  });

  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { prepare: false, max: 1, onnotice: () => {} });
  try {
    expect(await backfillStatusAt(sql, { schema: w.t.schema })).toEqual([moved]);
    expect((await w.read(moved)).statusAt).toBeUndefined();
    expect(await backfillStatusAt(sql, { schema: w.t.schema, apply: true })).toEqual([moved]);
    expect(await backfillStatusAt(sql, { schema: w.t.schema })).toEqual([]);
  } finally {
    await sql.end();
  }
  // The time of the move to In review: the last line that moved it, not the comment after.
  const lines = await w.t.run(async (ctx: any) =>
    ctx.db
      .query('issueActivity')
      .withIndex('by_issueId', (q: any) => q.eq('issueId', moved))
      .collect(),
  );
  const last = lines.filter((l: any) => l.body.startsWith('moved it from')).at(-1);
  expect(last.body).toBe('moved it from In progress to In review');
  expect((await w.read(moved)).statusAt).toBe(last._creationTime);
  expect((await w.read(never)).statusAt).toBeUndefined();
}, 60_000);
