import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  return { t, owner, ws, vale, priya, priyaId };
}

test('issues get sequential keys and land in the assignee inbox', async () => {
  const { owner, ws, vale, priya, priyaId } = await world();
  const a = await owner.mutation(api.issues.create, { projectId: vale, title: 'Write the brief' });
  const b = await owner.mutation(api.issues.create, { projectId: vale, title: 'Ship it', assigneeId: priyaId, priority: 1, dueDate: '2026-10-01' });
  expect([a.key, b.key]).toEqual(['VAL-1', 'VAL-2']);
  const inbox = await priya.query(api.inbox.list, { workspaceId: ws });
  expect(inbox[0].n).toMatchObject({ kind: 'assigned', title: 'VAL-2 Ship it' });
  const mine = await priya.query(api.issues.mine, { workspaceId: ws });
  expect(mine.map((m) => m.key)).toEqual(['VAL-2']);
});

test('changes are recorded, done notifies the creator, and moves reorder', async () => {
  const { owner, ws, vale, priya } = await world();
  const x = await owner.mutation(api.issues.create, { projectId: vale, title: 'One' });
  const y = await owner.mutation(api.issues.create, { projectId: vale, title: 'Two' });
  const z = await owner.mutation(api.issues.create, { projectId: vale, title: 'Three' });
  await priya.mutation(api.issues.update, { issueId: x.id, status: 'done', labels: ['Launch', 'launch', ' web '] });
  const got = await owner.query(api.issues.get, { issueId: x.id });
  expect(got!.issue.labels).toEqual(['launch', 'web']);
  expect(got!.issue.completedAt).toBeTypeOf('number');
  const feed = await owner.query(api.issues.activity, { issueId: x.id, paginationOpts: { numItems: 10, cursor: null } });
  expect(feed.page.map((a) => a.entry.body)).toEqual(['set labels to launch, web', 'moved it from Todo to Done']);
  expect((await owner.query(api.inbox.list, { workspaceId: ws }))[0].n.preview).toBe('Priya marked it done');

  // Drag Three to the top of Todo.
  await owner.mutation(api.issues.move, { issueId: z.id, status: 'todo', after: y.id });
  const list = await owner.query(api.issues.list, { projectId: vale });
  expect(list!.rows.filter((r) => r.issue.status === 'todo').map((r) => r.issue.title)).toEqual(['Three', 'Two']);
});

test('comments notify assignee and creator; view-only cannot comment or edit', async () => {
  const { t, owner, ws, vale, priya, priyaId } = await world();
  const i = await priya.mutation(api.issues.create, { projectId: vale, title: 'Logo' });
  await owner.mutation(api.issues.update, { issueId: i.id, assigneeId: priyaId });
  await owner.mutation(api.issues.comment, { issueId: i.id, body: 'Looks good' });
  const inbox = await priya.query(api.inbox.list, { workspaceId: ws });
  expect(inbox.map((n) => n.n.kind)).toContain('comment');

  const perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale, perms });
  const client = await signIn(t, 'Client');
  await client.mutation(api.rooms.enter, { code: display });
  const seen = await client.query(api.issues.get, { issueId: i.id });
  expect(seen).toMatchObject({ canEdit: false, canComment: false });
  await expect(client.mutation(api.issues.comment, { issueId: i.id, body: 'x' })).rejects.toThrow(/comment access to issues/);
  await expect(client.mutation(api.issues.update, { issueId: i.id, title: 'x' })).rejects.toThrow(/edit access to issues/);
  await expect(client.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: i.id }, confirm: i.key })).rejects.toThrow(/edit access to issues/);
});

test('a creator whose issue access is revoked cannot delete the issue (ISSUE-1)', async () => {
  const { owner, ws, vale, priya } = await world();
  const mine = await priya.mutation(api.issues.create, { projectId: vale, title: 'Unfiled' });
  const view = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: view });
  await expect(priya.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: mine.id }, confirm: mine.key })).rejects.toThrow(/edit access to issues/);
  expect(await owner.query(api.issues.get, { issueId: mine.id })).not.toBeNull();
  // The creator still can, once it can edit again.
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: null });
  await owner.mutation(api.members.setAccess, { memberId: priyaId, projectId: vale, perms: { ...view, issues: 'edit' } });
  await priya.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: mine.id }, confirm: mine.key });
  expect(await owner.query(api.issues.get, { issueId: mine.id })).toBeNull();
});

test('a priority that is not a finite number is refused and nothing is stored', async () => {
  const { owner, vale } = await world();
  const kept = await owner.mutation(api.issues.create, { projectId: vale, title: 'Keep', priority: 2 });
  await expect(owner.mutation(api.issues.create, { projectId: vale, title: 'Bad', priority: NaN })).rejects.toThrow(/priority/i);
  await expect(owner.mutation(api.issues.update, { issueId: kept.id, priority: NaN })).rejects.toThrow(/priority/i);
  await expect(owner.mutation(api.issues.update, { issueId: kept.id, priority: Infinity })).rejects.toThrow(/priority/i);
  expect((await owner.query(api.issues.get, { issueId: kept.id }))!.issue.priority).toBe(2);
  expect((await owner.query(api.issues.list, { projectId: vale }))!.rows.map((r) => r.issue.title)).toEqual(['Keep']);
});

test('closed issues do not hide open ones from My issues', async () => {
  const { t, owner, ws, vale, priya, priyaId } = await world();
  await t.run(async (ctx) => {
    for (let n = 0; n < 500; n++)
      await ctx.db.insert('issues', { workspaceId: ws, projectId: vale, number: 100 + n, title: `Closed ${n}`, status: 'done', priority: 0, creatorId: priyaId, assigneeId: priyaId, labels: [], rank: n + 1, completedAt: 1 });
  });
  await owner.mutation(api.issues.create, { projectId: vale, title: 'Still open', assigneeId: priyaId });
  expect((await priya.query(api.issues.mine, { workspaceId: ws })).map((m) => m.issue.title)).toEqual(['Still open']);
});

test('issues a member cannot see do not use up the project list', async () => {
  const { t, owner, ws, vale, priya, priyaId } = await world();
  const ops = await owner.mutation(api.folders.create, { projectId: vale, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: [] });
  await t.run(async (ctx) => {
    for (let n = 0; n < 1000; n++)
      await ctx.db.insert('issues', { workspaceId: ws, projectId: vale, folderId: ops, number: 200 + n, title: `Secret ${n}`, status: 'todo', priority: 0, creatorId: priyaId, labels: [], rank: n + 1 });
    for (let n = 0; n < 200; n++)
      await ctx.db.insert('issues', { workspaceId: ws, projectId: vale, folderId: ops, number: 1300 + n, title: `Secret done ${n}`, status: 'done', priority: 0, creatorId: priyaId, labels: [], rank: n + 1, completedAt: 1 });
  });
  await priya.mutation(api.issues.create, { projectId: vale, title: 'Visible' });
  await priya.mutation(api.issues.create, { projectId: vale, title: 'Visible and done', status: 'done' });
  const list = await priya.query(api.issues.list, { projectId: vale });
  expect(list!.rows.map((r) => r.issue.title)).toEqual(['Visible', 'Visible and done']);
});

test('repeated drops into the same gap keep the column in order', async () => {
  const { owner, vale } = await world();
  const top = await owner.mutation(api.issues.create, { projectId: vale, title: 'Top' });
  const x = await owner.mutation(api.issues.create, { projectId: vale, title: 'X' });
  const y = await owner.mutation(api.issues.create, { projectId: vale, title: 'Y' });
  // Column: Top, X, Y. Each drop puts a card right under Top, between Top and the card now below it.
  await owner.mutation(api.issues.move, { issueId: x.id, status: 'todo', before: top.id, after: y.id });
  for (let n = 0; n < 60; n++) {
    const [card, below] = n % 2 ? [x, y] : [y, x];
    await owner.mutation(api.issues.move, { issueId: card.id, status: 'todo', before: top.id, after: below.id });
  }
  const rows = (await owner.query(api.issues.list, { projectId: vale }))!.rows.filter((r) => r.issue.status === 'todo');
  expect(rows.map((r) => r.issue.title).slice(0, 1)).toEqual(['Top']);
  expect(rows).toHaveLength(3);
  const ranks = rows.map((r) => r.issue.rank);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  expect(new Set(ranks).size).toBe(3);
});

test('a drop anchored on a card that is no longer in that column, or in another project, is refused', async () => {
  const { owner, ws, vale } = await world();
  await owner.mutation(api.issues.create, { projectId: vale, title: 'A' });
  const b = await owner.mutation(api.issues.create, { projectId: vale, title: 'B' });
  const m = await owner.mutation(api.issues.create, { projectId: vale, title: 'M' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other' });
  const foreign = await owner.mutation(api.issues.create, { projectId: other, title: 'Foreign' });
  await owner.mutation(api.issues.update, { issueId: b.id, status: 'done' });
  await expect(owner.mutation(api.issues.move, { issueId: m.id, status: 'todo', before: b.id })).rejects.toThrow(/moved/);
  await expect(owner.mutation(api.issues.move, { issueId: m.id, status: 'todo', after: foreign.id })).rejects.toThrow(/moved/);
  await expect(owner.mutation(api.issues.move, { issueId: m.id, status: 'todo', before: m.id })).rejects.toThrow(/itself/);
  const todo = (await owner.query(api.issues.list, { projectId: vale }))!.rows.filter((r) => r.issue.status === 'todo');
  expect(todo.map((r) => r.issue.title)).toEqual(['A', 'M']);
});

test('issue activity shows the newest entries, and older ones load a page at a time', async () => {
  const { t, owner, vale, priya, priyaId } = await world();
  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Busy' });
  await t.run(async (ctx) => {
    for (let n = 0; n < 510; n++) await ctx.db.insert('issueActivity', { issueId: i.id, authorId: priyaId, kind: 'comment', body: `Old ${n}` });
  });
  await priya.mutation(api.issues.comment, { issueId: i.id, body: 'Newest' });
  const first = await owner.query(api.issues.activity, { issueId: i.id, paginationOpts: { numItems: 50, cursor: null } });
  expect(first.page[0].entry.body).toBe('Newest');
  expect(first.page[0].author?.name).toBe('Priya');
  expect(first.isDone).toBe(false);
  const rest = await owner.query(api.issues.activity, { issueId: i.id, paginationOpts: { numItems: 600, cursor: first.continueCursor } });
  expect(rest.isDone).toBe(true);
  expect(rest.page).toHaveLength(461);
  expect(rest.page.at(-1)!.entry.body).toBe('Old 0');
});
test('deleting a busy issue removes all of its activity', async () => {
  const { t, owner, vale, priyaId } = await world();
  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Busy' });
  await t.run(async (ctx) => {
    for (let n = 0; n < 600; n++) await ctx.db.insert('issueActivity', { issueId: i.id, authorId: priyaId, kind: 'comment', body: `Note ${n}` });
  });
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: i.id }, confirm: i.key });
  await t.finishAllScheduledFunctions(() => {});
  const left = await t.run((ctx) => ctx.db.query('issueActivity').withIndex('by_issueId', (q) => q.eq('issueId', i.id)).take(5));
  expect(left).toEqual([]);
});

test('the assignee list offers only people who can see the issue', async () => {
  const { owner, ws, vale, priya, priyaId } = await world();
  const ownerId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.role === 'owner')!.member._id;
  expect(await owner.query(api.issues.assignable, { projectId: vale })).toEqual(expect.arrayContaining([ownerId, priyaId]));
  // A folder only the owner can open.
  const ops = await owner.mutation(api.folders.create, { projectId: vale, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: [] });
  const inFolder = await owner.query(api.issues.assignable, { projectId: vale, folderId: ops });
  expect(inFolder).toContain(ownerId);
  expect(inFolder).not.toContain(priyaId);
  // No issue access at all.
  const none = { chat: 'view', issues: 'none', docs: 'view', boards: 'view', agents: 'none' } as const;
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: none });
  await expect(priya.query(api.issues.list, { projectId: vale })).resolves.toBeNull();
  expect(await owner.query(api.issues.assignable, { projectId: vale })).not.toContain(priyaId);
});

test("an issue's activity names only the mentioned members of its workspace whom the reader may see", async () => {
  const { t, owner, ws, vale } = await world();
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  // Gita is a guest of Vale, Olu a guest of Ops: neither sees the other in their directory.
  const gita = await signIn(t, 'Gita');
  await gita.mutation(api.rooms.enter, { code: (await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale })).display });
  const olu = await signIn(t, 'Olu');
  await olu.mutation(api.rooms.enter, { code: (await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: ops })).display });
  // Sam is a member of another workspace only.
  const sam = await signIn(t, 'Sam');
  const elsewhere = await sam.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const samId = (await sam.query(api.members.list, { workspaceId: elsewhere })).find((m) => m.member.name === 'Sam')!.member._id;
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;

  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Launch' });
  await gita.mutation(api.issues.comment, { issueId: i.id, body: `<@${id('Rohit')}> <@${id('Olu')}> <@${samId}>` });
  const names = async (who: typeof owner) =>
    (await who.query(api.issues.activity, { issueId: i.id, paginationOpts: { numItems: 10, cursor: null } })).page[0].names;
  expect(await names(gita)).toEqual({ [id('Rohit')]: 'Rohit' });
  expect(await names(owner)).toEqual({ [id('Rohit')]: 'Rohit', [id('Olu')]: 'Olu' });
});

test("a guest's comment names and tells only the members their directory shows", async () => {
  const { t, owner, ws, vale, priya } = await world();
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  const gita = await signIn(t, 'Gita');
  await gita.mutation(api.rooms.enter, { code: (await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale })).display });
  const olu = await signIn(t, 'Olu');
  await olu.mutation(api.rooms.enter, { code: (await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: ops })).display });
  // An agent on the owner's device holds a workspace-wide grant: it sees Vale, and a guest of Vale does not see it.
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  await t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent: 'codex@rog', action: 'checkin', args: {} });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const told = (who: string) =>
    t.run((ctx) => ctx.db.query('notifications').withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', id(who))).take(50));

  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Launch' });
  await gita.mutation(api.issues.comment, { issueId: i.id, body: `<@${id('Rohit')}> <@${id('Olu')}> <@${id('codex@rog')}> ready?` });
  expect((await owner.query(api.inbox.list, { workspaceId: ws })).map((x) => x.n.preview)).toEqual(['@Rohit @someone @someone ready?']);
  expect(await told('Olu')).toEqual([]);
  expect(await told('codex@rog')).toEqual([]);
  // A member's comment naming the same agent tells it, by name.
  await priya.mutation(api.issues.comment, { issueId: i.id, body: `<@${id('codex@rog')}> ready?` });
  expect((await told('codex@rog')).map((n) => n.preview)).toEqual(['@codex@rog ready?']);
});
