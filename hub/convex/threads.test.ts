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

async function join(t: ReturnType<typeof setup>, owner: Awaited<ReturnType<typeof signIn>>, ws: any, name: string) {
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const who = await signIn(t, name);
  await who.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  return { who, id: members.find((m) => m.member.name === name)!.member._id };
}

/** Replies written straight to the table, so a long thread costs one step rather than one call each. */
async function addReplies(
  t: ReturnType<typeof setup>,
  { ws, channelId, rootId, authorId, count, body }: { ws: any; channelId: any; rootId: any; authorId: any; count: number; body: string },
) {
  await t.run(async (ctx) => {
    for (let i = 0; i < count; i++) {
      await ctx.db.insert('messages', { workspaceId: ws, channelId, parentId: rootId, authorId, body: `${body} ${i}`, kind: 'note', mentions: [] });
    }
  });
}

test('a long thread shows its newest replies, including one written after the first 500', async () => {
  const { t, owner, ws, general, me } = await world();
  const root = await owner.mutation(api.messages.send, { channelId: general, body: 'Root' });
  await addReplies(t, { ws, channelId: general, rootId: root, authorId: me, count: 501, body: 'Earlier' });
  const newest = await owner.mutation(api.messages.send, { channelId: general, body: 'Newest', parentId: root });

  const thread = await owner.query(api.messages.thread, { rootId: root });
  expect(thread!.replies.at(-1)!.message._id).toBe(newest);
  expect(thread!.replies).toHaveLength(200);
  expect(thread!.hasEarlier).toBe(true);
});

test('earlier replies load a page at a time, oldest first within the page', async () => {
  const { t, owner, ws, general, me } = await world();
  const root = await owner.mutation(api.messages.send, { channelId: general, body: 'Root' });
  await addReplies(t, { ws, channelId: general, rootId: root, authorId: me, count: 250, body: 'Reply' });

  const first = await owner.query(api.messages.thread, { rootId: root });
  expect(first!.replies).toHaveLength(200);
  expect(first!.replies[0].message.body).toBe('Reply 50');
  expect(first!.hasEarlier).toBe(true);

  const all = await owner.query(api.messages.thread, { rootId: root, limit: 400 });
  expect(all!.replies).toHaveLength(250);
  expect(all!.replies[0].message.body).toBe('Reply 0');
  expect(all!.hasEarlier).toBe(false);
});

test('a participant who first speaks after reply 200 hears the next reply', async () => {
  const { t, owner, ws, general, me } = await world();
  const priya = await join(t, owner, ws, 'Priya');
  const root = await owner.mutation(api.messages.send, { channelId: general, body: 'Root' });
  await addReplies(t, { ws, channelId: general, rootId: root, authorId: me, count: 200, body: 'Early' });
  await priya.who.mutation(api.messages.send, { channelId: general, body: 'Late to this', parentId: root });

  await owner.mutation(api.messages.send, { channelId: general, body: 'Next', parentId: root });
  const inbox = await priya.who.query(api.inbox.list, { workspaceId: ws });
  expect(inbox.map((i) => i.n.kind)).toEqual(['reply']);
  expect(inbox[0].n.preview).toBe('Next');
});
