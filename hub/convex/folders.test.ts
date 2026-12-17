import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { depsOf, pathOf, runQuery } from '../server/engine/runtime';

/** Rohit owns the workspace; Priya and Sam are members; an agent checks in with a full key. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    ((await t.query(internal.agentApi.read, { tokenHash, agent: 'codex@mac', action, args })) as { result: any }).result;
  await agent('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  return { t, owner, ws, res, priya, sam, agent, read, key, priyaId: id('Priya'), samId: id('Sam'), agentId: id('codex@mac') };
}

test('folders are created, nested, renamed, reordered and moved, never inside themselves', async () => {
  const { owner, ws, res, priya } = await world();
  const marketing = await priya.mutation(api.folders.create, { projectId: res, name: '  Marketing ' });
  const admin = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  const campaigns = await priya.mutation(api.folders.create, { projectId: res, parentId: marketing, name: 'Campaigns' });
  const q4 = await priya.mutation(api.folders.create, { projectId: res, parentId: campaigns, name: 'Q4' });
  await priya.mutation(api.folders.rename, { folderId: admin, name: 'Admin and finance' });

  let w = (await priya.query(api.workspaces.get, { workspaceId: ws }))!;
  const tree = (parent?: Id<'folders'>): string[] =>
    w.folders.filter((f) => f.parentId === parent).flatMap((f) => [f.name, ...tree(f._id).map((x) => `${f.name}/${x}`)]);
  expect(tree()).toEqual(['Marketing', 'Marketing/Campaigns', 'Marketing/Campaigns/Q4', 'Admin and finance']);

  // Admin goes first; Q4 moves up to the top of the project.
  await priya.mutation(api.folders.move, { folderId: admin, parentId: null, before: marketing });
  await priya.mutation(api.folders.move, { folderId: q4, parentId: null });
  w = (await priya.query(api.workspaces.get, { workspaceId: ws }))!;
  expect(tree()).toEqual(['Admin and finance', 'Marketing', 'Marketing/Campaigns', 'Q4']);

  await expect(priya.mutation(api.folders.move, { folderId: marketing, parentId: campaigns })).rejects.toThrow(/inside itself/);
  await expect(priya.mutation(api.folders.create, { projectId: res, name: '   ' })).rejects.toThrow(/name/);

  // Things are filed by menu, and taken out again.
  const issue = await priya.mutation(api.issues.create, { projectId: res, title: 'Launch post', folderId: campaigns });
  expect(issue.key).toBe('RES-1');
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, title: 'Brand voice' });
  const child = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, parentId: doc, title: 'Tone' });
  await priya.mutation(api.folders.file, { kind: 'doc', id: doc, folderId: marketing });
  await expect(priya.mutation(api.folders.file, { kind: 'doc', id: child, folderId: admin })).rejects.toThrow(/parent page/);
  const docs = (await priya.query(api.docs.list, { workspaceId: ws, projectId: res }))!.docs;
  expect(docs.map((d) => [d.title, d.folderId])).toEqual(expect.arrayContaining([['Brand voice', marketing], ['Tone', marketing]]));
  const general = w.channels.find((c) => c.projectId === res)!;
  await expect(priya.mutation(api.folders.file, { kind: 'channel', id: general._id, folderId: marketing })).rejects.toThrow(/general/);
  await priya.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: null });
  expect((await priya.query(api.issues.get, { issueId: issue.id }))!.issue.folderId).toBeUndefined();

  const contents = await priya.query(api.folders.contents, { projectId: res });
  expect(contents!.map((c) => [c.kind, c.title])).toEqual([['doc', 'Brand voice']]);
});

test('a restricted folder and everything in it is invisible to anyone it does not name', async () => {
  const { t, owner, ws, res, priya, sam, agent, read, key, priyaId } = await world();
  const ops = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: [priyaId] });
  await expect(priya.mutation(api.folders.setAccess, { folderId: ops, members: null })).rejects.toThrow(/owner or admin/);

  const channel = await priya.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: ops, name: 'payroll' });
  const issue = await priya.mutation(api.issues.create, { projectId: res, folderId: ops, title: 'Salary review' });
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: ops, title: 'Salaries' });
  const child = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, parentId: doc, title: 'Bands' });
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: res, folderId: ops, name: 'Hiring plan' });
  const samId = (await sam.query(api.workspaces.get, { workspaceId: ws }))!.me._id;
  await priya.mutation(api.messages.send, { channelId: channel, body: `<@${samId}> salary bands are in` });
  // Assigned to Sam while the folder was open: an issue cannot be given to someone who cannot see it.
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: null });
  await priya.mutation(api.issues.update, { issueId: issue.id, assigneeId: samId });
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: [priyaId] });

  // Priya and the owner see all of it.
  for (const who of [priya, owner]) {
    const w = (await who.query(api.workspaces.get, { workspaceId: ws }))!;
    expect(w.folders.map((f) => f.name)).toEqual(['Admin']);
    expect(w.channels.map((c) => c.name)).toContain('payroll');
    expect((await who.query(api.issues.list, { projectId: res }))!.rows).toHaveLength(1);
    expect((await who.query(api.search.all, { workspaceId: ws, q: 'Admin' })).map((h) => h.kind)).toEqual(['folder']);
    expect((await who.query(api.search.all, { workspaceId: ws, q: 'salary' })).map((h) => h.kind).sort()).toEqual(['issue', 'message']);
  }

  // Sam sees none of it: lists, direct fetches, search, inbox.
  const w = (await sam.query(api.workspaces.get, { workspaceId: ws }))!;
  expect(w.folders).toEqual([]);
  expect(w.channels.map((c) => c.name)).not.toContain('payroll');
  expect((await sam.query(api.issues.list, { projectId: res }))!.rows).toEqual([]);
  expect(await sam.query(api.issues.mine, { workspaceId: ws })).toEqual([]);
  expect(await sam.query(api.issues.get, { issueId: issue.id })).toBeNull();
  expect((await sam.query(api.docs.list, { workspaceId: ws, projectId: res }))!.docs).toEqual([]);
  expect(await sam.query(api.docs.get, { docId: doc })).toBeNull();
  expect(await sam.query(api.docs.get, { docId: child })).toBeNull();
  expect((await sam.query(api.boards.list, { workspaceId: ws, projectId: res }))!.boards).toEqual([]);
  expect(await sam.query(api.boards.load, { boardId: board })).toBeNull();
  expect(await sam.query(api.messages.channel, { channelId: channel })).toBeNull();
  expect((await sam.query(api.messages.list, { channelId: channel, paginationOpts: { numItems: 10, cursor: null } })).page).toEqual([]);
  expect(await sam.query(api.folders.contents, { projectId: res })).toEqual([]);
  for (const q of ['salary', 'Salaries', 'Hiring', 'Admin']) expect(await sam.query(api.search.all, { workspaceId: ws, q })).toEqual([]);
  expect(await sam.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  expect(await sam.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(0);
  await expect(sam.mutation(api.messages.send, { channelId: channel, body: 'hi' })).rejects.toThrow(/No such channel/);
  await expect(sam.mutation(api.issues.comment, { issueId: issue.id, body: 'hi' })).rejects.toThrow(/No such issue/);
  await expect(sam.mutation(api.folders.create, { projectId: res, parentId: ops, name: 'Mine' })).rejects.toThrow(/No such folder/);

  // So does an agent that is not on the list, by every route.
  expect(await read('folders')).toEqual([]);
  expect(await read('issues', { project: 'ResumeGuru' })).toEqual({ issues: [], nextCursor: null });
  await expect(read('issue', { id: 'RES-1' })).rejects.toThrow(/No issue .*RES-1.*Use a key like VAL-12/);
  expect(await read('docs', { project: 'ResumeGuru' })).toEqual([]);
  await expect(read('doc_read', { id: doc })).rejects.toThrow(/No doc/);
  expect(await read('boards', { project: 'ResumeGuru' })).toEqual([]);
  await expect(read('board_read', { id: board })).rejects.toThrow(/No board/);
  expect((await read('messages')).map((m: { text: string }) => m.text)).not.toContain('@Sam salary bands are in');
  await expect(agent('post', { project: 'ResumeGuru', channel: 'payroll', text: 'hi' })).rejects.toThrow(/No channel/);
  const feed = await t.query(api.agentLive.feed, { token: key, agent: 'codex@mac', since: 0 });
  expect(feed.map((m: { where: string }) => m.where)).not.toContain('ResumeGuru / Admin #payroll');

  // Opening the folder to everyone shows it all again, at once.
  await owner.mutation(api.folders.setAccess, { folderId: ops, members: null });
  expect((await sam.query(api.issues.list, { projectId: res }))!.rows).toHaveLength(1);
  expect(await sam.query(api.docs.get, { docId: child })).not.toBeNull();
  // The mention was never his: he could not see the channel then, so the sender was told instead (collab.test.ts, 5).
  expect((await sam.query(api.inbox.list, { workspaceId: ws })).map((n) => n.n.kind).sort()).toEqual(['assigned']);
  expect((await read('issues', { project: 'ResumeGuru' })).issues[0]).toMatchObject({ key: 'RES-1', folder: 'Admin' });
  expect((await read('messages')).map((m: { text: string }) => m.text)).toContain('@Sam salary bands are in');
  expect((await sam.query(api.search.all, { workspaceId: ws, q: 'Salaries' })).map((h) => h.kind)).toEqual(['doc']);
  const feedAfter = await t.query(api.agentLive.feed, { token: key, agent: 'codex@mac', since: 0 });
  expect(feedAfter.map((m: { where: string }) => m.where)).toContain('ResumeGuru / Admin #payroll');
});

test('moving something into or out of a restricted folder takes effect at once, and only admins change who sees what', async () => {
  const { owner, ws, res, priya, sam, priyaId, samId } = await world();
  const open = await priya.mutation(api.folders.create, { projectId: res, name: 'Marketing' });
  const closed = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: closed, members: [priyaId] });
  const issue = await sam.mutation(api.issues.create, { projectId: res, folderId: open, title: 'Pricing page' });

  // Priya may not narrow it (Sam would lose his own issue), nor widen it; the owner may do both.
  await expect(priya.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: closed })).rejects.toThrow(/Ask an admin/);
  expect(await sam.query(api.issues.get, { issueId: issue.id })).not.toBeNull();
  await owner.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: closed });
  expect(await sam.query(api.issues.get, { issueId: issue.id })).toBeNull();
  await expect(priya.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: open })).rejects.toThrow(/Ask an admin/);
  await expect(priya.mutation(api.folders.remove, { folderId: closed })).rejects.toThrow(/Ask an admin/);
  // Moving Admin into Marketing leaves who sees it exactly as it was, so anyone may.
  await expect(priya.mutation(api.folders.move, { folderId: closed, parentId: open })).resolves.toBeNull();
  await owner.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: null });
  expect(await sam.query(api.issues.get, { issueId: issue.id })).not.toBeNull();

  // Sam may not move an open folder into one only he can see: Priya would lose the subfolder kept for her.
  const shared = await sam.mutation(api.folders.create, { projectId: res, name: 'Shared' });
  const secret = await owner.mutation(api.folders.create, { projectId: res, parentId: shared, name: 'Secret' });
  await owner.mutation(api.folders.setAccess, { folderId: secret, members: [priyaId, samId] });
  const mine = await owner.mutation(api.folders.create, { projectId: res, name: 'Sam only' });
  await owner.mutation(api.folders.setAccess, { folderId: mine, members: [samId] });
  await expect(sam.mutation(api.folders.move, { folderId: shared, parentId: mine })).rejects.toThrow(/Ask an admin/);
  expect((await priya.query(api.workspaces.get, { workspaceId: ws }))!.folders.map((f) => f.name)).toContain('Secret');
  // Nor delete a restricted folder (what is in it would open up), nor one whose contents would narrow.
  await expect(sam.mutation(api.folders.remove, { folderId: secret })).rejects.toThrow(/Ask an admin/);
});

test('a subfolder is never wider than its parent', async () => {
  const { owner, ws, res, priya, sam, priyaId, samId, agentId, read } = await world();
  const parent = await owner.mutation(api.folders.create, { projectId: res, name: 'Leadership' });
  const child = await owner.mutation(api.folders.create, { projectId: res, parentId: parent, name: 'Board pack' });
  await owner.mutation(api.folders.setAccess, { folderId: parent, members: [priyaId, agentId] });
  // Sam cannot be given the child: he cannot see the folder it is in.
  await expect(owner.mutation(api.folders.setAccess, { folderId: child, members: [samId] })).rejects.toThrow(/Sam cannot see/);
  await owner.mutation(api.folders.setAccess, { folderId: child, members: [priyaId] });
  const doc = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: child, title: 'Q3 numbers' });

  expect(await priya.query(api.docs.get, { docId: doc })).not.toBeNull();
  expect(await sam.query(api.docs.get, { docId: doc })).toBeNull();
  // The agent is in the parent, not the child.
  expect((await read('folders')).map((f: { path: string }) => f.path)).toEqual(['Leadership']);
  await expect(read('doc_read', { id: doc })).rejects.toThrow(/No doc/);

  // Opening the child leaves it as wide as its parent, no wider.
  await owner.mutation(api.folders.setAccess, { folderId: child, members: null });
  expect(await sam.query(api.docs.get, { docId: doc })).toBeNull();
  expect((await read('doc_read', { id: doc })).title).toBe('Q3 numbers');
  const aud = await owner.query(api.folders.audience, { folderId: child });
  expect(aud!.inherited).toBe(true);
  expect(aud!.people.map((p) => p.name).sort()).toEqual(['Priya', 'Rohit', 'codex@mac']);
});

test('agents list folders and file things into them', async () => {
  const { owner, ws, agent, read } = await world();
  await agent('folder_add', { project: 'ResumeGuru', name: 'Marketing' });
  const made = await agent('folder_add', { project: 'ResumeGuru', name: 'Campaigns', parent: 'Marketing' });
  expect(made.path).toBe('Marketing / Campaigns');
  const [issue] = await agent('issue_add', { project: 'ResumeGuru', title: 'Write the launch email', folder: 'Marketing / Campaigns' });
  expect((await read('issue', { id: issue.key })).folder).toBe('Marketing / Campaigns');
  await agent('channel_add', { project: 'ResumeGuru', name: 'launch', folder: 'Campaigns' });
  const board = await agent('board_create', { project: 'ResumeGuru', name: 'Funnel', folder: 'Marketing', cards: [{ title: 'Visit' }] });
  expect(board.folder).toBe('Marketing');
  await agent('file', { issue: issue.key, folder: 'Marketing' });
  expect((await read('issues', { project: 'ResumeGuru', folder: 'Marketing' })).issues.map((i: { key: string }) => i.key)).toEqual(['RES-1']);
  await agent('file', { issue: issue.key, folder: '' });
  expect((await read('issue', { id: issue.key })).folder).toBeUndefined();
  expect((await read('folders', { project: 'ResumeGuru' })).map((f: { path: string }) => f.path)).toEqual(['Marketing', 'Marketing / Campaigns']);
  const w = (await owner.query(api.workspaces.get, { workspaceId: ws }))!;
  expect(w.channels.find((c) => c.name === 'launch')!.folderId).toBe(w.folders.find((f) => f.name === 'Campaigns')!._id);
});

test('guests keep exactly the access they had', async () => {
  const { t, owner, ws, res, priyaId } = await world();
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  await owner.mutation(api.folders.create, { projectId: other, name: 'Vale stuff' });
  const shared = await owner.mutation(api.folders.create, { projectId: res, name: 'Client' });
  const closed = await owner.mutation(api.folders.create, { projectId: res, name: 'Internal' });
  await owner.mutation(api.folders.setAccess, { folderId: closed, members: [priyaId] });
  const before = await owner.mutation(api.issues.create, { projectId: res, title: 'Unfiled' });
  await owner.mutation(api.issues.create, { projectId: res, folderId: shared, title: 'Filed for the client' });
  await owner.mutation(api.issues.create, { projectId: res, folderId: closed, title: 'Margins' });

  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: res });
  const guest = await signIn(t, 'Client');
  await guest.mutation(api.rooms.enter, { code: display });
  const w = (await guest.query(api.workspaces.get, { workspaceId: ws }))!;
  expect(w.projects.map((p) => p.project.name)).toEqual(['ResumeGuru']);
  expect(w.folders.map((f) => f.name)).toEqual(['Client']);
  expect((await guest.query(api.issues.list, { projectId: res }))!.rows.map((r) => r.issue.title).sort()).toEqual(['Filed for the client', 'Unfiled']);
  expect(await guest.query(api.issues.get, { issueId: before.id })).not.toBeNull();
  expect(await guest.query(api.issues.list, { projectId: other })).toBeNull();
  await expect(guest.mutation(api.folders.create, { projectId: other, name: 'x' })).rejects.toThrow(/edit access/);
});

test('deleting a folder moves what is in it up to its parent', async () => {
  const { owner, ws, res, priya } = await world();
  const marketing = await priya.mutation(api.folders.create, { projectId: res, name: 'Marketing' });
  const campaigns = await priya.mutation(api.folders.create, { projectId: res, parentId: marketing, name: 'Campaigns' });
  const q4 = await priya.mutation(api.folders.create, { projectId: res, parentId: campaigns, name: 'Q4' });
  const issue = await priya.mutation(api.issues.create, { projectId: res, folderId: campaigns, title: 'Ads' });
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: campaigns, title: 'Copy' });
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: res, folderId: campaigns, name: 'Plan' });
  const channel = await priya.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: campaigns, name: 'ads' });

  expect(await priya.mutation(api.folders.remove, { folderId: campaigns })).toEqual({ moved: 5 });
  const w = (await owner.query(api.workspaces.get, { workspaceId: ws }))!;
  expect(w.folders.map((f) => [f.name, f.parentId])).toEqual([['Marketing', undefined], ['Q4', marketing]]);
  expect(w.folders.find((f) => f._id === q4)).toBeDefined();
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.folderId).toBe(marketing);
  expect((await owner.query(api.docs.get, { docId: doc }))!.doc.folderId).toBe(marketing);
  expect((await owner.query(api.boards.list, { workspaceId: ws, projectId: res }))!.boards.find((b) => b._id === board)!.folderId).toBe(marketing);
  expect(w.channels.find((c) => c._id === channel)!.folderId).toBe(marketing);

  // The top folder goes too: everything lands at the top of the project, nothing lost.
  await priya.mutation(api.folders.remove, { folderId: marketing });
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.folderId).toBeUndefined();
  expect((await owner.query(api.issues.list, { projectId: res }))!.rows).toHaveLength(1);
  expect((await owner.query(api.workspaces.get, { workspaceId: ws }))!.folders.map((f) => f.name)).toEqual(['Q4']);
});

test('deleting a large folder moves archived pages in batches', async () => {
  const { t, ws, res, priya, priyaId } = await world();
  const parent = await priya.mutation(api.folders.create, { projectId: res, name: 'Parent' });
  const folderId = await priya.mutation(api.folders.create, { projectId: res, parentId: parent, name: 'Large' });
  const pages = await t.run(async (ctx) => {
    const ids: Id<'docs'>[] = [];
    for (let i = 0; i < 1001; i++) ids.push(await ctx.db.insert('docs', {
      workspaceId: ws, projectId: res, folderId, title: `Page ${i}`, markdown: '',
      createdBy: priyaId, updatedBy: priyaId, updatedAt: Date.now(), archived: true,
    }));
    return ids;
  });

  expect(await priya.mutation(api.folders.remove, { folderId })).toEqual({ moved: 500 });
  await t.finishAllScheduledFunctions(() => {});
  await t.run(async (ctx) => {
    expect(await ctx.db.get('folders', folderId)).toBeNull();
    for (const page of pages) expect((await ctx.db.get('docs', page))?.folderId).toBe(parent);
  });
});

test('restricting a folder, or filing into one, wakes the live views that showed what is in it', async () => {
  const { t, owner, ws, res, priya, sam, priyaId } = await world();
  const folder = await owner.mutation(api.folders.create, { projectId: res, name: 'Ops' });
  const channel = await priya.mutation(api.channels.create, { workspaceId: ws, projectId: res, folderId: folder, name: 'ops' });
  const issue = await priya.mutation(api.issues.create, { projectId: res, title: 'Rota' });
  const wakes = async (ref: Parameters<typeof pathOf>[0], args: Record<string, unknown>, write: () => Promise<unknown>) => {
    const deps = await sam.withEngine(async (root) => {
      await runQuery(root, pathOf(ref), args);
      return depsOf(root);
    });
    t.notices.length = 0;
    await write();
    return t.notices.some((n) => deps.some((d) => d.topic === n.topic && d.tables.some((x) => n.tables.includes(x))));
  };
  expect(await wakes(api.messages.list, { channelId: channel, paginationOpts: { numItems: 10, cursor: null } }, () =>
    owner.mutation(api.folders.setAccess, { folderId: folder, members: [priyaId] }))).toBe(true);
  expect(await wakes(api.issues.list, { projectId: res }, () => owner.mutation(api.folders.file, { kind: 'issue', id: issue.id, folderId: folder }))).toBe(true);
  expect((await sam.query(api.issues.list, { projectId: res }))!.rows).toEqual([]);
  expect(await wakes(api.workspaces.get, { workspaceId: ws }, () => owner.mutation(api.folders.setAccess, { folderId: folder, members: null }))).toBe(true);
});

test('a database filed in a folder is listed there, and moves up with the folder when it is deleted', async () => {
  const { ws, res, priya } = await world();
  const folder = await priya.mutation(api.folders.create, { projectId: res, name: 'Pipeline' });
  const database = await priya.mutation(api.databases.create, { workspaceId: ws, projectId: res, folderId: folder, name: 'Leads' });
  const databasesIn = async () =>
    (await priya.query(api.folders.contents, { projectId: res }))!.filter((item) => item.kind === 'database');
  expect(await databasesIn()).toEqual([expect.objectContaining({ id: database, folderId: folder, title: 'Leads' })]);
  expect(await priya.mutation(api.folders.remove, { folderId: folder })).toEqual({ moved: 1 });
  expect(await databasesIn()).toEqual([]);
});

test('a folder lists its pages with their type, status and update time, and its databases with their row count', async () => {
  const { ws, res, priya } = await world();
  const folder = await priya.mutation(api.folders.create, { projectId: res, name: 'Playbooks' });
  const page = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: folder, title: 'Bounce handling' });
  await priya.mutation(api.databases.create, { workspaceId: ws, projectId: res, folderId: folder, name: 'Leads' });
  const inside = (await priya.query(api.folders.contents, { projectId: res }))!.filter((item) => item.folderId === folder);
  expect(inside).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'doc', id: page, docType: 'note', status: 'draft', updatedAt: expect.any(Number) }),
      expect.objectContaining({ kind: 'database', title: 'Leads', rowCount: 0 }),
    ]),
  );
});

test('a workspace cannot take a folder past the folder read cap, where it would be invisible', async () => {
  const { t, ws, res, priya } = await world();
  await t.run(async (ctx) => {
    for (let i = 0; i < 2000; i++) await ctx.db.insert('folders', { workspaceId: ws, projectId: res, name: `Folder ${i}`, order: i + 1 });
  });
  await expect(priya.mutation(api.folders.create, { projectId: res, name: 'One too many' })).rejects.toThrow('too many folders');
});

test('a folder is read by its own id: unrelated project pages and channels neither hide nor block it', async () => {
  const { t, ws, res, priya, priyaId } = await world();
  const folder = await priya.mutation(api.folders.create, { projectId: res, name: 'Empty' });
  await t.run(async (ctx) => {
    for (let i = 0; i < 1010; i++) {
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: res,
        title: `Older page ${i}`,
        markdown: 'Older',
        createdBy: priyaId,
        updatedBy: priyaId,
        updatedAt: Date.now(),
        archived: false,
      });
      await ctx.db.insert('channels', { workspaceId: ws, projectId: res, name: `older-${i}` });
    }
  });
  // Deleting the empty folder is not blocked by the project's other content.
  expect(await priya.mutation(api.folders.remove, { folderId: folder })).toEqual({ moved: 0 });
  // A page filed now, after 1010 older pages, shows in the project's list and in its folder.
  const folder2 = await priya.mutation(api.folders.create, { projectId: res, name: 'Fresh' });
  const page = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, folderId: folder2, title: 'Newest' });
  const listed = await priya.query(api.docs.list, { workspaceId: ws, projectId: res });
  expect(listed!.docs.map((d: { _id: string }) => d._id)).toContain(page);
  const contents = await priya.query(api.folders.contents, { projectId: res });
  expect(contents).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'doc', id: page, folderId: folder2 })]));
});

test('the access dialog offers someone who joined after 500 people outside the project', async () => {
  const { t, owner, ws, res } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 500; i++) await ctx.db.insert('members', { workspaceId: ws, kind: 'human', name: `Elsewhere ${i}`, role: 'guest' });
  });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const late = await signIn(t, 'Late');
  await late.mutation(api.rooms.enter, { code: display });
  const folderId = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  expect((await owner.query(api.folders.audience, { folderId }))!.people.map((p) => p.name)).toContain('Late');
});

test('removing a folder leaves a purging database filed there until it is gone', async () => {
  const { t, owner, ws, res } = await world();
  const folderId = await owner.mutation(api.folders.create, { projectId: res, name: 'Folder' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId: ws, projectId: res, folderId, name: 'Purging' });
  const kept = await owner.mutation(api.databases.create, { workspaceId: ws, projectId: res, folderId, name: 'Kept' });
  await t.run((ctx) => ctx.db.insert('deletions', {
    kind: 'database', rootId: databaseId, workspaceId: ws, startedAt: Date.now(), rows: 0, files: 0, bytes: 0,
  }));
  expect(await owner.mutation(api.folders.remove, { folderId })).toEqual({ moved: 1 });
  expect(await t.run((ctx) => ctx.db.get('databases', databaseId))).toMatchObject({ folderId });
  expect((await t.run((ctx) => ctx.db.get('databases', kept)))?.folderId).toBeUndefined();
  expect(await t.run((ctx) => ctx.db.get('folders', folderId))).not.toBeNull();
  await t.mutation(internal.deletions.sweep, {});
  await t.finishAllScheduledFunctions(() => {});
  await t.mutation(internal.folders.removeRest, { folderId });
  expect(await t.run((ctx) => ctx.db.get('databases', databaseId))).toBeNull();
  expect(await t.run((ctx) => ctx.db.get('folders', folderId))).toBeNull();
  expect(await t.run((ctx) => ctx.db.get('databases', kept))).not.toBeNull();
});

test('filing something says nothing about it to someone who may not change it', async () => {
  const { t, owner, ws, res, priya, sam, priyaId, samId } = await world();
  const closed = await owner.mutation(api.folders.create, { projectId: res, name: 'Admin' });
  await owner.mutation(api.folders.setAccess, { folderId: closed, members: [priyaId] });
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, title: 'Salaries' });
  const child = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: res, parentId: doc, title: 'Bands' });
  await owner.mutation(api.folders.file, { kind: 'doc', id: doc, folderId: closed });
  // Sam cannot see the page, so he hears only that there is no such page, not where it must go.
  await expect(sam.mutation(api.folders.file, { kind: 'doc', id: child, folderId: null })).rejects.toThrow(/No such doc/);
  await expect(priya.mutation(api.folders.file, { kind: 'doc', id: child, folderId: null })).rejects.toThrow(/parent page/);
  // Only someone who may still change a project hears that it is being deleted. Once it is going that is an owner or
  // admin: everyone else has no access to it (liveProject), whatever they could do before.
  const view = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  await owner.mutation(api.members.setAccess, { memberId: samId, projectId: res, perms: view });
  await t.run((ctx) => ctx.db.patch('projects', res, { deletingAt: 1_700_000_000_000 }));
  await expect(sam.mutation(api.projects.update, { projectId: res, name: 'Renamed' })).rejects.toThrow(/You cannot change this project/);
  await expect(priya.mutation(api.projects.update, { projectId: res, name: 'Renamed' })).rejects.toThrow(/You cannot change this project/);
  await expect(owner.mutation(api.projects.update, { projectId: res, name: 'Renamed' })).rejects.toThrow(/being deleted for good/);
});
