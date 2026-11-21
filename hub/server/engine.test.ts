// The engine itself: IDs compatible with Convex's, change notices scoped to a
// workspace, pagination that holds still while messages arrive, search, and the
// scheduler. The rest of the suite (convex/**/*.test.ts) runs the app's functions on it.
import { readdirSync } from 'node:fs';
import postgres from 'postgres';
import { expect, test, vi } from 'vitest';
import { api, internal } from '../convex/_generated/api';
import { setup, signIn } from '../tests/setup';
import { newId, tableNumberOf } from './engine/ids';
import { authorizedDepsOf, depsOf, newRoot, pathOf, runQuery, topicFor } from './engine/runtime';
import { appModules } from './modules';

const OWNER = { tokenIdentifier: 'test|Rohit', subject: 'Rohit', issuer: 'test' };

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  return { t, owner, ws, general };
}

test('IDs exported from Convex decode to the same tables, and new IDs look the same', () => {
  // Real IDs from the Convex export.
  expect(tableNumberOf('m5743teqzkckpngsvz8stmtw4s8ezm14')).toBe(10017); // workspaces
  expect(tableNumberOf('k570wff8kaye59qy60zjfwbjsn8fg13m')).toBe(10009); // members
  expect(tableNumberOf('k9702dgs80tvxs9xqbfab51fen8fmk7g')).toBe(10010); // messages
  for (const n of [540, 10010, 10100, 20002, 30011]) {
    const id = newId(n);
    expect(tableNumberOf(id)).toBe(n);
    expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]+$/);
  }
  expect(newId(10010)).toHaveLength(32);
  expect(tableNumberOf('kg22tcktc0gneb6khsq2td2n1d8eyk3t')).toBe(540); // a file in Convex's _storage
  expect(tableNumberOf('not-an-id')).toBeNull();
});

test('overlapping fixtures keep reading their own schemas', async () => {
  const first = setup();
  const owner = await signIn(first, 'First');
  const user = (await owner.query(api.users.me, {}))!;
  const second = await signIn(setup(), 'Second');
  let entered!: () => void;
  let resume!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const switched = new Promise<void>((resolve) => { resume = resolve; });
  const read = first.run(async (ctx) => {
    entered();
    await switched;
    return await ctx.db.get('users', user._id);
  });
  try {
    await Promise.race([inside, read]);
    expect(await second.query(api.users.me, {})).toMatchObject({ name: 'Second' });
  } finally {
    resume();
  }
  expect(await read).toMatchObject({ _id: user._id, name: 'First' });
});

test('draining one fixture does not wait for another fixture’s jobs', async () => {
  const first = setup();
  const second = setup();
  let finishJob!: () => void;
  const job = new Promise<void>((resolve) => { finishJob = resolve; });
  await first.withIdentity(OWNER).withEngine((root) => { root.background.push(job); });
  let firstDrained = false;
  let secondDrained = false;
  const drainingFirst = first.finishInProgressScheduledFunctions().then(() => { firstDrained = true; });
  const drainingSecond = second.finishInProgressScheduledFunctions().then(() => { secondDrained = true; });
  try {
    await expect.poll(() => secondDrained).toBe(true);
    expect(firstDrained).toBe(false);
  } finally {
    finishJob();
    await Promise.all([drainingFirst, drainingSecond]);
  }
});

test('a query reports the topics it read; a write announces on them, and only them', async () => {
  const { t, ws, general } = await world();
  const { deps, wsTopic, channelTopic, globalTopic, otherTopic } = await t.withIdentity(OWNER).withEngine(async (root) => {
    await runQuery(root, pathOf(api.messages.list), { channelId: general, paginationOpts: { numItems: 10, cursor: null } });
    return {
      deps: await depsOf(root),
      wsTopic: topicFor(`ws:${ws}`, `w${ws}`),
      channelTopic: topicFor(`id:${general}`, `w${ws}`),
      globalTopic: topicFor('global', 'g'),
      otherTopic: topicFor('ws:someone-else', 'wsomeone-else'),
    };
  });
  // The channel's messages are read on the channel's own topic; its membership on the workspace's.
  expect(deps.find((d) => d.topic === channelTopic)?.tables).toContain('messages');
  expect(deps.find((d) => d.topic === wsTopic)?.tables ?? []).not.toContain('messages');
  t.notices.length = 0;
  await t.withIdentity(OWNER).mutation(api.messages.send, { channelId: general, body: 'hello' });
  expect(t.notices.find((n) => n.topic === channelTopic)?.tables).toContain('messages');
  expect(t.notices.find((n) => n.topic === wsTopic)?.tables).toContain('messages');
  // The global topic, open to everyone signed in, hears nothing of a write in a workspace.
  expect(t.notices.some((n) => n.topic === globalTopic)).toBe(false);
  // Nothing is announced for another workspace.
  expect(t.notices.some((n) => n.topic === otherTopic)).toBe(false);
  // A post in another channel leaves this channel's readers alone.
  const other = await t.withIdentity(OWNER).mutation(api.channels.create, { workspaceId: ws, name: 'design' });
  const otherChannelTopic = await t.withEngine(() => topicFor(`id:${other}`, `w${ws}`));
  t.notices.length = 0;
  await t.withIdentity(OWNER).mutation(api.messages.send, { channelId: other, body: 'elsewhere' });
  expect(t.notices.some((n) => n.topic === channelTopic && n.tables.includes('messages'))).toBe(false);
  expect(t.notices.find((n) => n.topic === otherChannelTopic)?.tables).toContain('messages');
});

test('a read that finds nothing under a user’s own document listens on that user’s topic, not the global one', async () => {
  const { t } = await world();
  const userId = await t.run(async (ctx) => (await ctx.db.query('users').first())!._id);
  const sessionId = await t.run(async (ctx) =>
    ctx.db.insert('historySessions', { userId, source: 'claude', sourceId: 's1', title: 'Empty', project: 'atlas', startedAt: 1, endedAt: 1, messageCount: 0 }),
  );
  await t.withIdentity(OWNER).withEngine(async (root) => {
    await runQuery(root, pathOf(api.history.messages), { sessionId, from: 0 });
    const deps = await depsOf(root);
    expect(deps.find((d) => d.topic === topicFor('global', 'g'))).toBeUndefined();
    expect(deps.find((d) => d.topic === topicFor(`u:${userId}`, `u${userId}`))?.tables).toEqual(expect.arrayContaining(['historyItems', 'historyMessages']));
  });
});

test('topics are handed out only to members of the workspace they belong to', async () => {
  const { t, owner, ws, general } = await world();
  const docId = await owner.mutation(api.docs.create, { workspaceId: ws, title: 'Private plan' });
  await signIn(t, 'Outsider');
  const OUTSIDER = { tokenIdentifier: 'test|Outsider', subject: 'Outsider', issuer: 'test' };
  await t.withEngine(async () => {
    const wsTopic = topicFor(`ws:${ws}`, `w${ws}`);
    const channelTopic = topicFor(`id:${general}`, `w${ws}`);

    const asOwner = newRoot(OWNER);
    await runQuery(asOwner, pathOf(api.docs.get), { docId });
    await runQuery(asOwner, pathOf(api.messages.list), { channelId: general, paginationOpts: { numItems: 5, cursor: null } });
    const ownerTopics = (await authorizedDepsOf(asOwner)).map((d) => d.topic);
    expect(ownerTopics).toContain(wsTopic);
    expect(ownerTopics).toContain(channelTopic);

    // The outsider's reads still touch the workspace and the channel, but learn neither topic.
    const asOutsider = newRoot(OUTSIDER);
    expect(await runQuery(asOutsider, pathOf(api.docs.get), { docId })).toBeNull();
    await runQuery(asOutsider, pathOf(api.messages.list), { channelId: general, paginationOpts: { numItems: 5, cursor: null } }).catch(() => null);
    expect((await depsOf(asOutsider)).map((d) => d.topic)).toContain(wsTopic);
    const outsiderTopics = (await authorizedDepsOf(asOutsider)).map((d) => d.topic);
    expect(outsiderTopics).not.toContain(wsTopic);
    expect(outsiderTopics).not.toContain(channelTopic);

    // Signed out: nothing.
    const anonymous = newRoot(null);
    await runQuery(anonymous, pathOf(api.docs.get), { docId });
    expect(await authorizedDepsOf(anonymous)).toEqual([]);
  });
});

test('pages cover every message once, and a pinned page keeps its end as new ones arrive', async () => {
  const { owner, general } = await world();
  for (let i = 0; i < 7; i++) await owner.mutation(api.messages.send, { channelId: general, body: `m${i}` });
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < 5; n++) {
    const page: { page: { message: { body: string } }[]; isDone: boolean; continueCursor: string } = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 3, cursor } });
    seen.push(...page.page.map((p) => p.message.body));
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  expect(seen).toEqual(['m6', 'm5', 'm4', 'm3', 'm2', 'm1', 'm0']);

  const first = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 3, cursor: null } });
  await owner.mutation(api.messages.send, { channelId: general, body: 'new' });
  const pinned = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 3, cursor: null, endCursor: first.continueCursor } });
  // The newest page grew instead of pushing m4 into a gap between pages.
  expect(pinned.page.map((p) => p.message.body)).toEqual(['new', 'm6', 'm5', 'm4']);
  const next = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 3, cursor: first.continueCursor } });
  expect(next.page[0].message.body).toBe('m3');
});

test('search finds words by prefix inside the workspace', async () => {
  const { owner, ws, general } = await world();
  await owner.mutation(api.messages.send, { channelId: general, body: 'The quarterly roadmap is ready' });
  await owner.mutation(api.messages.send, { channelId: general, body: 'Lunch?' });
  const hits = await owner.query(api.search.all, { workspaceId: ws, q: 'roadm' });
  expect(hits.length).toBeGreaterThan(0);
  expect(JSON.stringify(hits)).toContain('roadmap');
});

test('a scheduled function runs after the mutation commits', async () => {
  const { t } = await world();
  const userId = await t.run(async (ctx) => {
    const id = await ctx.db.query('users').first();
    await ctx.scheduler.runAfter(0, internal.history.clearBatch, { userId: id!._id });
    return id!._id;
  });
  expect(userId).toBeTruthy();
  await t.finishInProgressScheduledFunctions();
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 1 });
  const jobs = await sql.unsafe(`select doc->'state'->>'kind' as state from ${t.schema}.documents where tbl = '_scheduled_functions'`);
  await sql.end();
  expect(jobs.map((j) => j.state)).toEqual(['success']);
});

test('every module of functions is registered with the engine', () => {
  const onDisk = readdirSync(new URL('../convex', import.meta.url))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !['schema.ts', 'auth.config.ts', 'convex.config.ts'].includes(f))
    .map((f) => f.replace(/\.ts$/, ''))
    .sort();
  expect(Object.keys(appModules).sort()).toEqual(onDisk);
});

test('concurrent writers to the same document are retried until each commits once', async () => {
  const { owner, ws } = await world();
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Race' });
  // Every create bumps the project's nextIssueNumber: serializable transactions conflict, and retry.
  const created = await Promise.all(Array.from({ length: 8 }, (_, i) => owner.mutation(api.issues.create, { projectId: project, title: `Issue ${i}` })));
  expect(created).toHaveLength(8);
  const rows = await owner.query(api.issues.list, { projectId: project });
  const numbers = rows!.rows.map((r: { issue: { number: number } }) => r.issue.number).sort((a: number, b: number) => a - b);
  expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

test('a board edit wakes the ops, and tells the row only when the minute turns or something else changes', async () => {
  const { t, ws } = await world();
  const owner = t.withIdentity(OWNER);
  const boardId = await owner.mutation(api.boards.create, { workspaceId: ws, name: 'Quiet' });
  const row = (notices: typeof t.notices) => notices.filter((n) => n.tables.includes('boards'));
  const op = (hid: string) => ({ hid, label: 'Edit', op: '{"type":"moveCard"}', inv: '{"type":"moveCard"}' });
  const clock = vi.spyOn(Date, 'now');
  try {
    const minute = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
    clock.mockReturnValue(minute + 1_000);
    await owner.mutation(api.boards.appendOps, { boardId, ops: [op('first')] });

    t.notices.length = 0;
    clock.mockReturnValue(minute + 2_000);
    await owner.mutation(api.boards.appendOps, { boardId, ops: [op('second')] });
    await owner.mutation(api.boards.saveSnapshot, { boardId, board: '{"cards":[]}', at: 1 });
    expect(row(t.notices)).toEqual([]);
    expect(t.notices.some((n) => n.tables.includes('boardOps'))).toBe(true);
    // Quiet, not lost: anything reading the row sees the latest.
    const stored = await owner.query(api.boards.load, { boardId });
    expect(stored?.board).toBe('{"cards":[]}');

    t.notices.length = 0;
    await owner.mutation(api.boards.update, { boardId, name: 'Renamed' });
    expect(row(t.notices)).not.toEqual([]);

    t.notices.length = 0;
    clock.mockReturnValue(minute + 61_000);
    await owner.mutation(api.boards.appendOps, { boardId, ops: [op('third')] });
    expect(row(t.notices)).not.toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
