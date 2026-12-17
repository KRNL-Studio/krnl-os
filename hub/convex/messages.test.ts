import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const valeChat = w!.channels.find((c) => c.projectId === vale)!._id;
  return { t, owner, ws, vale, general, valeChat };
}

async function join(t: ReturnType<typeof setup>, owner: Awaited<ReturnType<typeof signIn>>, ws: any, name: string, opts: any = {}) {
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, ...opts });
  const who = await signIn(t, name);
  await who.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  return { who, id: members.find((m) => m.member.name === name)!.member._id };
}

test('mentions land in the inbox; replies reach everyone in the thread', async () => {
  const { t, owner, ws, general } = await world();
  const priya = await join(t, owner, ws, 'Priya');
  const root = await owner.mutation(api.messages.send, { channelId: general, body: `Can you look, <@${priya.id}>?` });

  const inbox = await priya.who.query(api.inbox.list, { workspaceId: ws });
  expect(inbox).toHaveLength(1);
  expect(inbox[0].n.kind).toBe('mention');
  expect(inbox[0].n.preview).toBe('Can you look, @Priya?');
  expect(await priya.who.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);

  await priya.who.mutation(api.messages.send, { channelId: general, body: 'On it', parentId: root });
  const mine = await owner.query(api.inbox.list, { workspaceId: ws });
  expect(mine.map((i) => i.n.kind)).toEqual(['reply']);

  const thread = await owner.query(api.messages.thread, { rootId: root });
  expect(thread!.root.message.replyCount).toBe(1);
  expect(thread!.root.names[priya.id]).toBe('Priya');
  const page = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 10, cursor: null } });
  expect(page.page).toHaveLength(1); // replies stay in the thread
});

test('concurrent retries of a reply count and notify once, scoped to its author', async () => {
  const { t, owner, ws, general } = await world();
  const priya = await join(t, owner, ws, 'Priya');
  const parentId = await priya.who.mutation(api.messages.send, { channelId: general, body: 'Ready?' });
  const args = { channelId: general, parentId, body: 'Yes', sendId: 'one-delivery-12345678' };
  const [first, retry] = await Promise.all([owner.mutation(api.messages.deliver, args), owner.mutation(api.messages.deliver, args)]);
  expect(retry).toEqual(first);
  const thread = await priya.who.query(api.messages.thread, { rootId: parentId });
  expect(thread!.root.message.replyCount).toBe(1);
  expect(thread!.replies[0].message.sendId).toBe(args.sendId);
  expect(await priya.who.query(api.inbox.list, { workspaceId: ws })).toHaveLength(1);
  const post = { channelId: general, body: args.body, sendId: args.sendId };
  const sent = await owner.mutation(api.messages.deliver, post);
  expect(sent.id).not.toBe(first.id);
  await owner.mutation(api.messages.edit, { id: sent.id, body: 'Ready now' });
  expect(await owner.mutation(api.messages.deliver, post)).toEqual(sent);
  expect((await owner.query(api.messages.thread, { rootId: sent.id }))!.root.message.body).toBe('Ready now');
  expect((await priya.who.mutation(api.messages.deliver, args)).id).not.toBe(first.id);
  expect((await owner.mutation(api.messages.deliver, { ...args, sendId: 'two-delivery-12345678' })).id).not.toBe(first.id);
});

test('a mention of someone outside the workspace is ignored', async () => {
  const { t, owner, general } = await world();
  const other = await signIn(t, 'Stranger');
  const ws2 = await other.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const theirs = (await other.query(api.members.list, { workspaceId: ws2 }))[0].member._id;
  const id = await owner.mutation(api.messages.send, { channelId: general, body: `hi <@${theirs}>` });
  const thread = await owner.query(api.messages.thread, { rootId: id });
  expect(thread!.root.message.mentions).toEqual([]);
  expect(await other.query(api.inbox.list, { workspaceId: ws2 })).toEqual([]);
});

test('view-only guests read but cannot post; guests cannot see other rooms', async () => {
  const { t, owner, ws, vale, general, valeChat } = await world();
  const perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const guest = await join(t, owner, ws, 'Client', { projectId: vale, perms });
  await owner.mutation(api.messages.send, { channelId: valeChat, body: 'Welcome' });
  const page = await guest.who.query(api.messages.list, { channelId: valeChat, paginationOpts: { numItems: 10, cursor: null } });
  expect(page.page).toHaveLength(1);
  expect((await guest.who.query(api.messages.channel, { channelId: valeChat }))!.canPost).toBe(false);
  await expect(guest.who.mutation(api.messages.send, { channelId: valeChat, body: 'hi' })).rejects.toThrow(/comment access to chat/);
  expect((await guest.who.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 10, cursor: null } })).page).toEqual([]);
  await expect(guest.who.mutation(api.messages.send, { channelId: general, body: 'hi' })).rejects.toThrow();
});

test('only the author edits; admins can delete; a root with replies keeps its thread', async () => {
  const { t, owner, ws, general } = await world();
  const priya = await join(t, owner, ws, 'Priya');
  const root = await priya.who.mutation(api.messages.send, { channelId: general, body: 'first' });
  await owner.mutation(api.messages.send, { channelId: general, body: 'reply', parentId: root });
  await expect(owner.mutation(api.messages.edit, { id: root, body: 'x' })).rejects.toThrow(/your own/);
  await priya.who.mutation(api.messages.edit, { id: root, body: 'first, edited' });
  await owner.mutation(api.messages.remove, { id: root });
  const thread = await owner.query(api.messages.thread, { rootId: root });
  expect(thread!.root.message.body).toMatch(/deleted/);
  expect(thread!.replies).toHaveLength(1);
});

test('editing a message keeps the body separate from its edited timestamp', async () => {
  const { owner, general } = await world();
  const id = await owner.mutation(api.messages.send, { channelId: general, body: 'First draft' });
  for (const body of ['Second draft', 'Final wording']) {
    await owner.mutation(api.messages.edit, { id, body });
    const thread = await owner.query(api.messages.thread, { rootId: id });
    expect(thread?.root.message.body).toBe(body);
    expect(thread?.root.message.editedAt).toBeGreaterThan(0);
  }
});

test('a view-only member cannot edit or delete messages they wrote before (SEC-6, CHAT-1)', async () => {
  const { t, owner, ws, general } = await world();
  const priya = await join(t, owner, ws, 'Priya');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  const root = await priya.who.mutation(api.messages.send, { channelId: general, body: 'written while I could comment' });
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  await expect(priya.who.mutation(api.messages.edit, { id: root, body: 'changed' })).rejects.toThrow(/comment access to chat/);
  await expect(priya.who.mutation(api.messages.remove, { id: root })).rejects.toThrow(/comment access to chat/);
  const thread = await owner.query(api.messages.thread, { rootId: root });
  expect(thread!.root.message.body).toBe('written while I could comment');
});

test('an inbox item goes once its channel or issue feature is no longer open to the member (SEC-3, INBOX-1)', async () => {
  const { t, owner, ws, vale, valeChat } = await world();
  const all = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'none' } as const;
  const guest = await join(t, owner, ws, 'Client', { projectId: vale, perms: all });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const clientId = members.find((m) => m.member.name === 'Client')!.member._id;
  await owner.mutation(api.messages.send, { channelId: valeChat, body: `<@${clientId}> the launch note is private` });
  await owner.mutation(api.issues.create, { projectId: vale, title: 'Pricing', assigneeId: clientId });
  expect((await guest.who.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n.kind).sort()).toEqual(['assigned', 'mention']);

  // Chat turned off: the mention goes, the issue assignment stays.
  await owner.mutation(api.members.setAccess, { memberId: clientId, projectId: vale, perms: { ...all, chat: 'none' } });
  expect((await guest.who.query(api.inbox.list, { workspaceId: ws })).map((i) => i.n.kind)).toEqual(['assigned']);
  expect(await guest.who.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);

  // Project access gone: nothing about it, and its unread count drops to zero.
  await owner.mutation(api.members.setAccess, { memberId: clientId, projectId: vale, perms: null });
  expect(await guest.who.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  expect(await guest.who.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(0);
});

test('a guest mentions only people their directory shows: anyone else stays unnamed and is not told', async () => {
  const { t, owner, ws, vale, valeChat } = await world();
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  const gita = await join(t, owner, ws, 'Gita', { projectId: vale });
  const olu = await join(t, owner, ws, 'Olu', { projectId: ops });
  const rohitId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Rohit')!.member._id;
  const id = await gita.who.mutation(api.messages.send, { channelId: valeChat, body: `<@${olu.id}> and <@${rohitId}>` });
  const thread = await gita.who.query(api.messages.thread, { rootId: id });
  expect(thread!.root.names).toEqual({ [rohitId]: 'Rohit' });
  expect(await olu.who.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  // A member's mention of the same person is named as before.
  const said = await owner.mutation(api.messages.send, { channelId: valeChat, body: `<@${olu.id}>` });
  expect((await owner.query(api.messages.thread, { rootId: said }))!.root.names).toEqual({ [olu.id]: 'Olu' });
});
