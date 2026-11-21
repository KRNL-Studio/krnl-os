// Chat and collaboration: deleting, editing, mentions, questions, #general, presence and guests.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { boardPresenceId, verifyPresence } from '../shared/presence';

const ALL = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } as const;

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const valeChat = w!.channels.find((c) => c.projectId === vale)!._id;
  const ownerId = w!.me._id;
  return { t, owner, ownerId, ws, vale, general, valeChat };
}

type World = Awaited<ReturnType<typeof world>>;

async function join(w: World, name: string, opts: Record<string, unknown> = {}) {
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, ...opts });
  const who = await signIn(w.t, name);
  await who.mutation(api.rooms.enter, { code: display });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  return { who, id: members.find((m) => m.member.name === name)!.member._id };
}

/** An agent on a device whose key `by` made. */
async function agent(w: World, by: Awaited<ReturnType<typeof signIn>>, name: string, doing = 'working') {
  const { key } = await by.mutation(api.keys.create, { workspaceId: w.ws, label: `${name} device` });
  const tokenHash = await sha256(key);
  const call = (action: string, args: object = {}) => w.t.mutation(internal.agentApi.call, { tokenHash, agent: name, action, args }) as Promise<any>;
  await call('checkin', { doing });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  return { call, id: members.find((m) => m.member.name === name)!.member._id };
}

const inbox = (who: Awaited<ReturnType<typeof signIn>>, ws: Id<'workspaces'>) => who.query(api.inbox.list, { workspaceId: ws });

test('1. a deleted message leaves every inbox and the agent check-in', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const bot = await agent(w, w.owner, 'codex@test');

  // A root with no replies goes outright.
  const alone = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${priya.id}> <@${bot.id}> the password is hunter2` });
  expect(await inbox(priya.who, w.ws)).toHaveLength(1);
  expect(JSON.stringify(await bot.call('checkin'))).toContain('hunter2');
  await w.owner.mutation(api.messages.remove, { id: alone });
  expect(await inbox(priya.who, w.ws)).toEqual([]);
  expect(await priya.who.query(api.inbox.unreadCount, { workspaceId: w.ws })).toBe(0);
  expect(JSON.stringify(await bot.call('checkin'))).not.toContain('hunter2');

  // A root with replies keeps its place, but not its words, in anyone's inbox.
  const root = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${priya.id}> <@${bot.id}> the key is swordfish` });
  await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'noted', parentId: root });
  await w.owner.mutation(api.messages.remove, { id: root });
  expect(JSON.stringify(await inbox(priya.who, w.ws))).not.toContain('swordfish');
  expect(JSON.stringify(await bot.call('checkin', { full: true }))).not.toContain('swordfish');

  // A deleted reply goes too.
  const reply = await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${priya.id}> pin is 4321`, parentId: root });
  await w.owner.mutation(api.messages.remove, { id: reply });
  expect(JSON.stringify(await inbox(priya.who, w.ws))).not.toContain('4321');
});

test('2. the author cannot edit an admin-deleted root back', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const root = await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'something rude' });
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'please stop', parentId: root });
  await w.owner.mutation(api.messages.remove, { id: root });
  await expect(priya.who.mutation(api.messages.edit, { id: root, body: 'something rude again' })).rejects.toThrow(/deleted/);
  const thread = await w.owner.query(api.messages.thread, { rootId: root });
  expect(thread!.root.message.body).toMatch(/deleted/);
  expect(thread!.root.message.deletedAt).toBeTypeOf('number');
});

test('a project grant of nothing shows no project, as a workspace-wide grant of nothing shows none (kob-451)', async () => {
  const w = await world();
  const ops = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Ops' });
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const seen = async () => (await guest.who.query(api.workspaces.get, { workspaceId: w.ws }))!.projects.map((p) => p.project.name).sort();
  expect(await seen()).toEqual(['Vale']);
  const none = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } as const;
  await w.t.run(async (ctx: any) => ctx.db.insert('grants', { workspaceId: w.ws, memberId: guest.id, projectId: ops, perms: none }));
  expect(await seen()).toEqual(['Vale']);
  await w.t.run(async (ctx: any) => {
    const grant = (await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q: any) => q.eq('memberId', guest.id).eq('projectId', ops)).take(1))[0];
    await ctx.db.patch('grants', grant._id, { perms: { ...none, docs: 'view' } });
  });
  expect(await seen()).toEqual(['Ops', 'Vale']);
});

test('3. guests do not see what agents are doing', async () => {
  const w = await world();
  const bot = await agent(w, w.owner, 'codex@test', 'fixing SEC-12 in Payroll');
  await w.owner.mutation(api.members.setAccess, { memberId: bot.id, projectId: w.vale, perms: ALL });
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const member = await join(w, 'Priya');

  const seen = await guest.who.query(api.members.list, { workspaceId: w.ws });
  expect(seen.some((m) => m.member._id === bot.id)).toBe(true);
  expect(JSON.stringify(seen)).not.toContain('SEC-12');
  const people = await guest.who.query(api.members.ofProject, { projectId: w.vale });
  expect(people.some((p) => p.id === bot.id)).toBe(true);
  expect(JSON.stringify(people)).not.toContain('SEC-12');

  // Members of the team still see it.
  expect(JSON.stringify(await member.who.query(api.members.list, { workspaceId: w.ws }))).toContain('SEC-12');
});

test('4. an agent question goes to the thread it was asked in, not the workspace owners', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const bot = await agent(w, w.owner, 'codex@test');
  const root = await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'Can someone tidy the copy?' });

  await bot.call('post', { reply_to: root, text: 'British or American spelling?', needs_reply: true });
  expect((await inbox(priya.who, w.ws)).map((i) => i.n.kind)).toEqual(['question']);
  // Rohit owns the workspace and the device, but was not in the thread.
  expect(await inbox(w.owner, w.ws)).toEqual([]);
});

test('5. a mention of someone who cannot see the channel is reported, and an admin can share it', async () => {
  const w = await world();
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const priya = await join(w, 'Priya');

  // A workspace channel: a project guest cannot be let in from here.
  const there = await w.owner.mutation(api.messages.deliver, { channelId: w.general, body: `<@${guest.id}> see this` });
  expect(there.notTold).toEqual([{ id: guest.id, name: 'Client', canShare: false }]);
  expect(await inbox(guest.who, w.ws)).toEqual([]);

  // A restricted folder in the guest's project: an admin can let them in.
  const folder = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Inner' });
  await w.owner.mutation(api.folders.setAccess, { folderId: folder, members: [] });
  const inner = await w.owner.mutation(api.channels.create, { workspaceId: w.ws, projectId: w.vale, folderId: folder, name: 'inner' });
  const sent = await w.owner.mutation(api.messages.deliver, { channelId: inner, body: `<@${guest.id}> plans` });
  expect(sent.notTold).toEqual([{ id: guest.id, name: 'Client', canShare: true }]);
  expect(sent.nobodyTold).toBe(false);

  // Someone who is not an admin hears who missed out, but cannot share.
  await w.owner.mutation(api.folders.setAccess, { folderId: folder, members: [priya.id] });
  const theirs = await priya.who.mutation(api.messages.deliver, { channelId: inner, body: `<@${guest.id}> hello` });
  expect(theirs.notTold).toEqual([{ id: guest.id, name: 'Client', canShare: false }]);
  await expect(priya.who.mutation(api.messages.shareMention, { messageId: theirs.id, memberId: guest.id })).rejects.toThrow(/admin/);

  await w.owner.mutation(api.messages.shareMention, { messageId: sent.id, memberId: guest.id });
  expect(await guest.who.query(api.messages.channel, { channelId: inner })).not.toBeNull();
  expect((await inbox(guest.who, w.ws)).map((i) => i.n.messageId)).toEqual([sent.id]);
});

test('6. a question nobody was asked is routed or reported', async () => {
  const w = await world();
  const priya = await join(w, 'Priya', { role: 'admin' });

  // A person asking the room is told nobody heard.
  const asked = await w.owner.mutation(api.messages.deliver, { channelId: w.general, body: 'Who has the logo files?', needsReply: true });
  expect(asked.nobodyTold).toBe(true);
  // It says so on the question, instead of waiting in the channel as "Needs a reply" for no one, and is in nobody's inbox.
  const unasked = (await w.owner.query(api.messages.thread, { rootId: asked.id }))!.root.message;
  expect(unasked.needsReply).toBe(true);
  expect(unasked.noOneAsked).toBe(true);
  expect(await inbox(priya.who, w.ws)).toEqual([]);
  expect(await w.owner.query(api.inbox.unreadCount, { workspaceId: w.ws })).toBe(0);
  // In a thread, its voices hear it.
  const root = await priya.who.mutation(api.messages.send, { channelId: w.general, body: 'Logo update' });
  const inThread = await w.owner.mutation(api.messages.deliver, { channelId: w.general, body: 'Which version?', parentId: root, needsReply: true });
  expect(inThread.nobodyTold).toBe(false);
  expect((await inbox(priya.who, w.ws)).map((i) => i.n.kind)).toEqual(['question']);
  const replies = (await w.owner.query(api.messages.thread, { rootId: root }))!.replies;
  expect(replies.find((r) => r.message._id === inThread.id)!.message.noOneAsked).toBeUndefined();

  // An agent asking the room reaches the person whose device it runs on, not every owner.
  const bot = await agent(w, priya.who, 'claude@test');
  const posted = await bot.call('post', { channel: 'general', text: 'Shall I ship it?', needs_reply: true });
  expect(posted.nobodyTold).toBeUndefined();
  expect((await inbox(priya.who, w.ws)).filter((i) => i.n.kind === 'question')).toHaveLength(2);
  expect(await inbox(w.owner, w.ws)).toEqual([]);
});

test('6b. a question nobody was asked stops saying so once someone is asked', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const asked = await w.owner.mutation(api.messages.deliver, { channelId: w.general, body: 'Who has the logo files?', needsReply: true });
  const flag = async () => (await w.owner.query(api.messages.thread, { rootId: asked.id }))!.root.message.noOneAsked;
  expect(await flag()).toBe(true);
  await w.owner.mutation(api.messages.edit, { id: asked.id, body: `<@${priya.id}> who has the logo files?` });
  expect(await flag()).toBeUndefined();
  expect((await inbox(priya.who, w.ws)).map((i) => i.n.kind)).toEqual(['question']);
});

test('7. an edit that adds a mention notifies, under the same rules as a post', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const sam = await join(w, 'Sam');
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  await w.owner.mutation(api.members.remove, { memberId: sam.id });

  const id = await w.owner.mutation(api.messages.send, { channelId: w.general, body: 'Draft ready' });
  const reach = await w.owner.mutation(api.messages.edit, { id, body: `Draft ready <@${priya.id}> <@${sam.id}> <@${guest.id}>` });
  expect(reach.notTold.map((x) => x.name)).toEqual(['Client']);
  expect((await inbox(priya.who, w.ws)).map((i) => i.n.kind)).toEqual(['mention']);
  const thread = await w.owner.query(api.messages.thread, { rootId: id });
  expect(thread!.root.message.mentions).not.toContain(sam.id);

  // Editing again does not tell Priya twice.
  await w.owner.mutation(api.messages.edit, { id, body: `Draft ready, <@${priya.id}>` });
  expect(await inbox(priya.who, w.ws)).toHaveLength(1);
});

test('8. #general cannot be renamed or deleted, and no other channel can take its name', async () => {
  const w = await world();
  await expect(w.owner.mutation(api.channels.update, { channelId: w.general, name: 'lobby' })).rejects.toThrow(/general/);
  await expect(w.owner.mutation(api.channels.update, { channelId: w.valeChat, name: 'renamed' })).rejects.toThrow(/general/);
  await expect(w.owner.mutation(api.channels.remove, { channelId: w.general, confirm: '#general' })).rejects.toThrow(/general/);
  const other = await w.owner.mutation(api.channels.create, { workspaceId: w.ws, name: 'random' });
  await expect(w.owner.mutation(api.channels.update, { channelId: other, name: 'General' })).rejects.toThrow(/already exists/);
  // Its topic can still change.
  await w.owner.mutation(api.channels.update, { channelId: w.general, topic: 'Hello' });
});

test('10. a presence pass names its member, so nobody can speak as someone else', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const mine = await priya.who.query(api.presence.room, { roomId: w.ws });
  expect(mine.memberId).toBe(priya.id);
  expect(await verifyPresence(mine.key, mine.topic, { userId: priya.id, pass: mine.pass })).toBe(true);
  // Priya's pass does not let her say Rohit is here, or work in another room.
  expect(await verifyPresence(mine.key, mine.topic, { userId: w.ownerId, pass: mine.pass })).toBe(false);
  expect(await verifyPresence(mine.key, 'atlas-p-other', { userId: priya.id, pass: mine.pass })).toBe(false);
  expect(await verifyPresence(mine.key, mine.topic, { userId: w.ownerId })).toBe(false);
});

test('10a. a board presence pass names its member and their name, only for those who can see the board', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const boardId = await w.owner.mutation(api.boards.create, { workspaceId: w.ws, projectId: w.vale, name: 'Plan' });
  const mine = (await priya.who.query(api.presence.boardRoom, { boardId }))!;
  expect([mine.memberId, mine.name]).toEqual([priya.id, 'Priya']);
  const as = (id: string, name: string) => ({ userId: boardPresenceId(id, name), pass: mine.pass });
  expect(await verifyPresence(mine.key, mine.topic, as(priya.id, 'Priya'))).toBe(true);
  // Her pass does not let her go by another name, or say someone else is here.
  expect(await verifyPresence(mine.key, mine.topic, as(priya.id, 'Rohit'))).toBe(false);
  expect(await verifyPresence(mine.key, mine.topic, as(w.ownerId, 'Priya'))).toBe(false);
  // One room a board, apart from the workspace's.
  expect((await priya.who.query(api.presence.room, { roomId: w.ws })).topic).not.toBe(mine.topic);
  const other = await w.owner.mutation(api.boards.create, { workspaceId: w.ws, projectId: w.vale, name: 'Other' });
  expect((await priya.who.query(api.presence.boardRoom, { boardId: other }))!.topic).not.toBe(mine.topic);
  // Someone who cannot see the board, and an archived board, have no room.
  const stranger = await signIn(w.t, 'Stranger');
  await stranger.mutation(api.workspaces.create, { name: 'Elsewhere' });
  expect(await stranger.query(api.presence.boardRoom, { boardId })).toBeNull();
  await w.owner.mutation(api.boards.update, { boardId, archived: true });
  expect(await priya.who.query(api.presence.boardRoom, { boardId })).toBeNull();
});

test('11. a guest sees only the people in their projects', async () => {
  const w = await world();
  const ops = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Ops' });
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const sam = await join(w, 'Sam', { projectId: ops, perms: ALL, role: 'member' });
  const priya = await join(w, 'Priya');

  const names = (rows: { member: { name: string } }[]) => rows.map((r) => r.member.name).sort();
  expect(names(await guest.who.query(api.members.list, { workspaceId: w.ws }))).toEqual(['Client', 'Priya', 'Rohit']);
  const mentionable = await guest.who.query(api.members.mentionable, { workspaceId: w.ws });
  expect(mentionable.map((m) => m.name).sort()).toEqual(['Client', 'Priya', 'Rohit']);
  // Everyone else still sees the whole team.
  expect(names(await priya.who.query(api.members.list, { workspaceId: w.ws }))).toContain('Sam');
  expect(sam.id).toBeTruthy();
});

/** A guest on Vale, and five agents on five devices: one let into Vale only, one into Ops only, one into both,
 *  one with the workspace-wide access a device gets when it connects (so it reaches every project), and one let
 *  into Vale whose device key allows nothing, so it can do nothing there. */
async function roster() {
  const w = await world();
  const ops = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Ops' });
  const names = ['vale-bot', 'ops-bot', 'both-bot', 'anywhere-bot', 'capped-bot'] as const;
  const bots = {} as Record<(typeof names)[number], Awaited<ReturnType<typeof agent>>>;
  for (const name of names) {
    bots[name] = await agent(w, w.owner, name);
    // Only anywhere-bot keeps the workspace-wide grant its device gave it.
    if (name !== 'anywhere-bot') await w.owner.mutation(api.members.setAccess, { memberId: bots[name].id, projectId: undefined, perms: null });
  }
  const grant = (name: (typeof names)[number], projectId: Id<'projects'>) => w.owner.mutation(api.members.setAccess, { memberId: bots[name].id, projectId, perms: ALL });
  await grant('vale-bot', w.vale);
  await grant('ops-bot', ops);
  await grant('both-bot', w.vale);
  await grant('both-bot', ops);
  await grant('capped-bot', w.vale);
  await w.t.run(async (ctx: any) => {
    const capped = await ctx.db.get('members', bots['capped-bot'].id);
    await ctx.db.patch('apiKeys', capped.agent.keyId, { perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  });
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const priya = await join(w, 'Priya');
  const idOf = (name: (typeof names)[number]) => bots[name].id;
  return { ...w, ops, bots, guest, priya, idOf };
}

const agentNames = (rows: { member: { name: string; kind: string } }[]) => rows.filter((r) => r.member.kind === 'agent').map((r) => r.member.name).sort();

test('12. a guest sees only the agents let into their project, in the directory, the picker and the project panel', async () => {
  const r = await roster();
  const list = (who: typeof r.guest) => who.who.query(api.members.list, { workspaceId: r.ws });
  const picker = (who: typeof r.guest) => who.who.query(api.members.mentionable, { workspaceId: r.ws });
  const panel = (who: typeof r.guest, projectId: Id<'projects'>) => who.who.query(api.members.ofProject, { projectId });
  const guestAgents = ['both-bot', 'vale-bot'];

  expect(agentNames(await list(r.guest))).toEqual(guestAgents);
  expect((await picker(r.guest)).filter((m) => m.kind === 'agent').map((m) => m.name).sort()).toEqual(guestAgents);
  expect((await panel(r.guest, r.vale)).filter((p) => p.kind === 'agent').map((p) => p.name).sort()).toEqual(guestAgents);
  expect(await panel(r.guest, r.ops)).toEqual([]);

  // People are as before: the guest, and the people who reach Vale.
  expect((await list(r.guest)).filter((m) => m.member.kind === 'human').map((m) => m.member.name).sort()).toEqual(['Client', 'Priya', 'Rohit']);

  // Everyone who is not a guest sees what they saw before, workspace-wide agents and all.
  const all = ['anywhere-bot', 'both-bot', 'capped-bot', 'ops-bot', 'vale-bot'];
  for (const who of [r.priya, { who: r.owner }]) {
    expect(agentNames(await list(who as typeof r.guest))).toEqual(all);
    expect((await picker(who as typeof r.guest)).filter((m) => m.kind === 'agent').map((m) => m.name).sort()).toEqual(all);
  }
  expect((await panel({ who: r.owner } as typeof r.guest, r.vale)).filter((p) => p.kind === 'agent').map((p) => p.name).sort()).toEqual(['anywhere-bot', 'both-bot', 'vale-bot']);
});

test('13. a guest gets no hidden agent from the run, device and assignee queries either', async () => {
  const r = await roster();
  const hidden = ['ops-bot', 'anywhere-bot', 'capped-bot'] as const;
  const shown = ['vale-bot', 'both-bot'] as const;

  const availability = await r.guest.who.query(api.runLimits.availability, { workspaceId: r.ws });
  expect(availability.map((a) => a.agentId).sort()).toEqual(shown.map(r.idOf).sort());

  const devices = await r.guest.who.query(api.runLimits.devices, { workspaceId: r.ws });
  expect(devices.map((d) => d.label).sort()).toEqual(shown.map((n) => `${n} device`).sort());

  const assignable = await r.guest.who.query(api.issues.assignable, { projectId: r.vale });
  for (const n of shown) expect(assignable).toContain(r.idOf(n));
  for (const n of hidden) expect(assignable).not.toContain(r.idOf(n));

  // Nothing an answer says names a hidden agent, its device or its id.
  const answers = JSON.stringify([
    await r.guest.who.query(api.members.list, { workspaceId: r.ws }),
    await r.guest.who.query(api.members.mentionable, { workspaceId: r.ws }),
    await r.guest.who.query(api.members.ofProject, { projectId: r.vale }),
    availability,
    devices,
    assignable,
    await r.guest.who.query(api.runs.list, { workspaceId: r.ws }),
    await r.guest.who.query(api.keys.list, { workspaceId: r.ws }),
  ]);
  for (const n of hidden) {
    expect(answers).not.toContain(n);
    expect(answers).not.toContain(r.idOf(n));
  }

  // Members still get the whole roster of devices and agents.
  expect((await r.priya.who.query(api.runLimits.availability, { workspaceId: r.ws })).map((a) => a.agentId)).toEqual(expect.arrayContaining(hidden.map(r.idOf)));
  expect((await r.priya.who.query(api.runLimits.devices, { workspaceId: r.ws })).map((d) => d.label)).toEqual(expect.arrayContaining(hidden.map((n) => `${n} device`)));
});

test('14. run availability says where an agent runs and whether a run would start, and never tells a guest a named agent’s host', async () => {
  const w = await world();
  const guest = await join(w, 'Client', { projectId: w.vale, perms: ALL });
  const priya = await join(w, 'Priya');
  const host = await agent(w, w.owner, 'claude-code@rog');
  await host.call('runner_poll', { agents: ['claude-code@rog'], device: 'rog' });
  const scout = await w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Scout', hostId: host.id });
  await w.owner.mutation(api.members.setAccess, { memberId: scout, projectId: w.vale, perms: ALL });
  // Checked in, with no runner: a mention or an assignment only reaches its inbox (lib/agentHooks.ts).
  const inboxOnly = await agent(w, w.owner, 'cloud@inbox');
  const of = async (who: typeof priya.who, id: string) => (await who.query(api.runLimits.availability, { workspaceId: w.ws })).find((a) => a.agentId === id);

  expect(await of(priya.who, host.id)).toMatchObject({ runner: true, device: 'rog' });
  expect(await of(priya.who, scout)).toMatchObject({ runner: true, device: 'rog' });
  expect(await of(priya.who, inboxOnly.id)).toMatchObject({ runner: false, device: 'inbox' });
  const seen = await of(guest.who, scout);
  expect(seen).toMatchObject({ runner: true });
  expect(seen?.device).toBeUndefined();
  // A guest who still holds workspace-wide access sees every agent, as a member does, and still not the host.
  await w.owner.mutation(api.members.setAccess, { memberId: guest.id, perms: ALL });
  const wide = await of(guest.who, scout);
  expect(wide).toMatchObject({ runner: true });
  expect(wide?.device).toBeUndefined();
  expect((await guest.who.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member._id === scout)?.member.agent).not.toHaveProperty('hostId');
});
