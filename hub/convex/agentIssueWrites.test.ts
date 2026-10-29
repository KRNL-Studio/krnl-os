// What an agent may write to an issue, and how it reads them back (KOB-32). Every call goes through
// POST /api/agent, the route a device or an MCP client uses, so what an agent sees is what these assert:
// the status code, the error code and the words of the message.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { ISSUES_PAGE, STATUS } from './agentApi';
import { createTools } from '../public/agent/atlas-tools.mjs';
import { setup, signIn } from '../tests/setup';

type Reply = { status: number; result?: any; error?: { code: string; message: string } };

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'MacBook' });
  const call = async (action: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const response = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex@test', action, args }),
    });
    return { status: response.status, ...((await response.json()) as object) };
  };
  await call('checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const ownerId = members.find((m) => m.member.role === 'owner')!.member._id;
  const refused = (r: Reply) => ({ status: r.status, code: r.error?.code, message: r.error?.message ?? '' });
  return { t, owner, workspaceId, vale, call, agentId, ownerId, refused };
}

const refusal = (status = 400, code = 'bad_request') => ({ status, error: { code } });

// ------------------------------------------------------------ description writes

test('a description is refused without the revision it was written against, and the error names the current one', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Docs', description: 'Written by a person' });
  const read = (await call('issue', { id })).result;
  expect(read).toMatchObject({ description: 'Written by a person', description_revision: 0 });

  const blind = await call('issue_update', { id, description: 'Overwritten blind' });
  expect(blind).toMatchObject(refusal());
  expect(blind.error!.message).toMatch(/needs description_revision/);
  expect(blind.error!.message).toMatch(/at revision 0/);
  expect(blind.error!.message).toMatch(/Read the issue first/);
  expect((await call('issue', { id })).result.description).toBe('Written by a person');

  const ok = await call('issue_update', { id, description: 'Written after reading', description_revision: 0 });
  expect(ok.status).toBe(200);
  expect(ok.result).toMatchObject({ description: 'Written after reading', description_revision: 1 });
});

test('a stale revision is refused the same way, naming the current revision, and changes nothing', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Docs', description: 'v0' });
  await owner.mutation(api.issues.update, { issueId: id, description: 'v1 by a person', descriptionRevision: 0 });
  await owner.mutation(api.issues.update, { issueId: id, description: 'v2 by a person', descriptionRevision: 1 });

  const stale = await call('issue_update', { id, description: 'from an old read', description_revision: 0 });
  expect(stale).toMatchObject(refusal());
  expect(stale.error!.message).toMatch(/description_revision 0 is out of date/);
  expect(stale.error!.message).toMatch(/now at revision 2/);
  expect(stale.error!.message).toMatch(/Read the issue first/);
  // A revision from the future is just as wrong.
  expect((await call('issue_update', { id, description: 'x', description_revision: 7 })).error!.message).toMatch(/now at revision 2/);
  expect((await call('issue', { id })).result).toMatchObject({ description: 'v2 by a person', description_revision: 2 });

  // The error is enough to write correctly, but only after reading what changed.
  expect((await call('issue_update', { id, description: 'merged', description_revision: 2 })).status).toBe(200);
});

test('a description_revision that is not a whole number is refused', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Docs', description: 'v0' });
  for (const bad of ['0', 1.5, -1, true]) {
    const r = await call('issue_update', { id, description: 'x', description_revision: bad });
    expect(r, String(bad)).toMatchObject(refusal());
    expect(r.error!.message).toMatch(/description_revision must be a whole number/);
  }
  expect((await call('issue', { id })).result.description).toBe('v0');
});

test('writes that leave the description alone need no revision', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Docs', description: 'Kept' });
  const r = await call('issue_update', { id, title: 'Renamed', status: 'in_review', priority: 2, labels: ['x'], comment: 'Looked' });
  expect(r.status).toBe(200);
  expect(r.result).toMatchObject({ title: 'Renamed', status: 'in_review', priority: 2, labels: ['x'], description: 'Kept', description_revision: 0 });
});

test('a refused call changes nothing, even with a claim in it', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Docs', description: 'Kept' });
  const r = await call('issue_update', { id, claim: true, description: 'No revision', status: 'in_review', comment: 'hello' });
  expect(r.status).toBe(400);
  const after = (await call('issue', { id })).result;
  expect(after).toMatchObject({ status: 'todo', description: 'Kept' });
  expect(after.assignee).toBeUndefined();
  expect(after.activity.filter((x: { kind: string }) => x.kind === 'comment')).toEqual([]);
});

// ------------------------------------------------------------ statuses

test('"blocked" is refused, not filed under in review, and the error says what to do instead', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Stuck' });
  const r = await call('issue_update', { id, status: 'blocked' });
  expect(r).toMatchObject(refusal());
  for (const status of STATUS) expect(r.error!.message).toContain(status);
  expect(r.error!.message).toMatch(/blocked/);
  expect(r.error!.message).toMatch(/comment on the issue/);
  expect(r.error!.message).toMatch(/needs_reply/);
  expect((await call('issue', { id })).result.status).toBe('todo');
});

test('an unknown status is a bad request that lists the valid ones, on every tool that takes one', async () => {
  const { owner, vale, call, refused } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Any' });
  const calls: [string, Record<string, unknown>][] = [
    ['issue_update', { id, status: 'finished' }],
    ['issue_add', { project: 'Vale', title: 'New', status: 'finished' }],
    ['issues', { project: 'Vale', status: 'finished' }],
    ['issue_update', { id, status: 4 }],
    ['issue_update', { id, status: 'x'.repeat(500) }],
  ];
  for (const [action, args] of calls) {
    const r = refused(await call(action, args));
    expect([action, r.status, r.code]).toEqual([action, 400, 'bad_request']);
    expect(r.message).toMatch(/^status must be one of triage, backlog, todo, in_progress, in_review, done, canceled/);
    expect(r.message.length).toBeLessThan(400);
  }
});

test('the aliases that mean the same thing still work, and open does not', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Moves' });
  const status = async (word: string) => (await call('issue_update', { id, status: word })).result?.status;
  expect(await status('doing')).toBe('in_progress');
  expect(await status('review')).toBe('in_review');
  expect(await status('cancelled')).toBe('canceled');
  expect(await status('Done')).toBe('done');
  expect(await status(' todo ')).toBe('todo');
  // "Open" is not one state, so it is not filed under one.
  expect((await call('issue_update', { id, status: 'open' })).status).toBe(400);
  expect((await call('issue_update', { id, status: 'constructor' })).status).toBe(400);
});

// ------------------------------------------------------------ priority and other fixed sets

test('a priority outside 0 to 4 is refused, never clamped', async () => {
  const { owner, vale, call, refused } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Rank', priority: 2 });
  for (const bad of [9, 5, -1, 2.5, '2', 'high', true, {}]) {
    for (const [action, args] of [['issue_update', { id, priority: bad }], ['issue_add', { project: 'Vale', title: 'New', priority: bad }]] as const) {
      const r = refused(await call(action, args));
      expect([action, JSON.stringify(bad), r.status, r.code]).toEqual([action, JSON.stringify(bad), 400, 'bad_request']);
      expect(r.message).toMatch(/^priority must be a whole number from 0 to 4/);
    }
  }
  expect((await call('issue', { id })).result.priority).toBe(2);
  expect((await call('issues', { project: 'Vale' })).result.issues.map((i: { title: string }) => i.title)).toEqual(['Rank']);
  for (const ok of [0, 1, 2, 3, 4]) {
    expect((await call('issue_update', { id, priority: ok })).result.priority).toBe(ok);
  }
});

test('the browser path refuses a priority out of range too, because the check is in one place', async () => {
  const { owner, vale } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Rank', priority: 2 });
  await expect(owner.mutation(api.issues.update, { issueId: id, priority: 9 })).rejects.toThrow(/priority must be a whole number from 0 to 4/);
  await expect(owner.mutation(api.issues.create, { projectId: vale, title: 'Rank', priority: 2.5 })).rejects.toThrow(/priority/);
});

test('bad input never becomes a server error: labels and flags are checked too', async () => {
  const { owner, vale, call, refused } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Tags' });
  const calls: [string, Record<string, unknown>, RegExp][] = [
    ['issue_update', { id, labels: [1, 2] }, /labels must be a list of text/],
    ['issue_update', { id, labels: 'bug' }, /labels must be a list of text/],
    ['issue_add', { project: 'Vale', title: 'New', labels: [{}] }, /labels must be a list of text/],
    ['issue_update', { id, claim: 'true' }, /claim must be true or false/],
    ['issue_update', { id, claim: true, take_over: 'yes' }, /take_over must be true or false/],
    ['issues', { open: 'false' }, /open must be true or false/],
    ['issue_add', { project: 'Nowhere', title: 'New', create_project: 'yes' }, /create_project must be true or false/],
  ];
  for (const [action, args, message] of calls) {
    const r = refused(await call(action, args));
    expect([action, r.status, r.code]).toEqual([action, 400, 'bad_request']);
    expect(r.message).toMatch(message);
  }
  const issue = (await call('issue', { id })).result;
  expect(issue).toMatchObject({ labels: [], status: 'todo' });
  expect(issue.assignee).toBeUndefined();
});

test('issue_add with several issues files none of them when one is refused', async () => {
  const { call } = await world();
  const r = await call('issue_add', { project: 'Vale', issues: [{ title: 'Fine' }, { title: 'Bad', priority: 9 }] });
  expect(r.status).toBe(400);
  expect((await call('issues', { project: 'Vale' })).result.issues).toEqual([]);
  const good = await call('issue_add', { project: 'Vale', status: 'backlog', issues: [{ title: 'One', priority: 1 }, { title: 'Two', priority: 4 }] });
  expect(good.status).toBe(200);
  expect(good.result).toHaveLength(2);
});

// ------------------------------------------------------------ the tools say it

test('the tool list agrees with the server on statuses, priorities and revisions', () => {
  const tools = Object.fromEntries(createTools().map((t: { name: string }) => [t.name, t])) as Record<string, any>;
  for (const name of ['issues', 'issue_add', 'issue_update']) {
    expect(tools[name].inputSchema.properties.status, name).toMatchObject({ type: 'string', enum: [...STATUS] });
  }
  for (const name of ['issue_add', 'issue_update']) {
    expect(tools[name].inputSchema.properties.priority, name).toMatchObject({ type: 'integer', minimum: 0, maximum: 4 });
  }
  expect(tools.issue_update.inputSchema.properties.description_revision).toMatchObject({ type: 'integer', minimum: 0 });
  expect(tools.issue_update.description).toMatch(/no blocked status/);
  expect(tools.issue_update.description).toMatch(/needs_reply/);
  expect(tools.issues.inputSchema.properties.cursor).toMatchObject({ type: 'string' });
  expect(tools.issues.description).toMatch(/nextCursor/);
  expect(tools.knowledge_export.inputSchema.properties.limit).toMatchObject({ type: 'integer', minimum: 1 });
  // The old names still answer.
  expect(tools.issue_update.aliases).toEqual(['atlas_issue_update']);
});

// ------------------------------------------------------------ paging

type Seeded = { id: Id<'issues'>; title: string };

/** Rows straight into the table, so a test can have more than one page without a thousand mutations. */
async function seed(
  t: ReturnType<typeof setup>,
  base: { workspaceId: Id<'workspaces'>; ownerId: Id<'members'> },
  project: Id<'projects'>,
  rows: { n: number; status: string; rank: number; folderId?: Id<'folders'>; assigneeId?: Id<'members'>; labels?: string[] }[],
): Promise<Seeded[]> {
  return t.run(async (ctx: any) => {
    const out: Seeded[] = [];
    for (const r of rows) {
      const title = `${r.status} ${r.rank} #${r.n}`;
      const id = await ctx.db.insert('issues', {
        workspaceId: base.workspaceId, projectId: project, number: r.n, title, status: r.status, priority: 0,
        creatorId: base.ownerId, labels: r.labels ?? [], rank: r.rank, folderId: r.folderId, assigneeId: r.assigneeId,
      });
      out.push({ id, title });
    }
    return out;
  });
}

/** Every page of a listing, followed by its cursor. */
async function walk(call: (a: string, b: Record<string, unknown>) => Promise<Reply>, args: Record<string, unknown> = {}) {
  const pages: { ids: string[]; nextCursor: string | null }[] = [];
  let cursor: string | null = null;
  do {
    const r: Reply = await call('issues', { ...args, ...(cursor ? { cursor } : {}) });
    expect(r.status, JSON.stringify(r.error)).toBe(200);
    expect(Object.keys(r.result).sort()).toEqual(['issues', 'nextCursor']);
    pages.push({ ids: r.result.issues.map((i: { id: string }) => i.id), nextCursor: r.result.nextCursor });
    cursor = r.result.nextCursor;
    expect(pages.length).toBeLessThan(20);
  } while (cursor);
  return pages;
}

test('the issue list pages: more than a page, some rows the caller cannot see, each visible one exactly once', async () => {
  const { t, owner, workspaceId, vale, call, agentId, ownerId } = await world();
  const beacon = await owner.mutation(api.projects.create, { workspaceId, name: 'Beacon' });
  const hidden = await owner.mutation(api.projects.create, { workspaceId, name: 'Aardvark' });
  const zed = await owner.mutation(api.projects.create, { workspaceId, name: 'Zed' });
  const secret = await owner.mutation(api.folders.create, { projectId: beacon, name: 'Secret' });
  await t.run((ctx) => ctx.db.patch('folders', secret, { restrictedTo: [ownerId] }));
  // The agent sees Beacon (bar its secret folder) and Zed, and not Aardvark. Vale is not given to it.
  const open = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  for (const projectId of [beacon, zed]) await owner.mutation(api.members.setAccess, { memberId: agentId, projectId, perms: open });
  const base = { workspaceId, ownerId };

  // 40 backlog, 150 todo, then 120 in progress that all share one rank: a page ends inside that run,
  // and the cursor has to carry on from the right row. Interleaved with refused rows throughout.
  const visible: Seeded[] = [];
  let n = 1;
  const rows = (status: string, count: number, rank: (i: number) => number) => Array.from({ length: count }, (_, i) => ({ n: n++, status, rank: rank(i) }));
  visible.push(...(await seed(t, base, beacon, rows('backlog', 40, (i) => (i + 1) * 1024))));
  visible.push(...(await seed(t, base, beacon, rows('todo', 150, (i) => (i + 1) * 1024))));
  visible.push(...(await seed(t, base, beacon, rows('in_progress', 120, () => 5))));
  visible.push(...(await seed(t, base, zed, rows('todo', 30, (i) => (i + 1) * 1024))));
  await seed(t, base, beacon, rows('todo', 60, (i) => (i + 1) * 1024 + 512).map((r) => ({ ...r, folderId: secret })));
  await seed(t, base, beacon, rows('in_progress', 30, () => 5).map((r) => ({ ...r, folderId: secret })));
  await seed(t, base, hidden, rows('todo', 80, (i) => (i + 1) * 1024));
  await seed(t, base, hidden, rows('in_progress', 20, () => 5));
  await seed(t, base, vale, rows('todo', 20, (i) => (i + 1) * 1024));
  expect(visible).toHaveLength(340);

  const pages = await walk(call);
  expect(pages.map((p) => p.ids.length)).toEqual([ISSUES_PAGE, 140]);
  expect(pages[0].nextCursor).toEqual(expect.any(String));
  expect(pages[1].nextCursor).toBeNull();
  const got = pages.flatMap((p) => p.ids);
  expect(got).toHaveLength(new Set(got).size);
  expect(new Set(got)).toEqual(new Set(visible.map((v) => v.id)));

  // The same walk, one project at a time, and with a status named.
  const inBeacon = await walk(call, { project: 'Beacon' });
  expect(inBeacon.flatMap((p) => p.ids)).toHaveLength(310);
  expect(new Set(inBeacon.flatMap((p) => p.ids)).size).toBe(310);
  const progress = await walk(call, { status: 'in_progress' });
  expect(progress.flatMap((p) => p.ids).sort()).toEqual(visible.filter((v) => v.title.startsWith('in_progress')).map((v) => v.id).sort());
});

test('a page that is all rows the caller cannot see still moves on, and says there is more', async () => {
  const { t, owner, workspaceId, vale, call, ownerId, agentId } = await world();
  const secret = await owner.mutation(api.folders.create, { projectId: vale, name: 'Secret' });
  await t.run((ctx) => ctx.db.patch('folders', secret, { restrictedTo: [ownerId] }));
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: agentId, projectId: vale, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  const base = { workspaceId, ownerId };
  // More refused rows in a row than one call is allowed to read, then three the agent can see.
  await seed(t, base, vale, Array.from({ length: 1100 }, (_, i) => ({ n: i + 1, status: 'todo', rank: i + 1, folderId: secret })));
  const shown = await seed(t, base, vale, [2001, 2002, 2003].map((r, i) => ({ n: 2000 + i, status: 'todo', rank: r })));

  const first = await call('issues', {});
  expect(first.status).toBe(200);
  expect(first.result.issues).toEqual([]);
  expect(first.result.nextCursor).toEqual(expect.any(String));
  const pages = await walk(call);
  expect(pages.flatMap((p) => p.ids)).toEqual(shown.map((s) => s.id));
  expect(pages.at(-1)!.nextCursor).toBeNull();
});

test('an assignee listing pages the same way, in a project and across the workspace', async () => {
  const { t, owner, workspaceId, vale, call, ownerId, agentId } = await world();
  const other = await owner.mutation(api.projects.create, { workspaceId, name: 'Other' });
  const secret = await owner.mutation(api.folders.create, { projectId: vale, name: 'Secret' });
  await t.run((ctx) => ctx.db.patch('folders', secret, { restrictedTo: [ownerId] }));
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  for (const projectId of [vale, other])
    await owner.mutation(api.members.setAccess, { memberId: agentId, projectId, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  const base = { workspaceId, ownerId };
  const mine = (n: number, extra: object = {}) => ({ n, status: 'todo', rank: n, assigneeId: ownerId, ...extra });
  const inVale = await seed(t, base, vale, Array.from({ length: 230 }, (_, i) => mine(i + 1)));
  await seed(t, base, vale, Array.from({ length: 40 }, (_, i) => mine(300 + i, { folderId: secret })));
  const inOther = await seed(t, base, other, Array.from({ length: 30 }, (_, i) => mine(i + 1)));
  await seed(t, base, other, Array.from({ length: 10 }, (_, i) => ({ n: 100 + i, status: 'todo', rank: i }))); // nobody's

  const everywhere = await walk(call, { assignee: 'Rohit' });
  expect(everywhere.map((p) => p.ids.length)).toEqual([ISSUES_PAGE, 60]);
  const got = everywhere.flatMap((p) => p.ids);
  expect(got).toHaveLength(new Set(got).size);
  expect(new Set(got)).toEqual(new Set([...inVale, ...inOther].map((v) => v.id)));

  const inProject = await walk(call, { assignee: 'Rohit', project: 'Vale' });
  expect(inProject.map((p) => p.ids.length)).toEqual([ISSUES_PAGE, 30]);
  expect(new Set(inProject.flatMap((p) => p.ids))).toEqual(new Set(inVale.map((v) => v.id)));
});

test('a cursor is tied to its listing, and a made-up one is refused', async () => {
  const { t, owner, workspaceId, vale, call, ownerId } = await world();
  await owner.mutation(api.projects.create, { workspaceId, name: 'Zed' });
  await seed(t, { workspaceId, ownerId }, vale, Array.from({ length: ISSUES_PAGE + 5 }, (_, i) => ({ n: i + 1, status: 'todo', rank: i + 1 })));
  const first = (await call('issues', { project: 'Vale' })).result;
  expect(first.issues).toHaveLength(ISSUES_PAGE);
  const cursor = first.nextCursor as string;

  const elsewhere = await call('issues', { project: 'Zed', cursor });
  expect(elsewhere).toMatchObject(refusal());
  expect(elsewhere.error!.message).toMatch(/different listing/);
  expect((await call('issues', { project: 'Vale', status: 'todo', cursor })).status).toBe(400);
  expect((await call('issues', { project: 'Vale', open: false, cursor })).status).toBe(400);
  for (const bad of ['nonsense', '{}', '[]', 'null', JSON.stringify({ ...JSON.parse(cursor), s: 99 }), JSON.stringify({ ...JSON.parse(cursor), t: 'x' }), 12]) {
    const r = await call('issues', { project: 'Vale', cursor: bad });
    expect([String(bad), r.status]).toEqual([String(bad), 400]);
    expect(r.error!.message).toMatch(/cursor/);
  }
  const wrongScope = await call('issues', { project: 'Vale', cursor: JSON.stringify({ ...JSON.parse(cursor), scope: '[]' }) });
  expect(wrongScope.status).toBe(400);
  // A position in a project the listing does not reach is refused, not read as the end.
  const wide = (await call('issues', {})).result.nextCursor as string;
  const stray = await call('issues', { cursor: JSON.stringify({ ...JSON.parse(wide), p: 'projectThatIsGone' }) });
  expect(stray).toMatchObject(refusal());
  expect(stray.error!.message).toMatch(/not in this listing/);
  // The real one still works.
  expect((await call('issues', { project: 'Vale', cursor })).result).toMatchObject({ nextCursor: null });
  expect((await call('issues', { project: 'Vale', cursor })).result.issues).toHaveLength(5);
});

test('a cursor from another caller does not read for this one', async () => {
  const { t, owner, workspaceId, vale, call, ownerId } = await world();
  await seed(t, { workspaceId, ownerId }, vale, Array.from({ length: ISSUES_PAGE + 1 }, (_, i) => ({ n: i + 1, status: 'todo', rank: i + 1 })));
  const cursor = (await call('issues', { project: 'Vale' })).result.nextCursor as string;
  const second = await owner.mutation(api.keys.create, { workspaceId, label: 'Other device' });
  const response = await t.fetch('/api/agent', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${second.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude@other', action: 'issues', args: { project: 'Vale', cursor } }),
  });
  expect(response.status).toBe(400);
});

// ------------------------------------------------------------ labels and keys

test('issues filters by label, with a status and across pages, and a cursor keeps its label (KOB-69)', async () => {
  const { t, workspaceId, vale, call, ownerId } = await world();
  const base = { workspaceId, ownerId };
  let n = 1;
  // As in the report: open issues without the label, and the label only on finished ones.
  const plain = await seed(t, base, vale, [1, 2, 3, 4].map((rank) => ({ n: n++, status: 'todo', rank })));
  const labelled = await seed(t, base, vale, [
    { n: n++, status: 'done', rank: 1, labels: ['admin-simplify'] },
    { n: n++, status: 'done', rank: 2, labels: ['ops', 'Admin-Simplify'] },
  ]);
  await seed(t, base, vale, [{ n: n++, status: 'done', rank: 3, labels: ['ops'] }]);
  const ids = (r: Reply) => (expect(r.status, JSON.stringify(r.error)).toBe(200), r.result.issues.map((i: { id: string }) => i.id).sort());
  const sorted = (rows: Seeded[]) => rows.map((r) => r.id).sort();
  expect(ids(await call('issues', { project: 'Vale', label: 'admin-simplify', status: 'todo' }))).toEqual([]);
  expect(ids(await call('issues', { project: 'Vale', label: 'admin-simplify' }))).toEqual([]);
  expect(ids(await call('issues', { project: 'Vale', label: 'admin-simplify', status: 'done' }))).toEqual(sorted(labelled));
  expect(ids(await call('issues', { project: 'Vale', label: ' ADMIN-SIMPLIFY ', open: false }))).toEqual(sorted(labelled));
  expect(ids(await call('issues', { project: 'Vale', status: 'todo' }))).toEqual(sorted(plain));

  // More labelled rows than a page holds, among rows without the label: each comes exactly once.
  const many = await seed(t, base, vale, Array.from({ length: ISSUES_PAGE + 150 }, (_, i) => ({ n: n++, status: 'in_progress', rank: i + 1, labels: i % 3 === 2 ? [] : ['bulk'] })));
  const pages = await walk(call, { project: 'Vale', label: 'bulk' });
  const got = pages.flatMap((p) => p.ids);
  expect(pages.length).toBeGreaterThan(1);
  expect(new Set(got).size).toBe(got.length);
  expect(got.sort()).toEqual(sorted(many.filter((_, i) => i % 3 !== 2)));
  // A cursor made for one label reads for no other listing.
  const cursor = pages[0].nextCursor!;
  for (const other of [{ label: 'ops' }, {}]) {
    const r = await call('issues', { project: 'Vale', ...other, cursor });
    expect(r).toMatchObject(refusal());
    expect(r.error!.message).toMatch(/label/);
  }
});

test('an issue is named by key or id, as id or as key, and naming neither says how (KOB-72)', async () => {
  const { owner, vale, call } = await world();
  const made = await owner.mutation(api.issues.create, { projectId: vale, title: 'Keys' });
  for (const args of [{ key: made.key }, { id: made.key }, { id: made.id }, { key: made.id }])
    expect((await call('issue', args)).result, JSON.stringify(args)).toMatchObject({ key: made.key, title: 'Keys' });
  expect((await call('issue_update', { key: made.key, priority: 2 })).result).toMatchObject({ key: made.key, priority: 2 });
  expect((await call('issue_comment', { key: made.key, text: 'Named by key' })).status).toBe(200);
  expect((await call('issue', { key: made.key })).result.activity.map((a: { text: string }) => a.text)).toContain('Named by key');
  for (const [action, args] of [['issue', {}], ['issue_update', { priority: 1 }], ['issue_comment', { text: 'x' }]] as const) {
    const r = await call(action, args);
    expect(r, action).toMatchObject(refusal());
    expect(r.error!.message).toBe('Pass the issue key or id, e.g. {id: "RES-104"}');
  }
});

// ------------------------------------------------------------ limits (KOB-63)

test('text over its limit is refused, naming the field and the limit, and nothing is saved', async () => {
  const { owner, vale, call } = await world();
  const { id } = await owner.mutation(api.issues.create, { projectId: vale, title: 'Limits', description: 'v0' });
  const long = await call('issue_add', { project: 'Vale', title: 'x'.repeat(301) });
  expect(long).toMatchObject(refusal());
  expect(long.error!.message).toBe('title is 301 characters; the limit is 300');
  const description = await call('issue_add', { project: 'Vale', title: 'Long', description: 'x'.repeat(20_001) });
  expect(description.error!.message).toBe('description is 20,001 characters; the limit is 20,000');
  const update = await call('issue_update', { id, description: 'y'.repeat(20_001), description_revision: 0 });
  expect(update.error!.message).toBe('description is 20,001 characters; the limit is 20,000');
  const comment = await call('issue_comment', { id, text: 'z'.repeat(20_001) });
  expect(comment.error!.message).toBe('text is 20,001 characters; the limit is 20,000');
  const read = (await call('issue', { id })).result;
  expect(read).toMatchObject({ title: 'Limits', description: 'v0', description_revision: 0 });
  expect(read.activity.some((a: { text: string }) => a.text?.startsWith('zzz'))).toBe(false);
  expect((await walk(call, { project: 'Vale' })).flatMap((p) => p.ids)).toEqual([id]);
  // At the limit is fine.
  const fits = await call('issue_add', { project: 'Vale', title: 'x'.repeat(300), description: 'x'.repeat(20_000) });
  expect(fits.status).toBe(200);
  expect((await call('issue', { id: fits.result[0].key })).result.title).toHaveLength(300);
});

test('a batch of more than 50 issues files none of them and says the limit', async () => {
  const { call } = await world();
  const issues = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Batch ${i + 1}` }));
  const over = await call('issue_add', { project: 'Vale', issues: issues(51) });
  expect(over).toMatchObject(refusal());
  expect(over.error!.message).toBe('issues has 51 items; the limit is 50. Send them in smaller batches.');
  expect((await walk(call, { project: 'Vale' })).flatMap((p) => p.ids)).toEqual([]);
  // A batch is filed whole or not at all: one bad issue in it files none.
  const bad = await call('issue_add', { project: 'Vale', issues: [...issues(3), { title: 'y'.repeat(301) }] });
  expect(bad.error!.message).toBe('issues[3]: title is 301 characters; the limit is 300');
  expect((await walk(call, { project: 'Vale' })).flatMap((p) => p.ids)).toEqual([]);
  const ok = await call('issue_add', { project: 'Vale', issues: issues(50) });
  expect(ok.result).toHaveLength(50);
});

test('a board card over a limit is refused, naming the card, the field and the limit', async () => {
  const { call } = await world();
  const card = (spec: Record<string, unknown>) => call('board_create', { name: 'Plan', cards: [{ title: 'First' }, spec] });
  const cases: [Record<string, unknown>, string][] = [
    [{ checklist: Array.from({ length: 51 }, (_, i) => `Step ${i}`) }, 'cards[1].checklist has 51 items; the limit is 50'],
    [{ bullets: Array.from({ length: 51 }, (_, i) => `Point ${i}`) }, 'cards[1].bullets has 51 items; the limit is 50'],
    [{ checklist: ['Fine', 'x'.repeat(501)] }, 'cards[1].checklist[1] is 501 characters; the limit is 500'],
    [{ title: 'x'.repeat(301) }, 'cards[1].title is 301 characters; the limit is 300'],
    [{ text: 'x'.repeat(5001) }, 'cards[1].text is 5,001 characters; the limit is 5,000'],
    [{ code: 'x'.repeat(20_001) }, 'cards[1].code is 20,001 characters; the limit is 20,000'],
  ];
  for (const [spec, message] of cases) {
    const r = await card(spec);
    expect(r, message).toMatchObject(refusal());
    expect(r.error!.message).toBe(message);
  }
  expect((await call('boards')).result).toEqual([]);
  const fits = await card({ checklist: Array.from({ length: 50 }, () => 'x'.repeat(500)) });
  expect(fits.result).toMatchObject({ name: 'Plan', cards: [expect.any(String), expect.any(String)] });
  const tooMany = await call('board_add', { id: fits.result.id, cards: [{ title: 'More' }], link: Array.from({ length: 401 }, () => ({ from: 'a', to: 'b' })) });
  expect(tooMany.error!.message).toBe('link has 401 items; the limit is 400');
});
