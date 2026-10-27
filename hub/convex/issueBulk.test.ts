// Changing many issues at once (KOB-52): each as if changed alone, skipped with a reason when it cannot be, put back
// by Undo, told once per person, and moved to another project with its old key still finding it.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { issueAt } from './lib/issueKeys';
import { setup, signIn } from '../tests/setup';

/* Rohit owns the workspace and a MacBook whose runner hosts lead@mac. Priya is a member. Vale and Ops are projects. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (name: string, action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: name, action, args }) as Promise<any>;
  await agent('lead@mac', 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), priya: id('Priya'), lead: id('lead@mac') };
  const file = (title: string, o: { projectId?: Id<'projects'>; folderId?: Id<'folders'>; by?: typeof owner } = {}) =>
    (o.by ?? owner).mutation(api.issues.create, { projectId: o.projectId ?? vale, folderId: o.folderId, title });
  const issue = async (issueId: Id<'issues'>) => (await owner.query(api.issues.get, { issueId }))!;
  const lines = async (issueId: Id<'issues'>) =>
    (await owner.query(api.issues.activity, { issueId, paginationOpts: { numItems: 20, cursor: null } })).page.map(
      (a) => a.entry.body,
    );
  const inbox = (who: typeof owner) => who.query(api.inbox.list, { workspaceId: ws });
  const runsOf = (agentId: Id<'members'>) =>
    t.run(async (ctx) =>
      ctx.db
        .query('runs')
        .withIndex('by_agentId_and_status', (q) => q.eq('agentId', agentId).eq('status', 'queued'))
        .take(20),
    );
  return { t, owner, priya, ws, vale, ops, ids, agent, file, issue, lines, inbox, runsOf };
}

test('many issues change at once, each as if alone, and Undo puts back what nobody changed since', async () => {
  const w = await world();
  const issues = [await w.file('One'), await w.file('Two'), await w.file('Three')];
  const ids = issues.map((i) => i.id);
  await w.owner.mutation(api.issues.update, { issueId: ids[2], labels: ['web', 'ios'] });
  const set = await w.priya.mutation(api.issueBulk.update, {
    workspaceId: w.ws,
    issueIds: ids,
    status: 'in_progress',
    priority: 2,
    addLabels: ['Launch'],
    removeLabels: ['ios'],
  });
  expect(set).toMatchObject({ updated: 3, skipped: [] });
  expect((await w.issue(ids[2])).issue).toMatchObject({
    status: 'in_progress',
    priority: 2,
    labels: ['web', 'launch'],
  });
  // Each issue has its own lines, as if it had been changed alone.
  expect(await w.lines(ids[0])).toEqual([
    'set labels to launch',
    'set priority to High',
    'moved it from Todo to In progress',
  ]);

  // Someone changes one issue's priority afterwards. Undo keeps that and puts back the rest.
  await w.owner.mutation(api.issues.update, { issueId: ids[1], priority: 1 });
  expect(await w.priya.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: set.undo })).toEqual({
    restored: 3,
    kept: 1,
    skipped: [],
  });
  expect((await w.issue(ids[1])).issue).toMatchObject({ status: 'todo', priority: 1, labels: [] });
  expect((await w.issue(ids[2])).issue).toMatchObject({ status: 'todo', priority: 0, labels: ['web', 'ios'] });

  await expect(w.priya.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: ids })).rejects.toThrow(
    /Choose what to change/,
  );
});

test('an issue that cannot be changed is skipped and says why, and the rest still change', async () => {
  const w = await world();
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Board only' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  const open = await w.file('Open');
  const hidden = await w.file('Hidden', { folderId: shut });
  const full = await w.file('Full');
  await w.owner.mutation(api.issues.update, {
    issueId: full.id,
    labels: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'],
  });
  const other = await signIn(w.t, 'Stranger');
  const theirs = await other.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const far = await other.mutation(api.issues.create, {
    projectId: await other.mutation(api.projects.create, { workspaceId: theirs, name: 'Far' }),
    title: 'Not yours',
  });
  const result = await w.priya.mutation(api.issueBulk.update, {
    workspaceId: w.ws,
    issueIds: [open.id, hidden.id, full.id, far.id],
    addLabels: ['k'],
  });
  expect(result.updated).toBe(1);
  expect(result.skipped).toEqual([
    { issueId: hidden.id, reason: 'you can’t edit it' },
    { issueId: full.id, reason: 'An issue can have at most 10 labels, not 11' },
    { issueId: far.id, reason: 'you can’t edit it' },
  ]);
  expect((await w.issue(open.id)).issue.labels).toEqual(['k']);
  expect((await w.issue(hidden.id)).issue.labels).toEqual([]);
});

test('one call changes at most 500 issues', async () => {
  const w = await world();
  const first = await w.file('First');
  const issueIds = await w.t.run(async (ctx) => {
    const one = (await ctx.db.get('issues', first.id))!;
    const out = [one._id];
    for (let n = 2; n <= 501; n++) {
      const { _id: _, _creationTime: __, ...rest } = one;
      out.push(await ctx.db.insert('issues', { ...rest, number: n, title: `Issue ${n}`, rank: n * 1024 }));
    }
    return out;
  });
  await expect(w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds, priority: 3 })).rejects.toThrow(
    /at most 500 issues at once, not 501/,
  );
  const done = await w.owner.mutation(api.issueBulk.update, {
    workspaceId: w.ws,
    issueIds: issueIds.slice(0, 500),
    priority: 3,
  });
  expect(done).toMatchObject({ updated: 500, skipped: [] });
});

test('each person hears once about a bulk change, and one issue is told as it always is', async () => {
  const w = await world();
  const filed = [
    await w.file('One', { by: w.priya }),
    await w.file('Two', { by: w.priya }),
    await w.file('Three', { by: w.priya }),
  ];
  const ids = filed.map((i) => i.id);
  await w.owner.mutation(api.issueBulk.update, {
    workspaceId: w.ws,
    issueIds: ids,
    assigneeId: w.ids.priya,
    status: 'done',
  });
  const items = (await w.inbox(w.priya)).map((i) => i.n);
  expect(items.filter((n) => n.kind === 'assigned')).toEqual([
    expect.objectContaining({ title: '3 issues', preview: 'Rohit assigned you VAL-1, VAL-2, VAL-3' }),
  ]);
  expect(items.filter((n) => n.kind === 'comment')).toEqual([
    expect.objectContaining({ title: '3 of your issues are done', preview: 'Rohit marked VAL-1, VAL-2, VAL-3 done' }),
  ]);
  // One issue reads as it does when changed alone.
  const four = await w.file('Four', { by: w.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [four.id], assigneeId: w.ids.priya });
  expect((await w.inbox(w.priya))[0].n).toMatchObject({ kind: 'assigned', title: 'VAL-4 Four', issueId: four.id });
});

test('an agent given many issues gets one run for each folder they are in, listing them', async () => {
  const w = await world();
  const ops = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Ops' });
  const ids = [(await w.file('One')).id, (await w.file('Two')).id, (await w.file('Three', { folderId: ops })).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: ids, assigneeId: w.ids.lead });
  const runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  const both = runs.find((r) => r.issueId === ids[0])!;
  expect(both.prompt).toContain('Rohit assigned you 2 issues in Vale:\n\nVAL-1: One\nVAL-2: Two');
  expect(runs.find((r) => r.issueId === ids[2])!.prompt).toContain('Rohit assigned you VAL-3: Three');
  // Its inbox has one item for the three.
  const told = await w.t.run((ctx) =>
    ctx.db
      .query('notifications')
      .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', w.ids.lead))
      .take(10),
  );
  expect(told.map((n) => n.title)).toEqual(['3 issues']);
});

test('issues move to another project with a new key, and the old key still finds them', async () => {
  const w = await world();
  const one = await w.file('Move me');
  await w.owner.mutation(api.issues.update, { issueId: one.id, assigneeId: w.ids.priya });
  const moved = await w.owner.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops });
  expect(moved).toEqual({ moved: [{ issueId: one.id, key: 'OPS-1' }], skipped: [] });
  expect((await w.issue(one.id)).key).toBe('OPS-1');
  expect(await w.lines(one.id)).toContain('moved it from VAL-1 to OPS-1');
  // The old key finds it, for an agent and for GitHub, and its number is never given out again.
  expect(await w.agent('lead@mac', 'issue', { id: 'VAL-1' })).toMatchObject({ key: 'OPS-1', title: 'Move me' });
  expect((await w.t.run((ctx) => issueAt(ctx, w.vale, 1)))?._id).toBe(one.id);
  expect((await w.file('Next')).key).toBe('VAL-2');
  // Moving it back gives it a new number there too, and both old keys still find it.
  await w.owner.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.vale });
  expect((await w.issue(one.id)).key).toBe('VAL-3');
  expect(await w.agent('lead@mac', 'issue', { id: 'OPS-1' })).toMatchObject({ key: 'VAL-3' });
  expect(await w.agent('lead@mac', 'issue', { id: 'VAL-1' })).toMatchObject({ key: 'VAL-3' });

  // Nothing moves into a project being deleted for good, nor out of one (KOB-35), even for its owner.
  await w.t.run((ctx) => ctx.db.patch('projects', w.ops, { deletingAt: Date.now() }));
  await expect(w.owner.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops })).rejects.toThrow();
  const stuck = await w.t.run((ctx) => ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', w.vale).eq('number', 3)).unique());
  await w.t.run((ctx) => ctx.db.patch('projects', w.ops, { deletingAt: undefined }));
  await w.t.run((ctx) => ctx.db.patch('projects', w.vale, { deletingAt: Date.now() }));
  expect(await w.owner.mutation(api.issueBulk.move, { issueIds: [stuck!._id], projectId: w.ops })).toEqual({
    moved: [],
    skipped: [{ issueId: stuck!._id, reason: 'you can’t edit it' }],
  });
});

test('anyone but an admin moves issues only where nobody new would see them', async () => {
  const w = await world();
  // A client who can see Ops, and nothing in Vale.
  const perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, projectId: w.ops, perms });
  const client = await signIn(w.t, 'Client');
  await client.mutation(api.rooms.enter, { code: display });
  const one = await w.file('Internal', { by: w.priya });
  expect(await w.priya.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops })).toEqual({
    moved: [],
    skipped: [
      {
        issueId: one.id,
        reason: 'More people would see it there, which only an owner or admin can allow. Ask an admin.',
      },
    ],
  });
  // A folder of Ops the client is not in is no wider than Vale.
  const team = await w.owner.mutation(api.folders.create, { projectId: w.ops, name: 'Team' });
  await w.owner.mutation(api.folders.setAccess, { folderId: team, members: [w.ids.rohit, w.ids.priya, w.ids.lead] });
  expect(
    (await w.priya.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops, folderId: team })).moved,
  ).toHaveLength(1);
  // An admin can widen it, and an assignee who cannot see it there is taken off.
  const two = await w.file('Shared');
  await w.owner.mutation(api.issues.update, { issueId: two.id, assigneeId: w.ids.priya });
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.ops, name: 'Owner only' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  await w.owner.mutation(api.issueBulk.move, { issueIds: [two.id], projectId: w.ops, folderId: shut });
  expect((await w.issue(two.id)).issue.assigneeId).toBeUndefined();
  expect(await w.lines(two.id)).toContain('unassigned Priya, who cannot see it in Ops');
  // Nobody moves an issue they cannot edit, or into a project they cannot edit.
  await expect(client.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops })).rejects.toThrow();
});
