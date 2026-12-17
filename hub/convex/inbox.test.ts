import postgres from 'postgres';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { insertDocuments, runDueJobs } from '../server/engine/runtime';
import { BULK_LIMIT, OPEN_LIMIT, STALE_AFTER_MS } from '../shared/inbox';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
  max: 2,
  onnotice: () => {},
});
afterAll(() => sql.end());
afterEach(() => vi.useRealTimers());

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  return { t, owner, ws, general, me: w!.me._id };
}

/** Notices written straight to the table, oldest first: `read` ones, then `unread` ones. */
async function addNotices(
  t: ReturnType<typeof setup>,
  { ws, recipientId, read, unread }: { ws: any; recipientId: any; read: number; unread: number },
) {
  await t.run(async (ctx) => {
    for (let i = 0; i < read + unread; i++) {
      await ctx.db.insert('notifications', {
        recipientId,
        workspaceId: ws,
        kind: 'mention',
        title: `Notice ${i}`,
        ...(i < read ? { readAt: 1 } : {}),
      });
    }
  });
}

test('a reply notice opens the thread at its root, not at the reply', async () => {
  const { t, owner, ws, general } = await world();
  const priya = await signIn(t, 'Priya');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const root = await owner.mutation(api.messages.send, { channelId: general, body: 'Root' });
  const reply = await priya.mutation(api.messages.send, { channelId: general, body: 'A reply', parentId: root });

  const [item] = await owner.query(api.inbox.list, { workspaceId: ws });
  expect(item.n.messageId).toBe(reply);
  expect(item.threadId).toBe(root);
});

test('the unread count finds an unread item behind a long run of read ones', async () => {
  const { t, owner, ws, me } = await world();
  await addNotices(t, { ws, recipientId: me, read: 150, unread: 1 });
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);
});

/** Items written straight to the table for one recipient. `done` ones are already in Done. */
async function addInbox(
  t: ReturnType<typeof setup>,
  { ws, recipientId, count, done = false }: { ws: any; recipientId: any; count: number; done?: boolean },
) {
  await t.run(async (ctx) => {
    for (let i = 0; i < count; i++) {
      await ctx.db.insert('notifications', {
        recipientId,
        workspaceId: ws,
        kind: 'mention',
        title: `Item ${i}`,
        ...(done ? { doneAt: 1, readAt: 1 } : {}),
      });
    }
  });
}

/** How many of a member's items are still open, counted from the table. */
async function openCount(t: ReturnType<typeof setup>, recipientId: any) {
  return t.run(async (ctx) => {
    const open = await ctx.db
      .query('notifications')
      .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', recipientId).eq('doneAt', undefined))
      .collect();
    return open.length;
  });
}

test("a group's items move to Done together, can be undone, and only the caller's own items move", async () => {
  const { t, owner, ws, me } = await world();
  const priya = await signIn(t, 'Priya');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const priyaMe = (await priya.query(api.workspaces.get, { workspaceId: ws }))!.me._id;
  await addNotices(t, { ws, recipientId: me, read: 0, unread: 3 });
  await addInbox(t, { ws, recipientId: priyaMe, count: 1 });

  const mine = (await owner.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n._id);
  const theirs = (await priya.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n._id);

  await owner.mutation(api.inbox.markManyRead, { workspaceId: ws, ids: [mine[0], ...theirs] });
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(2);
  expect(await priya.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);

  const at = await owner.mutation(api.inbox.markManyDone, { workspaceId: ws, ids: [mine[0], mine[1], ...theirs] });
  expect((await owner.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n._id)).toEqual([mine[2]]);
  expect(await openCount(t, priyaMe)).toBe(1);

  await owner.mutation(api.inbox.restoreDone, { workspaceId: ws, at });
  expect(await openCount(t, me)).toBe(3);
  // The one read before the group moved stays read; the other comes back unread.
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(2);

  await expect(
    owner.mutation(api.inbox.markManyDone, { workspaceId: ws, ids: Array.from({ length: 201 }, () => mine[0]) }),
  ).rejects.toThrow(/At most 200/);
});

type World = Awaited<ReturnType<typeof world>>;

/** A second person in the workspace. */
async function join(w: World, name: string) {
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const who = await signIn(w.t, name);
  await who.mutation(api.rooms.enter, { code: display });
  const me = (await who.query(api.workspaces.get, { workspaceId: w.ws }))!.me._id;
  return { who, me };
}

/** An agent in the workspace, like the ones that run on someone's device. */
async function addAgent(w: World, name: string) {
  return w.t.run((ctx) =>
    ctx.db.insert('members', {
      workspaceId: w.ws,
      name,
      kind: 'agent',
      role: 'member',
      agent: { runtime: 'local', createdBy: w.me },
    }),
  );
}

/** Make an item older than the engine will let a function write it: its creation time is set in the table. */
async function backdate(w: World, id: unknown, age: number) {
  await sql.unsafe(`update ${w.t.schema}.documents set creation_time = $2 where id = $1`, [
    id as string,
    Date.now() - age,
  ]);
}

/** A question `asker` put to `to` in #general: the message and the inbox item that points at it.
 *  `age` backdates the item, as if it had been waiting that long. */
async function addQuestion(
  w: World,
  { asker, to, text = 'Approve this draft?', age = 0 }: { asker: any; to: any; text?: string; age?: number },
) {
  const id = await w.t.run(async (ctx) => {
    const name = (await ctx.db.get('members', asker))!.name;
    const messageId = await ctx.db.insert('messages', {
      workspaceId: w.ws,
      channelId: w.general,
      authorId: asker,
      body: text,
      kind: 'question',
      mentions: [],
      needsReply: true,
    });
    return ctx.db.insert('notifications', {
      workspaceId: w.ws,
      recipientId: to,
      kind: 'question',
      actorId: asker,
      title: `${name} asked a question in #general`,
      preview: text,
      messageId,
      channelId: w.general,
    });
  });
  if (age) await backdate(w, id, age);
  return id;
}

/** Responses to a form, as the form writes them. `legacy` ones are kind comment, as they were before form_response. */
async function addResponses(w: World, form: string, count: number, { legacy = false }: { legacy?: boolean } = {}) {
  const docId = await w.owner.mutation(api.docs.create, { workspaceId: w.ws, title: `Response to ${form}` });
  await w.t.run(async (ctx) => {
    for (let i = 0; i < count; i++)
      await ctx.db.insert('notifications', {
        workspaceId: w.ws,
        recipientId: w.me,
        kind: legacy ? 'comment' : 'form_response',
        title: `New response to ${form}`,
        docId,
      });
  });
}

const list = (who: World['owner'], ws: World['ws']) => who.query(api.inbox.list, { workspaceId: ws });
const badge = (who: World['owner'], ws: World['ws']) => who.query(api.inbox.unreadCount, { workspaceId: ws });
const idsOf = (items: { n: { _id: Id<'notifications'> } }[]) => items.map((i) => i.n._id);

test('items from one form, one agent or one channel are one group on the server, and the badge counts groups', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  await addResponses(w, '[audit] form test', 3);
  await addResponses(w, 'Contact us', 2);
  for (let i = 0; i < 4; i++) await addQuestion(w, { asker: bot, to: w.me, text: `Approve X draft ${i}?` });
  await addNotices(w.t, { ws: w.ws, recipientId: w.me, read: 0, unread: 1 });

  const items = await list(w.owner, w.ws);
  expect(items).toHaveLength(10);
  const sources = new Map<string, typeof items>();
  for (const i of items) sources.set(i.source.key, [...(sources.get(i.source.key) ?? []), i]);
  expect([...sources.values()].map((g) => g.length).sort()).toEqual([1, 2, 3, 4]);
  const named = (kind: string) => [...sources.values()].filter((g) => g[0].source.kind === kind);
  expect(named('agent').map((g) => g[0].source.name)).toEqual(['cube-comms@rog']);
  expect(
    named('form')
      .map((g) => [g[0].source.name, g.length])
      .sort(),
  ).toEqual([
    ['Contact us', 2],
    ['[audit] form test', 3],
  ]);

  // One dot per group, not per item: 3 + 2 + 4 + 1 unread items are 4 rows.
  expect(await badge(w.owner, w.ws)).toBe(4);
  // Reading one form's responses takes that group out of the count and nothing else.
  const audit = items.filter((i) => i.source.name === '[audit] form test');
  await w.owner.mutation(api.inbox.markManyRead, { workspaceId: w.ws, ids: idsOf(audit) });
  expect(await badge(w.owner, w.ws)).toBe(3);
});

test('responses written before form_response existed join the form they belong to', async () => {
  const w = await world();
  await addResponses(w, 'Contact us', 2, { legacy: true });
  await addResponses(w, 'Contact us', 2);
  const items = await list(w.owner, w.ws);
  expect(items.map((i) => i.n.kind).sort()).toEqual(['comment', 'comment', 'form_response', 'form_response']);
  expect(new Set(items.map((i) => i.source.key)).size).toBe(1);
  expect(items.every((i) => i.source.kind === 'form')).toBe(true);
  expect(await badge(w.owner, w.ws)).toBe(1);
});

test('an issue and a thread are sources too, and a comment on an issue is not mistaken for a form response', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const project = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Launch' });
  const issue = await priya.who.mutation(api.issues.create, { projectId: project, title: 'Pricing', assigneeId: w.me });
  await priya.who.mutation(api.issues.comment, { issueId: issue.id, body: `<@${w.me}> look` });
  await priya.who.mutation(api.issues.comment, { issueId: issue.id, body: `<@${w.me}> again` });
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Root' });
  await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'One', parentId: root });
  await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'Two', parentId: root });

  const items = await list(w.owner, w.ws);
  const byKind = (kind: string) => items.filter((i) => i.source.kind === kind);
  expect(byKind('issue').length).toBeGreaterThanOrEqual(3);
  expect(new Set(byKind('issue').map((i) => i.source.key)).size).toBe(1);
  expect(byKind('issue')[0].source.name).toBe('Pricing');
  expect(byKind('thread')).toHaveLength(2);
  expect(new Set(byKind('thread').map((i) => i.source.key)).size).toBe(1);
  expect(byKind('form')).toEqual([]);
});

test('a snoozed item leaves the list and the badge, and returns unread when the time passes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const w = await world();
  await addNotices(w.t, { ws: w.ws, recipientId: w.me, read: 1, unread: 2 });
  const [c, b, a] = idsOf(await list(w.owner, w.ws)); // newest first: Notice 2, 1, 0
  expect(await badge(w.owner, w.ws)).toBe(2);

  // `a` was already read; snoozing it is "bring this back to me", so it returns as new.
  const until = Date.now() + HOUR;
  expect(await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [a, b], until })).toBe(2);
  expect(idsOf(await list(w.owner, w.ws))).toEqual([c]);
  expect(await badge(w.owner, w.ws)).toBe(1);
  const snoozed = await w.owner.query(api.inbox.snoozed, { workspaceId: w.ws });
  expect(idsOf(snoozed).sort()).toEqual([a, b].sort());
  expect(snoozed.every((i) => i.n.snoozedUntil === until)).toBe(true);

  vi.setSystemTime(Date.now() + 30 * 60_000);
  expect(idsOf(await list(w.owner, w.ws))).toEqual([c]);

  vi.setSystemTime(until + 1);
  expect(idsOf(await list(w.owner, w.ws))).toEqual([c, b, a]);
  expect(await badge(w.owner, w.ws)).toBe(3);
  expect(await w.owner.query(api.inbox.snoozed, { workspaceId: w.ws })).toEqual([]);
});

test('the scheduled wake ends the snooze for the item, so an open page hears about it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const w = await world();
  await addInbox(w.t, { ws: w.ws, recipientId: w.me, count: 2 });
  const [first, second] = idsOf(await list(w.owner, w.ws));
  const until = Date.now() + HOUR;
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [first], until });
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [second], until: until + DAY });
  const row = (id: Id<'notifications'>) => w.t.run((ctx) => ctx.db.get('notifications', id));

  // Not due yet: nothing changes.
  await w.t.withEngine(() => runDueJobs());
  expect((await row(first))!.snoozedUntil).toBe(until);

  // Each snooze also started a run of its wake in the background, which reads the clock. Let those runs end
  // first: one that read the moved clock woke the item beside the sweep, which then found nothing due.
  await w.t.finishInProgressScheduledFunctions();
  vi.setSystemTime(until + 1);
  await w.t.withEngine(() => runDueJobs());
  const woken = (await row(first))!;
  expect(woken.snoozedUntil).toBeUndefined();
  expect(woken.returnedAt).toBe(until);
  // The other is still snoozed for its own day.
  expect((await row(second))!.snoozedUntil).toBe(until + DAY);
});

test('a group snoozes together, and unsnoozing brings it back', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  for (let i = 0; i < 3; i++) await addQuestion(w, { asker: bot, to: w.me });
  await addResponses(w, 'Contact us', 2);
  const group = (await list(w.owner, w.ws)).filter((i) => i.source.kind === 'agent');
  expect(group).toHaveLength(3);

  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: idsOf(group), until: Date.now() + DAY });
  expect((await list(w.owner, w.ws)).every((i) => i.source.kind === 'form')).toBe(true);
  expect(await badge(w.owner, w.ws)).toBe(1);

  await w.owner.mutation(api.inbox.unsnooze, { workspaceId: w.ws, ids: idsOf(group) });
  expect(await list(w.owner, w.ws)).toHaveLength(5);
  expect(await badge(w.owner, w.ws)).toBe(2);
});

test('a snooze must end in the future and within a year, and moving an item to Done ends it', async () => {
  const w = await world();
  await addInbox(w.t, { ws: w.ws, recipientId: w.me, count: 1 });
  const [id] = idsOf(await list(w.owner, w.ws));
  await expect(
    w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() - 1 }),
  ).rejects.toThrow(/future/);
  await expect(
    w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() + 400 * DAY }),
  ).rejects.toThrow(/year/);
  await expect(
    w.owner.mutation(api.inbox.snooze, {
      workspaceId: w.ws,
      ids: Array.from({ length: 201 }, () => id),
      until: Date.now() + HOUR,
    }),
  ).rejects.toThrow(/At most 200/);

  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() + HOUR });
  await w.owner.mutation(api.inbox.setDone, { id, done: true });
  // Back from Done, it is open and in the list, not still asleep.
  await w.owner.mutation(api.inbox.setDone, { id, done: false });
  expect(idsOf(await list(w.owner, w.ws))).toEqual([id]);
  // A done item cannot be snoozed.
  await w.owner.mutation(api.inbox.setDone, { id, done: true });
  expect(await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() + HOUR })).toBe(0);
});

test('a question with no activity for seven days moves to Older and stops counting; nothing is deleted', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  const stale = await addQuestion(w, { asker: bot, to: w.me, age: STALE_AFTER_MS + HOUR });
  const fresh = await addQuestion(w, { asker: bot, to: w.me, age: STALE_AFTER_MS - HOUR });
  // Only questions go stale: a mention that old is still waiting where it was.
  await w.t.run((ctx) =>
    ctx.db.insert('notifications', {
      workspaceId: w.ws,
      recipientId: w.me,
      kind: 'mention',
      title: 'Old mention',
      _creationTime: Date.now() - 30 * DAY,
    } as never),
  );

  const items = await list(w.owner, w.ws);
  expect(items).toHaveLength(3);
  expect(Object.fromEntries(items.map((i) => [i.n._id, i.older]))).toEqual({
    [stale as string]: true,
    [fresh as string]: false,
    [items.find((i) => i.n.title === 'Old mention')!.n._id]: false,
  });
  // The fresh question and the old mention count; the stale question does not.
  expect(await badge(w.owner, w.ws)).toBe(2);
  const row = await w.t.run((ctx) => ctx.db.get('notifications', stale));
  expect(row!.doneAt).toBeUndefined();

  // Once only stale questions are left, nothing needs the person.
  await w.owner.mutation(api.inbox.markManyDone, { workspaceId: w.ws, ids: idsOf(items.filter((i) => !i.older)) });
  expect(await badge(w.owner, w.ws)).toBe(0);
  expect((await list(w.owner, w.ws)).map((i) => i.older)).toEqual([true]);
});

test('a stale question that comes back from a snooze is waiting again, not older', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  const id = await addQuestion(w, { asker: bot, to: w.me, age: 6 * DAY });
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() + 3 * DAY });

  // Nine days after it was asked, but only one since it came back.
  vi.setSystemTime(Date.now() + 4 * DAY);
  expect((await list(w.owner, w.ws)).map((i) => i.older)).toEqual([false]);
  expect(await badge(w.owner, w.ws)).toBe(1);
  // Seven days after it came back with no one touching it, it goes Older like any other.
  vi.setSystemTime(Date.now() + 7 * DAY);
  expect((await list(w.owner, w.ws)).map((i) => i.older)).toEqual([true]);
  expect(await badge(w.owner, w.ws)).toBe(0);
});

test('a stale question brought back early from a snooze is waiting again, not older', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  const id = await addQuestion(w, { asker: bot, to: w.me, age: STALE_AFTER_MS + DAY });
  expect((await list(w.owner, w.ws)).map((i) => i.older)).toEqual([true]);

  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [id], until: Date.now() + DAY });
  await w.owner.mutation(api.inbox.unsnooze, { workspaceId: w.ws, ids: [id] });
  // Bring back now is a return like the scheduled one: the week starts again.
  expect((await list(w.owner, w.ws)).map((i) => i.older)).toEqual([false]);
  expect(await badge(w.owner, w.ws)).toBe(1);
});

test('Mark done on one group touches that group alone, and undo brings back what it moved', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  for (let i = 0; i < 3; i++) await addQuestion(w, { asker: bot, to: w.me });
  await addResponses(w, 'Contact us', 2);
  await addInbox(w.t, { ws: w.ws, recipientId: w.me, count: 2 });
  const items = await list(w.owner, w.ws);
  const agent = items.filter((i) => i.source.kind === 'agent');
  const others = items.filter((i) => i.source.kind !== 'agent');
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [others[0].n._id], until: Date.now() + DAY });

  const at = await w.owner.mutation(api.inbox.markManyDone, { workspaceId: w.ws, ids: idsOf(agent) });
  const left = await list(w.owner, w.ws);
  expect(idsOf(left).sort()).toEqual(idsOf(others.slice(1)).sort());
  expect(await w.owner.query(api.inbox.list, { workspaceId: w.ws, done: true })).toHaveLength(3);
  // The snoozed item is still snoozed, not done.
  expect(await w.owner.query(api.inbox.snoozed, { workspaceId: w.ws })).toHaveLength(1);

  await w.owner.mutation(api.inbox.restoreDone, { workspaceId: w.ws, at });
  expect(await list(w.owner, w.ws)).toHaveLength(items.length - 1);
});

test('undo works through more than one page of restored items, and is refused once the items have been done a while', async () => {
  const w = await world();
  const batch = { workspaceId: w.ws, recipientId: w.me, kind: 'mention' };
  await w.t.run(() => insertDocuments('notifications', Array.from({ length: 250 }, (_, i) => ({
    ...batch, title: `Item ${i}`,
  }))));
  const ids = idsOf(await list(w.owner, w.ws));
  expect(ids).toHaveLength(250);
  // Give both bulk calls one stamp so undo has to cross a page boundary.
  const stamp = Date.UTC(2026, 0, 1);
  vi.useFakeTimers({ toFake: ['Date'], now: stamp });
  const mark = (items: typeof ids) => w.owner.mutation(api.inbox.markManyDone, { workspaceId: w.ws, ids: items });
  expect(await mark(ids.slice(0, 200))).toBe(stamp);
  expect(await openCount(w.t, w.me)).toBe(50);
  expect(await mark(ids.slice(200))).toBe(stamp);
  expect(await openCount(w.t, w.me)).toBe(0);
  const restore = () => w.owner.mutation(api.inbox.restoreDone, { workspaceId: w.ws, at: stamp });
  expect(await restore()).toBe(true);
  expect(await openCount(w.t, w.me)).toBe(BULK_LIMIT);
  expect(await restore()).toBe(false);
  expect(await openCount(w.t, w.me)).toBe(250);

  const at = stamp - HOUR;
  await w.t.run((ctx) =>
    ctx.db.insert('notifications', {
      recipientId: w.me,
      workspaceId: w.ws,
      kind: 'mention',
      title: 'Old',
      doneAt: at,
      readAt: at,
    }),
  );
  await expect(w.owner.mutation(api.inbox.restoreDone, { workspaceId: w.ws, at })).rejects.toThrow(/Too late to undo/);
});

test("one person cannot snooze, unsnooze, read or finish another's items", async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  await addInbox(w.t, { ws: w.ws, recipientId: w.me, count: 2 });
  await addInbox(w.t, { ws: w.ws, recipientId: priya.me, count: 1 });
  const mine = idsOf(await list(w.owner, w.ws));
  const hers = idsOf(await list(priya.who, w.ws));
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [mine[0]], until: Date.now() + DAY });

  // Priya names Rohit's items, one snoozed and one open: nothing of his changes.
  expect(await priya.who.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: mine, until: Date.now() + HOUR })).toBe(
    0,
  );
  await priya.who.mutation(api.inbox.unsnooze, { workspaceId: w.ws, ids: mine });
  await priya.who.mutation(api.inbox.markManyDone, { workspaceId: w.ws, ids: mine });
  await priya.who.mutation(api.inbox.markManyRead, { workspaceId: w.ws, ids: mine });
  await expect(priya.who.mutation(api.inbox.setDone, { id: mine[1], done: true })).rejects.toThrow(/Not yours/);
  await expect(priya.who.mutation(api.inbox.markRead, { id: mine[1] })).rejects.toThrow(/Not yours/);
  const rows = await w.t.run(async (ctx) => Promise.all(mine.map((id) => ctx.db.get('notifications', id))));
  expect(rows.map((r) => [r!.doneAt, r!.readAt])).toEqual([
    [undefined, undefined],
    [undefined, undefined],
  ]);
  expect(rows[0]!.snoozedUntil).toBeGreaterThan(Date.now() + HOUR);
  expect(rows[1]!.snoozedUntil).toBeUndefined();

  // And Rohit's snooze never reached hers.
  expect(idsOf(await list(priya.who, w.ws))).toEqual(hers);
  expect(await priya.who.query(api.inbox.snoozed, { workspaceId: w.ws })).toEqual([]);
  expect(await badge(priya.who, w.ws)).toBe(1);
});

test('snoozed items do not use up the page: the visible ones behind them are still listed and counted', async () => {
  const w = await world();
  await addInbox(w.t, { ws: w.ws, recipientId: w.me, count: 3 });
  // Newer than the three, and more of them than a page holds.
  await w.t.run(async (ctx) => {
    for (let i = 0; i < OPEN_LIMIT + 1; i++)
      await ctx.db.insert('notifications', {
        workspaceId: w.ws,
        recipientId: w.me,
        kind: 'mention',
        title: `Asleep ${i}`,
        snoozedUntil: Date.now() + DAY,
      });
  });
  expect((await list(w.owner, w.ws)).map((i) => i.n.title).sort()).toEqual(['Item 0', 'Item 1', 'Item 2']);
  expect(await badge(w.owner, w.ws)).toBe(3);
  expect(await w.owner.query(api.inbox.snoozed, { workspaceId: w.ws })).toHaveLength(OPEN_LIMIT);
}, 60_000);

test('items ticked on the Done tab go back to open together, and only the caller’s own done ones move (KOB-52)', async () => {
  const { t, owner, ws, me } = await world();
  const priya = await signIn(t, 'Priya');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const priyaMe = (await priya.query(api.workspaces.get, { workspaceId: ws }))!.me._id;
  await addNotices(t, { ws, recipientId: me, read: 0, unread: 3 });
  await addNotices(t, { ws, recipientId: priyaMe, read: 0, unread: 1 });
  const mine = (await owner.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n._id);
  const theirs = (await priya.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n._id);
  await owner.mutation(api.inbox.markManyDone, { workspaceId: ws, ids: [mine[0], mine[1]] });
  await priya.mutation(api.inbox.markManyDone, { workspaceId: ws, ids: theirs });

  // mine[2] was never done and Priya's is hers: neither counts.
  expect(
    await owner.mutation(api.inbox.reopenMany, { workspaceId: ws, ids: [mine[0], mine[1], mine[2], ...theirs] }),
  ).toBe(2);
  expect(await openCount(t, me)).toBe(3);
  expect(await owner.query(api.inbox.list, { workspaceId: ws, done: true })).toEqual([]);
  expect(await openCount(t, priyaMe)).toBe(0);
  await expect(
    owner.mutation(api.inbox.reopenMany, { workspaceId: ws, ids: Array.from({ length: 201 }, () => mine[0]) }),
  ).rejects.toThrow(/At most 200/);
});

test('done and undo leave notices about an inaccessible source alone', async () => {
  const w = await world();
  const projectId = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Project' });
  const issue = await w.owner.mutation(api.issues.create, { projectId, title: 'Source' });
  const at = Date.now();
  const [hidden, open, visible] = await w.t.run(async (ctx) => {
    const notice = { workspaceId: w.ws, recipientId: w.me, kind: 'mention' as const, title: 'Notice' };
    const hidden = await ctx.db.insert('notifications', { ...notice, issueId: issue.id, doneAt: at, readAt: at });
    const open = await ctx.db.insert('notifications', { ...notice, issueId: issue.id });
    for (let i = 0; i < 200; i++)
      await ctx.db.insert('notifications', { ...notice, issueId: issue.id, doneAt: at, readAt: at });
    const visible = await ctx.db.insert('notifications', { ...notice, doneAt: at, readAt: at });
    await ctx.db.delete('issues', issue.id);
    return [hidden, open, visible];
  });

  await expect(w.owner.mutation(api.inbox.setDone, { id: open, done: true })).rejects.toThrow(/Already gone/);
  await expect(w.owner.mutation(api.inbox.setDone, { id: hidden, done: false })).rejects.toThrow(/Already gone/);
  expect(await w.owner.mutation(api.inbox.restoreDone, { workspaceId: w.ws, at })).toBe(false);
  const rows = await w.t.run(async (ctx) => Promise.all([hidden, open, visible].map((id) => ctx.db.get('notifications', id))));
  expect(rows.map((row) => row?.doneAt)).toEqual([at, undefined, undefined]);
});

const waiting = (who: World['owner'], ws: World['ws']) => who.query(api.inbox.waitingCount, { workspaceId: ws });

test('only open questions wait on the person: read or not, but not snoozed, done, Older or for someone else', async () => {
  const w = await world();
  const bot = await addAgent(w, 'cube-comms@rog');
  // An unread FYI item gives a count, but nothing waits.
  await addNotices(w.t, { ws: w.ws, recipientId: w.me, read: 0, unread: 1 });
  expect(await badge(w.owner, w.ws)).toBe(1);
  expect(await waiting(w.owner, w.ws)).toBe(0);

  const asked = await addQuestion(w, { asker: bot, to: w.me });
  expect(await waiting(w.owner, w.ws)).toBe(1);
  // Reading a question does not answer it.
  await w.owner.mutation(api.inbox.markRead, { id: asked });
  expect(await waiting(w.owner, w.ws)).toBe(1);

  await addQuestion(w, { asker: bot, to: w.me, age: STALE_AFTER_MS + HOUR });
  const later = await addQuestion(w, { asker: bot, to: w.me });
  await w.owner.mutation(api.inbox.snooze, { workspaceId: w.ws, ids: [later], until: Date.now() + DAY });
  const priya = await signIn(w.t, 'Priya');
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const theirs = await w.t.run(async (ctx) => (await ctx.db.query('members').collect()).find((m) => m.name === 'Priya')!._id);
  await addQuestion(w, { asker: bot, to: theirs });
  expect(await waiting(w.owner, w.ws)).toBe(1);
  expect(await waiting(priya, w.ws)).toBe(1);

  await w.owner.mutation(api.inbox.setDone, { id: asked, done: true });
  expect(await waiting(w.owner, w.ws)).toBe(0);
  const outsider = await signIn(w.t, 'Bob');
  expect(await waiting(outsider, w.ws)).toBe(0);
});
