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
