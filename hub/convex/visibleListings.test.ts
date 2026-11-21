import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { ddlStatements } from '../server/engine/sql';

/* Listings keep the first rows a person can see. Here Sam is shut out of the Admin folder, which
   holds more rows than any one listing returns, all filed after (or ranked above) the one Sam can see. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const ownerId = members.find((m) => m.member.name === 'Rohit')!.member._id;
  const admin = await owner.mutation(api.folders.create, { projectId, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: admin, members: [ownerId] });
  const by = { workspaceId: ws, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now() };
  return { t, owner, sam, ws, projectId, ownerId, admin, by };
}

test('boards in a folder I cannot open do not hide the board list or board search', async () => {
  const { t, sam, ws, projectId, admin, by } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 500; i++) await ctx.db.insert('boards', { ...by, projectId, folderId: admin, name: `Plan ${i}`, theme: 'light', board: '{}', snapshotAt: 0, archived: false });
    await ctx.db.insert('boards', { ...by, projectId, name: 'Plan archive', theme: 'light', board: '{}', snapshotAt: 0, archived: true });
    await ctx.db.insert('boards', { ...by, projectId, name: 'Plan for everyone', theme: 'light', board: '{}', snapshotAt: 0, archived: false });
  });
  expect((await sam.query(api.boards.list, { workspaceId: ws, projectId }))!.boards.map((b) => b.name)).toEqual(['Plan for everyone']);
  expect((await sam.query(api.search.all, { workspaceId: ws, q: 'plan' })).filter((h) => h.kind === 'board').map((h) => h.title)).toEqual(['Plan for everyone']);
});

test('board search can seek to the active boards of one workspace in creation order', () => {
  const index = ddlStatements().find((ddl) => ddl.startsWith('create index if not exists ib_boards_by_workspaceid_and_archived '));
  expect(index).toMatch(/jsonb_typeof\(doc->'workspaceId'\).*jsonb_typeof\(doc->'archived'\).*creation_time, \(id collate "C"\)\) where tbl = 'boards';$/);
});

test('the newest 1000 pages in a folder I cannot open do not hide an older page I can', async () => {
  const { t, sam, ws, projectId, admin, by } = await world();
  await t.run(async (ctx: any) => {
    await ctx.db.insert('docs', { ...by, projectId, title: 'Open page', markdown: '', archived: false });
    for (let i = 1; i <= 1000; i++) await ctx.db.insert('docs', { ...by, projectId, folderId: admin, title: `Closed ${i}`, markdown: '', archived: false });
  });
  expect((await sam.query(api.docs.list, { workspaceId: ws, projectId }))!.docs.map((d) => d.title)).toEqual(['Open page']);
});

test('search finds what I can see behind ten better matches I cannot', async () => {
  const { t, owner, sam, ws, projectId, ownerId, admin, by } = await world();
  const open = await owner.mutation(api.channels.create, { workspaceId: ws, projectId, name: 'open' });
  const closed = await owner.mutation(api.channels.create, { workspaceId: ws, projectId, folderId: admin, name: 'closed' });
  await owner.mutation(api.issues.create, { projectId, title: 'Budget review' });
  await owner.mutation(api.issues.create, { projectId, folderId: admin, title: 'Spare' });
  await t.run(async (ctx: any) => {
    const issue = { workspaceId: ws, projectId, folderId: admin, status: 'todo', priority: 0, creatorId: ownerId, labels: [] };
    const message = { workspaceId: ws, authorId: ownerId, kind: 'note', mentions: [] };
    await ctx.db.insert('docs', { ...by, projectId, title: 'Notes', markdown: 'budget for everyone', archived: false });
    await ctx.db.insert('messages', { ...message, channelId: open, body: 'budget for everyone' });
    for (let i = 1; i <= 10; i++) {
      await ctx.db.insert('issues', { ...issue, number: 100 + i, title: `Budget ${i}`, rank: i });
      await ctx.db.insert('docs', { ...by, projectId, folderId: admin, title: `Budget ${i}`, markdown: 'budget budget', archived: false });
      await ctx.db.insert('messages', { ...message, channelId: closed, body: 'budget budget' });
    }
  });
  const hits = await sam.query(api.search.all, { workspaceId: ws, q: 'budget' });
  const titles = (kind: string) => hits.filter((h) => h.kind === kind).map((h) => h.title);
  expect(titles('issue')).toEqual(['Budget review']);
  expect(titles('doc')).toEqual(['Notes']);
  expect(titles('message')).toEqual(['budget for everyone']);
});

test('search finds a doc by its title however many docs came before it', async () => {
  const { t, sam, ws, projectId, by } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 500; i++) await ctx.db.insert('docs', { ...by, projectId, title: `Other ${i}`, markdown: '', archived: false });
    await ctx.db.insert('docs', { ...by, projectId, title: 'Budget plan', markdown: '', archived: false });
  });
  const hits = await sam.query(api.search.all, { workspaceId: ws, q: 'budget' });
  expect(hits.filter((h) => h.kind === 'doc').map((h) => h.title)).toEqual(['Budget plan']);
});

test('runs about what I cannot see do not hide the recent runs I can', async () => {
  const { t, owner, sam, ws, projectId, ownerId, admin } = await world();
  const seen = await owner.mutation(api.issues.create, { projectId, title: 'Open work' });
  const hidden = await owner.mutation(api.issues.create, { projectId, folderId: admin, title: 'Closed work' });
  await t.run(async (ctx: any) => {
    const run = { workspaceId: ws, projectId, agentId: ownerId, requestedBy: ownerId, status: 'done', expiresAt: 0 };
    await ctx.db.insert('runs', { ...run, prompt: 'Open run', issueId: seen.id });
    for (let i = 1; i <= 25; i++) await ctx.db.insert('runs', { ...run, prompt: `Closed run ${i}`, issueId: hidden.id });
  });
  expect((await sam.query(api.runs.list, { workspaceId: ws })).map((r) => r.run.prompt)).toEqual(['Open run']);
});

test('search puts an exact title first and keeps the order of the other hits', async () => {
  const { t, owner, ws, projectId, by } = await world();
  await owner.mutation(api.issues.create, { projectId, title: 'Mac walk test issue' });
  await t.run(async (ctx: any) => {
    await ctx.db.insert('docs', { ...by, projectId, title: 'Revision test', markdown: '', archived: false });
    await ctx.db.insert('docs', { ...by, projectId, title: 'Notes', markdown: 'revision test', archived: false });
  });
  const hits = await owner.query(api.search.all, { workspaceId: ws, q: '  rEvIsIoN TeSt  ' });
  expect(hits.map((h) => h.title)).toEqual(['Revision test', 'Mac walk test issue', 'Notes']);
});
