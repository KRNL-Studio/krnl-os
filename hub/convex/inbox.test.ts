import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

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

test('mark all read reaches unread items beyond the first 500 open ones', async () => {
  const { t, owner, ws, me } = await world();
  await addNotices(t, { ws, recipientId: me, read: 500, unread: 1 });
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);

  let more = true;
  for (let rounds = 0; more && rounds < 10; rounds++) more = await owner.mutation(api.inbox.markAllRead, { workspaceId: ws });
  expect(more).toBe(false);
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(0);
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

test("mark all done moves only the caller's open items, and leaves their done ones alone", async () => {
  const { t, owner, ws, me } = await world();
  const priya = await signIn(t, 'Priya');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const priyaMe = (await priya.query(api.workspaces.get, { workspaceId: ws }))!.me._id;

  await addInbox(t, { ws, recipientId: me, count: 2 });
  await addInbox(t, { ws, recipientId: me, count: 1, done: true });
  await addInbox(t, { ws, recipientId: priyaMe, count: 2 });

  expect((await owner.mutation(api.inbox.markAllDone, { workspaceId: ws })).more).toBe(false);
  expect(await owner.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  expect(await owner.query(api.inbox.list, { workspaceId: ws, done: true })).toHaveLength(3);
  expect(await openCount(t, me)).toBe(0);
  expect(await openCount(t, priyaMe)).toBe(2);

  expect((await priya.mutation(api.inbox.markAllDone, { workspaceId: ws })).more).toBe(false);
  expect(await openCount(t, priyaMe)).toBe(0);
});

test("mark all done leaves the caller's items in other workspaces open", async () => {
  const { t, owner, ws, me } = await world();
  const other = await owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const otherMe = (await owner.query(api.workspaces.get, { workspaceId: other }))!.me._id;

  await addInbox(t, { ws, recipientId: me, count: 3 });
  await addInbox(t, { ws: other, recipientId: otherMe, count: 4 });

  expect((await owner.mutation(api.inbox.markAllDone, { workspaceId: ws })).more).toBe(false);
  expect(await openCount(t, me)).toBe(0);
  expect(await openCount(t, otherMe)).toBe(4);
  expect(await owner.query(api.inbox.list, { workspaceId: other })).toHaveLength(4);
});

test('mark all done works through more than one page of open items', async () => {
  const { t, owner, ws, me } = await world();
  await addInbox(t, { ws, recipientId: me, count: 450 });
  expect(await openCount(t, me)).toBe(450);

  // The first call moves one page of 200 and says more remain.
  expect((await owner.mutation(api.inbox.markAllDone, { workspaceId: ws })).more).toBe(true);
  expect(await openCount(t, me)).toBe(250);

  let more = true;
  for (let rounds = 0; more && rounds < 10; rounds++) more = (await owner.mutation(api.inbox.markAllDone, { workspaceId: ws })).more;
  expect(more).toBe(false);
  expect(await openCount(t, me)).toBe(0);
});

test('undo after mark all done restores exactly the items it moved, unread ones unread again', async () => {
  const { t, owner, ws, me } = await world();
  const priya = await signIn(t, 'Priya');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await priya.mutation(api.rooms.enter, { code: display });
  const priyaMe = (await priya.query(api.workspaces.get, { workspaceId: ws }))!.me._id;

  await addNotices(t, { ws, recipientId: me, read: 2, unread: 3 });
  await addInbox(t, { ws, recipientId: me, count: 1, done: true });
  await addInbox(t, { ws, recipientId: priyaMe, count: 2 });

  const { more, at, moved } = await owner.mutation(api.inbox.markAllDone, { workspaceId: ws });
  expect(moved).toBe(5);
  expect(more).toBe(false);
  expect(await openCount(t, me)).toBe(0);
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(0);

  // Priya cannot undo it for Rohit: her call only looks at her own items.
  await priya.mutation(api.inbox.markAllDone, { workspaceId: ws });
  expect(await priya.mutation(api.inbox.restoreDone, { workspaceId: ws, at })).toBe(false);
  expect(await openCount(t, me)).toBe(0);

  expect(await owner.mutation(api.inbox.restoreDone, { workspaceId: ws, at })).toBe(false);
  expect(await openCount(t, me)).toBe(5);
  expect(await owner.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(3);
  // The item that was already done stays in Done.
  expect(await owner.query(api.inbox.list, { workspaceId: ws, done: true })).toHaveLength(1);
});

test('undo works through more than one page of restored items', async () => {
  const { t, owner, ws, me } = await world();
  await addInbox(t, { ws, recipientId: me, count: 250 });
  const stamps: number[] = [];
  for (let more = true, rounds = 0; more && rounds < 10; rounds++) {
    const r = await owner.mutation(api.inbox.markAllDone, { workspaceId: ws });
    stamps.push(r.at);
    more = r.more;
  }
  expect(await openCount(t, me)).toBe(0);
  for (const at of new Set(stamps)) {
    let more = true;
    for (let rounds = 0; more && rounds < 10; rounds++) more = await owner.mutation(api.inbox.restoreDone, { workspaceId: ws, at });
    expect(more).toBe(false);
  }
  expect(await openCount(t, me)).toBe(250);
});

test('undo is refused once the items have been in Done for a while', async () => {
  const { t, owner, ws, me } = await world();
  const at = Date.now() - 60 * 60_000;
  await t.run(async (ctx) => {
    await ctx.db.insert('notifications', { recipientId: me, workspaceId: ws, kind: 'mention', title: 'Old', doneAt: at, readAt: at });
  });
  await expect(owner.mutation(api.inbox.restoreDone, { workspaceId: ws, at })).rejects.toThrow(/Too late to undo/);
  expect(await openCount(t, me)).toBe(0);
});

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
