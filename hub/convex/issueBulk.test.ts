// Changing many issues at once (KOB-52): each as if changed alone, skipped with a reason when it cannot be, put back
// by Undo, told once per person, and moved to another project with its old key still finding it.
import { expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { issueAt } from './lib/issueKeys';
import { setup, signIn } from '../tests/setup';
import * as bulk from '../shared/bulk';

/* Rohit owns the workspace and a MacBook whose runner hosts lead@mac. Priya is a member. Vale and Ops are projects. */
async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key, id: keyId } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (name: string, action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: name, action, args }) as Promise<any>;
  await agent('lead@mac', 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true, levels: true });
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
  return { t, owner, priya, ws, vale, ops, ids, keyId, agent, file, issue, lines, inbox, runsOf };
}

test('many issues change at once, each as if alone, and Undo puts back each one nobody has touched since', async () => {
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

  // Someone changes one issue's priority afterwards. Undo keeps that issue as it is, all three of its changes, and
  // puts back the rest.
  await w.owner.mutation(api.issues.update, { issueId: ids[1], priority: 1 });
  expect(await w.priya.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: set.undo })).toEqual({
    restored: 2,
    kept: 3,
    skipped: [],
  });
  expect((await w.issue(ids[1])).issue).toMatchObject({ status: 'in_progress', priority: 1, labels: ['launch'] });
  expect((await w.issue(ids[0])).issue).toMatchObject({ status: 'todo', priority: 0, labels: [] });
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

// Changing 500 issues takes 20 s here and longer on a busy machine; the cap, not the time, is what is checked (KOB-131).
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
}, 120_000);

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

test('an agent given many issues gets one run for each folder they are in, naming them by key and ID', async () => {
  const w = await world();
  const ops = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Ops' });
  const ids = [(await w.file('One')).id, (await w.file('Two')).id, (await w.file('Three', { folderId: ops })).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: ids, assigneeId: w.ids.lead });
  const runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  const both = runs.find((r) => r.issueId === ids[0])!;
  expect(both.prompt).toContain(`Rohit assigned you 2 issues in Vale: VAL-1 (${ids[0]}), VAL-2 (${ids[1]}).\n\nRead each with issue {id}`);
  expect(both.prompt).not.toContain('Two');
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

test('an archived destination is named only to someone who could move issues into it', async () => {
  const w = await world();
  // A client who can edit issues in Ops, and sees nothing of Vale.
  const perms = { chat: 'view', issues: 'edit', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, projectId: w.ops, perms });
  const client = await signIn(w.t, 'Client');
  await client.mutation(api.rooms.enter, { code: display });
  const one = await client.mutation(api.issues.create, { projectId: w.ops, title: 'Theirs' });
  await w.owner.mutation(api.projects.update, { projectId: w.vale, status: 'archived' });
  const said = await client.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.vale }).then(
    () => 'moved',
    (e: unknown) => String(e),
  );
  expect(said).not.toMatch(/Vale|archived|moved/);
  // Someone who could move issues there is told why they cannot.
  await expect(w.owner.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.vale })).rejects.toThrow(
    /Vale is archived. Restore it to move issues into it/,
  );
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

test('Undo keeps an issue anyone has touched since, even back to the same value or with look-alike labels', async () => {
  const w = await world();
  const a = await w.file('Labels');
  await w.owner.mutation(api.issues.update, { issueId: a.id, labels: ['a', 'b'] });
  const labelled = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a.id], addLabels: ['c'] });
  await w.owner.mutation(api.issues.update, { issueId: a.id, labels: ['a', 'b,c'] });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: labelled.undo })).toMatchObject({
    restored: 0,
    kept: 1,
  });
  expect((await w.issue(a.id)).issue.labels).toEqual(['a', 'b,c']);

  const b = await w.file('Priority');
  const raised = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [b.id], priority: 2 });
  await w.priya.mutation(api.issues.update, { issueId: b.id, priority: 1 });
  await w.priya.mutation(api.issues.update, { issueId: b.id, priority: 2 });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: raised.undo })).toMatchObject({
    restored: 0,
    kept: 1,
  });
  expect((await w.issue(b.id)).issue.priority).toBe(2);

  // Two lines in the same millisecond are still two lines.
  const c = await w.file('Same moment');
  const set = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [c.id], priority: 3 });
  await w.t.run(async (ctx) => {
    const { addActivity } = await import('./lib/issueActivity');
    await addActivity(ctx, c.id, { authorId: w.ids.priya, kind: 'comment', body: 'Leave it at Medium' });
    await ctx.db.patch('issues', c.id, { updatedAt: set.undo[0].seen });
  });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: set.undo })).toMatchObject({ restored: 0, kept: 1 });

  // Filing an issue or moving it in its column writes no activity line, and is a change since all the same.
  const [d, e] = [await w.file('Filed since'), await w.file('Moved since')];
  const both = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [d.id, e.id], priority: 3 });
  const shelf = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Shelf' });
  await w.priya.mutation(api.folders.file, { kind: 'issue', id: d.id, folderId: shelf });
  await w.priya.mutation(api.issues.move, { issueId: e.id, status: 'todo', after: d.id });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: both.undo })).toMatchObject({ restored: 0, kept: 2 });
});

test('Undo says the same of an issue someone cannot see as of one that is gone, whatever they guess', async () => {
  const w = await world();
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  const hidden = await w.owner.mutation(api.issues.create, { projectId: w.vale, folderId: shut, title: 'Private', priority: 2 });
  const f = { status: 'todo' as const, priority: 0, assigneeId: null, dueDate: null, labels: [] as string[] };
  const probe = (issueId: Id<'issues'>, priority: number) =>
    w.priya.mutation(api.issueBulk.undo, {
      workspaceId: w.ws,
      items: [{ issueId, before: f, after: { ...f, priority }, seen: 0 }],
    });
  const refused = { restored: 0, kept: 0, skipped: [{ issueId: hidden.id, reason: 'you can’t edit it' }] };
  expect(await probe(hidden.id, 1)).toEqual(refused);
  expect(await probe(hidden.id, 2)).toEqual(refused);
  await w.owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: hidden.id }, confirm: hidden.key });
  expect(await probe(hidden.id, 2)).toEqual(refused);
});

test('a grouped notice goes from the inbox once its reader cannot see an issue it names', async () => {
  const w = await world();
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  // Assigned to Priya together, then one is filed where she cannot see it.
  const given = [(await w.file('First')).id, (await w.file('Second')).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: given, assigneeId: w.ids.priya });
  expect((await w.inbox(w.priya)).map((i) => i.n.title)).toEqual(['2 issues']);
  await w.owner.mutation(api.folders.file, { kind: 'issue', id: given[1], folderId: shut });
  expect(await w.inbox(w.priya)).toEqual([]);
  // Filed by Priya, hidden from her, then marked done together: she is told nothing about them.
  const hers = [(await w.file('Third', { by: w.priya })).id, (await w.file('Fourth', { by: w.priya })).id];
  for (const id of hers) await w.owner.mutation(api.folders.file, { kind: 'issue', id, folderId: shut });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: hers, status: 'done' });
  expect(await w.inbox(w.priya)).toEqual([]);
});

test('a run for many issues names every one, by key and ID alone, and one too long to add to a waiting run gets its own', async () => {
  const w = await world();
  const first = await w.file('Seed');
  const issueIds = await w.t.run(async (ctx) => {
    const one = (await ctx.db.get('issues', first.id))!;
    const out = [one._id];
    for (let n = 2; n <= 100; n++) {
      const { _id: _, _creationTime: __, ...rest } = one;
      out.push(await ctx.db.insert('issues', { ...rest, number: n, title: `Secret item ${n} ${'x'.repeat(270)}`, rank: n * 1024 }));
    }
    return out;
  });
  // A title stays in a prompt after its issue moves where some who see the run cannot see it, so none is there.
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds, assigneeId: w.ids.lead });
  const [run] = await w.runsOf(w.ids.lead);
  // The agent works from the ID: a key names another issue once its project's key goes to another project.
  expect(run.prompt).toContain(`Rohit assigned you 100 issues in Vale: VAL-1 (${issueIds[0]}), VAL-2 (${issueIds[1]}), VAL-3`);
  expect(run.prompt).toContain(`VAL-100 (${issueIds[99]}).\n\nRead each with issue {id}, giving the ID in brackets, and work through them.`);
  expect(run.prompt).not.toContain('Secret item');

  // The run waits with no room for more. Given VAL-1 and two more again, it starts another run rather than cutting them.
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds, assigneeId: w.ids.priya });
  const full = `${run.prompt}\n\n${'f'.repeat(39_990 - run.prompt.length)}`;
  await w.t.run((ctx) => ctx.db.patch('runs', run._id, { prompt: full }));
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: issueIds.slice(0, 3), assigneeId: w.ids.lead });
  const runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  expect(runs.find((r) => r._id === run._id)!.prompt).toBe(full);
  const second = runs.find((r) => r._id !== run._id)!;
  expect(second.prompt).toContain(`Rohit assigned you 3 issues in Vale: ${issueIds.slice(0, 3).map((id, n) => `VAL-${n + 1} (${id})`).join(', ')}.`);
  // It waits for the full one, so the agent never works VAL-1 in two runs at once. A batch never joins a run, so the
  // next one waits behind this one in turn.
  expect(second.afterRunId).toBe(run._id);
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: issueIds.slice(0, 3), assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: issueIds.slice(0, 3), assigneeId: w.ids.lead });
  const after = await w.runsOf(w.ids.lead);
  expect(after).toHaveLength(3);
  expect(after.find((r) => r._id !== run._id && r._id !== second._id)!.afterRunId).toBe(second._id);
});

test('who may see a moved issue is decided by lasting access, not by a run that narrows an agent for now', async () => {
  const w = await world();
  const sam = await signIn(w.t, 'Sam');
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  await sam.mutation(api.rooms.enter, { code: display });
  const samId = (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === 'Sam')!
    .member._id;
  const none = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } as const;
  // lead@mac sees Ops's issues and nothing of Vale's. Sam can start its runs, and sees Vale's issues only.
  await w.owner.mutation(api.members.setAccess, { memberId: w.ids.lead, perms: none });
  await w.owner.mutation(api.members.setAccess, { memberId: w.ids.lead, projectId: w.ops, perms: { ...none, issues: 'view' } });
  await w.owner.mutation(api.members.setAccess, { memberId: samId, perms: { ...none, agents: 'edit' } });
  await w.owner.mutation(api.members.setAccess, { memberId: samId, projectId: w.vale, perms: { ...none, issues: 'view' } });
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [samId], dailyLimit: 20, overrides: [] } });
  const secret = await w.file('Confidential source');
  // While Sam's run holds the device, lead@mac can see nothing of Ops. Moving there still lets it in later.
  const run = await sam.action(api.runs.start, { agentId: w.ids.lead, prompt: 'Look around' });
  expect(await w.agent('lead@mac', 'run_claim', { id: run, device: 'mac', runner: 'r1', hold: true, levels: true })).toMatchObject({
    won: true,
  });
  expect(await w.priya.mutation(api.issueBulk.move, { issueIds: [secret.id], projectId: w.ops })).toEqual({
    moved: [],
    skipped: [
      { issueId: secret.id, reason: 'More people would see it there, which only an owner or admin can allow. Ask an admin.' },
    ],
  });
});

test('a move compares at most 500 members, people and agents counted together', async () => {
  const w = await world();
  const one = await w.file('Bounded');
  await w.t.run(async (ctx) => {
    const { _id: _h, _creationTime: _ht, userId: _u, ...human } = (await ctx.db.get('members', w.ids.priya))!;
    const { _id: _a, _creationTime: _at, ...agent } = (await ctx.db.get('members', w.ids.lead))!;
    // With Rohit, Priya and lead@mac, 502 in all: neither kind alone is over.
    for (let i = 0; i < 249; i++) await ctx.db.insert('members', { ...human, name: `Person ${i}` });
    for (let i = 0; i < 250; i++) await ctx.db.insert('members', { ...agent, name: `agent${i}@mac` });
  });
  expect((await w.priya.mutation(api.issueBulk.move, { issueIds: [one.id], projectId: w.ops })).skipped).toEqual([
    { issueId: one.id, reason: 'More people would see it there, which only an owner or admin can allow. Ask an admin.' },
  ]);
});

test('a pull request keeps its links up to date after the issue moves, and its old key still finishes it', async () => {
  const w = await world();
  const both = (await w.file('Tracked in both')).id;
  const left = (await w.file('Tracked here only')).id;
  const part = (await w.file('Only part done')).id;
  const repo = (repoId: number, fullName: string) => ({
    workspaceId: w.ws,
    installationId: 77,
    repoId,
    fullName,
    defaultBranch: 'main',
    private: true,
    automation: true,
    addedBy: w.ids.rohit,
  });
  await w.t.run(async (ctx) => {
    for (const projectId of [w.vale, w.ops]) await ctx.db.insert('githubRepos', { ...repo(501, 'acme/app'), projectId });
    await ctx.db.insert('githubRepos', { ...repo(502, 'acme/site'), projectId: w.vale });
  });
  const pull = (repoId: number, fullName: string, number: number, title: string) => ({
    kind: 'pull' as const,
    installationId: 77,
    repo: { id: repoId, fullName, defaultBranch: 'main', private: true },
    action: 'opened',
    number,
    title,
    body: '',
    url: `https://github.com/${fullName}/pull/${number}`,
    author: 'test',
    branch: `b-${number}`,
    headSha: 'abc',
    state: 'open' as const,
    at: Date.now(),
  });
  const app = pull(501, 'acme/app', 9, 'VAL-1: tracked');
  const site = pull(502, 'acme/site', 4, 'VAL-2: tracked');
  const partly = { ...pull(501, 'acme/app', 11, 'Some of it'), body: 'Refs VAL-3' };
  await w.t.mutation(internal.github.ingest, { delivery: 'app-open', event: app });
  await w.t.mutation(internal.github.ingest, { delivery: 'site-open', event: site });
  await w.t.mutation(internal.github.ingest, { delivery: 'part-open', event: partly });
  await w.owner.mutation(api.issueBulk.move, { issueIds: [both, left, part], projectId: w.ops });
  // A link goes with its issue where Ops is connected to its repository, and stays where Ops is not.
  const linkOf = async (issueId: Id<'issues'>) =>
    (await w.t.run((ctx) => ctx.db.query('githubLinks').withIndex('by_issueId', (q) => q.eq('issueId', issueId)).unique()))!;
  expect((await linkOf(both)).projectId).toBe(w.ops);
  expect((await linkOf(left)).projectId).toBe(w.vale);
  const merged = { action: 'closed', state: 'merged' as const, mergedAt: Date.now() };
  await w.t.mutation(internal.github.ingest, { delivery: 'app-merge', event: { ...app, ...merged } });
  await w.t.mutation(internal.github.ingest, { delivery: 'site-merge', event: { ...site, ...merged } });
  // Its new key in the branch finishes it, but "Refs" by its old key says it is only part of it.
  await w.t.mutation(internal.github.ingest, { delivery: 'part-merge', event: { ...partly, ...merged, branch: 'ops-3-work' } });
  // Ops is connected to acme/app too, so the merge says VAL-1 is done, now OPS-1.
  expect((await w.issue(both)).issue.status).toBe('done');
  expect(await w.owner.query(api.github.issueLinks, { issueId: both })).toMatchObject([{ state: 'merged' }]);
  expect((await w.issue(part)).issue.status).not.toBe('done');
  // Ops is not connected to acme/site: the link still follows the pull request, and the issue is left as it is.
  expect(await w.owner.query(api.github.issueLinks, { issueId: left })).toMatchObject([{ state: 'merged' }]);
  expect((await w.issue(left)).issue.status).not.toBe('done');
  // Ops's next release of acme/app counts what was merged for its issue.
  const release = { kind: 'release' as const, installationId: 77, repo: app.repo, action: 'published' as const, id: 1, tag: 'v1', name: 'v1', notes: '', url: 'https://github.com/acme/app/releases/v1', prerelease: false, publishedAt: Date.now() + 1000 };
  await w.t.mutation(internal.github.ingest, { delivery: 'release', event: release });
  const entries = await w.t.run((ctx) => ctx.db.query('changelogEntries').withIndex('by_projectId_and_repoId_and_publishedAt', (q) => q.eq('projectId', w.ops).eq('repoId', 501)).take(5));
  expect(entries.map((e) => e.issueIds)).toEqual([[both]]);

  // "Refs" by an old key holds the issue back after its old project lets go of the repository too.
  const later = (await w.file('Moved, then Vale let go')).id;
  const [{ key: now }] = (await w.owner.mutation(api.issueBulk.move, { issueIds: [later], projectId: w.ops })).moved;
  const old = `VAL-${(await w.t.run((ctx) => ctx.db.query('issueMoves').withIndex('by_issueId', (q) => q.eq('issueId', later)).unique()))!.number}`;
  await w.t.run(async (ctx) => {
    for (const r of await ctx.db.query('githubRepos').withIndex('by_projectId', (q) => q.eq('projectId', w.vale)).take(10))
      if (r.repoId === 501) await ctx.db.delete('githubRepos', r._id);
  });
  const refs = { ...pull(501, 'acme/app', 12, 'More of it'), body: `Refs ${old}`, branch: `${now.toLowerCase()}-work` };
  await w.t.mutation(internal.github.ingest, { delivery: 'refs-open', event: refs });
  await w.t.mutation(internal.github.ingest, { delivery: 'refs-merge', event: { ...refs, ...merged } });
  expect((await w.issue(later)).issue.status).not.toBe('done');
  // And after its old project is given another key.
  const renamed = (await w.file('Moved, then Vale renamed')).id;
  const [{ key: there }] = (await w.owner.mutation(api.issueBulk.move, { issueIds: [renamed], projectId: w.ops })).moved;
  const was = `VAL-${(await w.t.run((ctx) => ctx.db.query('issueMoves').withIndex('by_issueId', (q) => q.eq('issueId', renamed)).unique()))!.number}`;
  await w.owner.mutation(api.projects.update, { projectId: w.vale, key: 'NEW' });
  const rest = { ...pull(501, 'acme/app', 13, 'Rest of it'), body: `Refs ${was}`, branch: `${there.toLowerCase()}-work` };
  await w.t.mutation(internal.github.ingest, { delivery: 'rest-open', event: rest });
  await w.t.mutation(internal.github.ingest, { delivery: 'rest-merge', event: { ...rest, ...merged } });
  expect((await w.issue(renamed)).issue.status).not.toBe('done');
  // A project with that key in another workspace on the same repository names its own issues, not this one's.
  const elsewhere = await w.owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const vane = await w.owner.mutation(api.projects.create, { workspaceId: elsewhere, name: 'Vane' });
  await w.owner.mutation(api.projects.update, { projectId: vane, key: 'VAL' });
  await w.t.run((ctx) => ctx.db.insert('githubRepos', { ...repo(501, 'acme/app'), workspaceId: elsewhere, projectId: vane }));
  const more = { ...pull(501, 'acme/app', 15, 'More again'), body: `Refs ${was}`, branch: `${there.toLowerCase()}-more` };
  await w.t.mutation(internal.github.ingest, { delivery: 'more-open', event: more });
  await w.t.mutation(internal.github.ingest, { delivery: 'more-merge', event: { ...more, ...merged } });
  expect((await w.issue(renamed)).issue.status).not.toBe('done');
  // No other project can take that key while Vale is there (KOB-123), so it keeps holding the issue back.
  const valley = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Valley' });
  await expect(w.owner.mutation(api.projects.update, { projectId: valley, key: 'VAL' })).rejects.toThrow(/VAL was the key of Vale/);
  const all = { ...pull(501, 'acme/app', 14, 'All of it'), body: `Refs ${was}`, branch: `${there.toLowerCase()}-done` };
  await w.t.mutation(internal.github.ingest, { delivery: 'all-open', event: all });
  await w.t.mutation(internal.github.ingest, { delivery: 'all-merge', event: { ...all, ...merged } });
  expect((await w.issue(renamed)).issue.status).not.toBe('done');

  // A move takes at most 1000 links with its issues, counted before anything moves.
  const busy = (await w.file('Linked a lot')).id;
  const { _id: _, _creationTime: __, ...link } = await linkOf(both);
  await w.t.run(async (ctx) => {
    for (let n = 0; n < 1001; n++) await ctx.db.insert('githubLinks', { ...link, issueId: busy, projectId: w.vale, number: 1000 + n });
  });
  await expect(w.owner.mutation(api.issueBulk.move, { issueIds: [busy], projectId: w.ops })).rejects.toThrow(
    /more than 1000 GitHub links between them. Move fewer at once/,
  );
  expect((await w.issue(busy)).issue.projectId).toBe(w.vale);

  // An old key goes with its issue alone: deleting the project it was in for good leaves it holding the issue back.
  await w.owner.mutation(api.projects.update, { projectId: w.vale, status: 'archived' });
  await w.owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: w.vale }, confirm: 'Vale' });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await w.t.run((ctx) => ctx.db.get('projects', w.vale))).toBeNull();
  const last = { ...pull(501, 'acme/app', 16, 'Last of it'), body: `Refs ${old}`, branch: `${now.toLowerCase()}-last` };
  await w.t.mutation(internal.github.ingest, { delivery: 'last-open', event: last });
  await w.t.mutation(internal.github.ingest, { delivery: 'last-merge', event: { ...last, ...merged } });
  expect((await w.issue(later)).issue.status).not.toBe('done');
  // With Vale gone for good, its keys are free again.
  await w.owner.mutation(api.projects.update, { projectId: valley, key: 'VAL' });
});

test('an assignment that would start more runs than the person agreed to is refused, and changes nothing', async () => {
  const w = await world();
  const shelf = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Shelf' });
  const [here, there] = [await w.file('Here'), await w.file('There', { folderId: shelf })];
  const assign = (runs: number) =>
    w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [here.id, there.id], assigneeId: w.ids.lead, runs });
  // One was filed in Shelf after the person was told one run would start.
  await expect(assign(1)).rejects.toThrow(/in other folders now, so this would start more runs/);
  expect((await w.issue(here.id)).issue.assigneeId).toBeFalsy();
  expect(await w.runsOf(w.ids.lead)).toHaveLength(0);
  expect(await assign(2)).toMatchObject({ updated: 2 });
  expect(await w.runsOf(w.ids.lead)).toHaveLength(2);
});

test('a done notice counts only the issues its reader can still see', async () => {
  const w = await world();
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  const ids: Id<'issues'>[] = [];
  for (let n = 1; n <= 11; n++) ids.push((await w.file(`Hers ${n}`, { by: w.priya })).id);
  // The eleventh is hidden from Priya, and comes after the ten a notice names.
  await w.owner.mutation(api.folders.file, { kind: 'issue', id: ids[10], folderId: shut });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: ids, status: 'done' });
  const [item] = (await w.inbox(w.priya)).map((i) => i.n);
  expect(item.title).toBe('10 of your issues are done');
  expect(item.preview).not.toContain('VAL-11');
});

test('Undo gives an agent its issues back without starting a run', async () => {
  const w = await world();
  const shelf = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Shelf' });
  const ids = [(await w.file('Here')).id, (await w.file('There', { folderId: shelf })).id];
  await w.t.run(async (ctx) => {
    for (const id of ids) await ctx.db.patch('issues', id, { assigneeId: w.ids.lead });
  });
  const given = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: ids, assigneeId: w.ids.priya });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: given.undo })).toMatchObject({ restored: 2 });
  expect((await w.issue(ids[1])).issue.assigneeId).toBe(w.ids.lead);
  expect(await w.runsOf(w.ids.lead)).toHaveLength(0);
});

test('words about one issue of a batch get a run of their own, which waits for the batch', async () => {
  const w = await world();
  const [a, b, c] = [(await w.file('A')).id, (await w.file('B')).id, (await w.file('C')).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  expect(batch.issueId).toBe(a);
  // Words about A, its first issue, join it. Words about B do not: who sees the batch follows A, and B may move.
  await w.owner.mutation(api.issues.comment, { issueId: a, body: `<@${w.ids.lead}> A first, please` });
  await w.owner.mutation(api.issues.comment, { issueId: b, body: `<@${w.ids.lead}> B is urgent` });
  const runs = await w.runsOf(w.ids.lead);
  expect(runs).toHaveLength(2);
  const joined = runs.find((r) => r._id === batch._id)!;
  expect(joined.prompt).toContain('A first, please');
  expect(joined.prompt).not.toContain('B is urgent');
  const forB = runs.find((r) => r._id !== batch._id)!;
  expect(forB).toMatchObject({ issueId: b, afterRunId: batch._id });
  // An overlapping batch waits too, behind the newest run on its issues.
  await w.owner.mutation(api.issues.update, { issueId: b, assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [b, c], assigneeId: w.ids.lead });
  const third = (await w.runsOf(w.ids.lead)).find((r) => r._id !== batch._id && r._id !== forB._id)!;
  expect(third.afterRunId).toBe(forB._id);
});

test('a run never starts while another run of its agent is on one of its issues, however it came to be made', async () => {
  const w = await world();
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  const claim = (id: Id<'runs'>) => w.agent('lead@mac', 'run_claim', { id, device: 'mac', runner: 'r1', hold: true, levels: true });
  const runOf = (id: Id<'runs'>) => w.t.run((ctx) => ctx.db.get('runs', id));
  // A run for A is going and one for B waits. Then both are given again, together.
  await w.owner.mutation(api.issues.update, { issueId: a, assigneeId: w.ids.lead });
  const [forA] = await w.runsOf(w.ids.lead);
  expect(await claim(forA._id)).toMatchObject({ won: true });
  await w.owner.mutation(api.issues.update, { issueId: b, assigneeId: w.ids.lead });
  const [forB] = await w.runsOf(w.ids.lead);
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const both = (await w.runsOf(w.ids.lead)).find((r) => r._id !== forB._id)!;
  expect(both.afterRunId).toBe(forB._id);
  // The run for B ends. The batch still waits, for the one going on A.
  await w.t.run((ctx) => ctx.db.patch('runs', forB._id, { status: 'cancelled', endedAt: Date.now() }));
  expect(await claim(both._id)).toMatchObject({ won: false, status: 'queued' });
  expect((await runOf(both._id))!.waiting).toBe('Waiting for another run of this agent on the same issue to end.');

  // A run on B waits for an older one waiting on B, found past any number of rows of runs that have ended.
  await w.t.run(async (ctx) => {
    await ctx.db.patch('runs', both._id, { status: 'cancelled', endedAt: Date.now() });
    await ctx.db.patch('runs', forA._id, { status: 'done', endedAt: Date.now() });
  });
  const ended = await w.t.run(async (ctx) => {
    const { _id: _, _creationTime: __, ...rest } = forB;
    return ctx.db.insert('runs', { ...rest, status: 'cancelled', endedAt: Date.now() });
  });
  await w.t.run(async (ctx) => {
    for (let n = 0; n < 501; n++) await ctx.db.insert('runIssues', { workspaceId: w.ws, runId: ended, agentId: w.ids.lead, issueId: b, runOrder: 0 });
  });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [again] = await w.runsOf(w.ids.lead);
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [b], assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [b], assigneeId: w.ids.lead });
  const later = (await w.runsOf(w.ids.lead)).find((r) => r._id !== again._id)!;
  await w.t.run((ctx) => ctx.db.patch('runs', later._id, { afterRunId: undefined }));
  // The rows read before the budget runs out are cleared, so the next check gets to the batch.
  for (let n = 0; n < 2; n++) expect(await claim(later._id)).toMatchObject({ won: false, status: 'queued' });
  expect(await w.t.run((ctx) => ctx.db.query('runIssues').withIndex('by_runId', (q) => q.eq('runId', ended)).take(10))).toEqual([]);
  // Once the batch has ended, it starts.
  await w.t.run((ctx) => ctx.db.patch('runs', again._id, { status: 'cancelled', endedAt: Date.now() }));
  expect(await claim(later._id)).toMatchObject({ won: true });
});

test('a batch run that cannot start for its first issue tells whoever gave it which others are left', async () => {
  const w = await world();
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [w.ids.priya], dailyLimit: 20, overrides: [] } });
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  const [a, b, c] = [(await w.file('A')).id, (await w.file('B')).id, (await w.file('C')).id];
  await w.priya.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b, c], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  // Words about C get a run of their own, which waits for the batch.
  await w.priya.mutation(api.issues.comment, { issueId: c, body: `<@${w.ids.lead}> C first` });
  await w.owner.mutation(api.folders.file, { kind: 'issue', id: a, folderId: shut });
  await w.agent('lead@mac', 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true, levels: true });
  expect((await w.t.run((ctx) => ctx.db.get('runs', batch._id)))!.status).toBe('failed');
  // No run starts that nobody confirmed. Priya cannot see the run, which follows A, but hears that B has none. C has.
  expect((await w.runsOf(w.ids.lead)).map((r) => r.issueId)).toEqual([c]);
  const told = (await w.inbox(w.priya)).map((i) => i.n);
  expect(told.map((n) => n.title)).not.toContain('lead@mac did not start');
  expect(told.find((n) => n.title === 'lead@mac has no run for VAL-2')!.preview).toBe(
    'To start one, unassign it and assign it again: VAL-2',
  );
  // Doing so starts one.
  await w.priya.mutation(api.issues.update, { issueId: b, assigneeId: null });
  await w.priya.mutation(api.issues.update, { issueId: b, assigneeId: w.ids.lead });
  expect((await w.runsOf(w.ids.lead)).map((r) => r.issueId).sort()).toEqual([b, c].sort());
});

test('a run is never held back by newer runs on its issues, however many', async () => {
  const w = await world();
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  // A newer run waits on B, and so do 500 more as other issues of their batches.
  await w.t.run(async (ctx) => {
    const { _id: _, _creationTime: __, ...rest } = batch;
    const order = Date.now() + 1;
    const newer = await ctx.db.insert('runs', { ...rest, issueId: b, order });
    for (let n = 0; n < 501; n++) await ctx.db.insert('runIssues', { workspaceId: w.ws, runId: newer, agentId: w.ids.lead, issueId: b, runOrder: order });
  });
  expect(await w.agent('lead@mac', 'run_claim', { id: batch._id, device: 'mac', runner: 'r1', hold: true, levels: true })).toMatchObject({ won: true });
});

test('an issue past the read budget is named as left, never lost', async () => {
  const w = await world();
  const shut = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Private' });
  await w.owner.mutation(api.folders.setAccess, { folderId: shut, members: [w.ids.rohit] });
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  // Many runs on B have ended, and their rows are still to be cleared.
  await w.t.run(async (ctx) => {
    const { _id: _, _creationTime: __, ...rest } = batch;
    const ended = await ctx.db.insert('runs', { ...rest, status: 'cancelled', endedAt: Date.now() });
    for (let n = 0; n < 501; n++) await ctx.db.insert('runIssues', { workspaceId: w.ws, runId: ended, agentId: w.ids.lead, issueId: b, runOrder: 0 });
  });
  await w.owner.mutation(api.folders.file, { kind: 'issue', id: a, folderId: shut });
  await w.agent('lead@mac', 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true, levels: true });
  // One issue's notice opens that issue.
  const told = (await w.inbox(w.owner)).map((i) => i.n).find((n) => n.title === 'lead@mac has no run for VAL-2')!;
  expect(told).toMatchObject({ issueId: b, preview: 'To start one, unassign it and assign it again: VAL-2' });
});

test('a batch that never starts tells its giver which others are left, whatever ends it', async () => {
  const w = await world();
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [w.ids.priya], dailyLimit: 20, overrides: [] } });
  const team = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Team' });
  await w.owner.mutation(api.folders.setAccess, { folderId: team, members: [w.ids.rohit, w.ids.lead] });
  const [a, b, c] = [(await w.file('A')).id, (await w.file('B')).id, (await w.file('C')).id];
  await w.priya.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b, c], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  // The agent still sees A, so the batch is not held back; it waits past its time instead.
  await w.owner.mutation(api.folders.file, { kind: 'issue', id: a, folderId: team });
  await w.t.run((ctx) => ctx.db.patch('runs', batch._id, { expiresAt: Date.now() - 1 }));
  await w.t.mutation(internal.runs.checkQueued, { runId: batch._id });
  expect((await w.t.run((ctx) => ctx.db.get('runs', batch._id)))!.status).toBe('failed');
  const told = (await w.inbox(w.priya)).map((i) => i.n).find((n) => n.title === 'lead@mac has no run for 2 issues')!;
  expect(told).toMatchObject({ issueIds: [b, c], preview: 'To start one, unassign them and assign them again: VAL-2, VAL-3' });
});

test('runs wait in the order kept for them, whatever the clocks of the servers that made them', async () => {
  const w = await world();
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  const claim = (id: Id<'runs'>) => w.agent('lead@mac', 'run_claim', { id, device: 'mac', runner: 'r1', hold: true, levels: true });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  // The batch was made by a server whose clock is a minute ahead.
  const ahead = Date.now() + 60_000;
  await w.t.run(async (ctx) => {
    await ctx.db.patch('runs', batch._id, { order: ahead });
    for (const x of await ctx.db.query('runIssues').withIndex('by_runId', (q) => q.eq('runId', batch._id)).take(10))
      await ctx.db.patch('runIssues', x._id, { runOrder: ahead });
  });
  // A run on B made later by another server comes before it, whichever is claimed first, so only it starts.
  const direct = await w.t.run(async (ctx) => {
    const { _id: _, _creationTime: __, ...rest } = batch;
    return ctx.db.insert('runs', { ...rest, issueId: b, order: Date.now() });
  });
  expect(await claim(batch._id)).toMatchObject({ won: false, status: 'queued' });
  expect(await claim(direct)).toMatchObject({ won: true });
  expect(await claim(batch._id)).toMatchObject({ won: false, status: 'queued' });
  await w.t.run((ctx) => ctx.db.patch('runs', direct, { status: 'done', endedAt: Date.now() }));
  // Words about B follow the batch, so they come after it however the clocks differ, and the two never wait for each other.
  await w.owner.mutation(api.issues.comment, { issueId: b, body: `<@${w.ids.lead}> B now` });
  const after = (await w.runsOf(w.ids.lead)).find((r) => r._id !== batch._id)!;
  expect(after).toMatchObject({ issueId: b, afterRunId: batch._id });
  expect(after.order).toBeGreaterThan(ahead);
  expect(await claim(batch._id)).toMatchObject({ won: true });
  expect(await claim(after._id)).toMatchObject({ won: false, status: 'queued' });
});

test('a run reads an issue’s rows by the order of their runs, not by when the rows were made', async () => {
  const w = await world();
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  const claim = (id: Id<'runs'>) => w.agent('lead@mac', 'run_claim', { id, device: 'mac', runner: 'r1', hold: true, levels: true });
  // A run on B, made by a server whose clock is a minute ahead.
  await w.owner.mutation(api.issues.update, { issueId: b, assigneeId: w.ids.lead });
  const [forB] = await w.runsOf(w.ids.lead);
  await w.t.run((ctx) => ctx.db.patch('runs', forB._id, { order: Date.now() + 60_000 }));
  // Then a batch covering B, which comes before it, its row on B made after it.
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [b], assigneeId: w.ids.priya });
  await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const batch = (await w.runsOf(w.ids.lead)).find((r) => r._id !== forB._id)!;
  const order = Date.now();
  await w.t.run(async (ctx) => {
    await ctx.db.patch('runs', batch._id, { afterRunId: undefined, order });
    for (const x of await ctx.db.query('runIssues').withIndex('by_runId', (q) => q.eq('runId', batch._id)).take(10))
      await ctx.db.patch('runIssues', x._id, { runOrder: order });
  });
  expect(await claim(batch._id)).toMatchObject({ won: true });
  expect(await claim(forB._id)).toMatchObject({ won: false, status: 'queued' });
});

test('a batch withheld when its giver can no longer see its issues names none of them, and the poll goes on', async () => {
  const w = await world();
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { allowed: [w.ids.priya], dailyLimit: 20, overrides: [] } });
  const team = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Team' });
  await w.owner.mutation(api.folders.setAccess, { folderId: team, members: [w.ids.rohit, w.ids.lead] });
  const [a, b] = [(await w.file('A')).id, (await w.file('B')).id];
  await w.priya.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [a, b], assigneeId: w.ids.lead });
  const [batch] = await w.runsOf(w.ids.lead);
  for (const id of [a, b]) await w.owner.mutation(api.folders.file, { kind: 'issue', id, folderId: team });
  await w.agent('lead@mac', 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true, levels: true });
  expect((await w.t.run((ctx) => ctx.db.get('runs', batch._id)))!.status).toBe('failed');
  // The notice is hers alone, and names nothing she cannot see.
  const told = await w.t.run((ctx) =>
    ctx.db
      .query('notifications')
      .withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', w.ids.priya))
      .take(10),
  );
  expect(told.map((n) => n.title)).toEqual(['lead@mac did not start']);
  expect(told[0].preview).not.toContain('VAL-');
});

test('a run waiting behind a full one is found however many other runs its agent has waiting', async () => {
  const w = await world();
  const a = (await w.file('Busy')).id;
  await w.owner.mutation(api.issues.update, { issueId: a, assigneeId: w.ids.lead });
  const [full] = await w.runsOf(w.ids.lead);
  await w.t.run(async (ctx) => {
    await ctx.db.patch('runs', full._id, { prompt: `${full.prompt}\n\n${'f'.repeat(39_990 - full.prompt.length)}` });
    const { _id: _, _creationTime: __, issueId: ___, ...rest } = full;
    for (let n = 0; n < 49; n++) await ctx.db.insert('runs', { ...rest, prompt: `Something else ${n}` });
  });
  const again = async () => {
    await w.owner.mutation(api.issues.update, { issueId: a, assigneeId: w.ids.priya });
    await w.owner.mutation(api.issues.update, { issueId: a, assigneeId: w.ids.lead });
  };
  await again();
  await again();
  const forA = await w.t.run((ctx) =>
    ctx.db
      .query('runs')
      .withIndex('by_issueId_and_agentId_and_status_and_order', (q) => q.eq('issueId', a).eq('agentId', w.ids.lead).eq('status', 'queued'))
      .take(10),
  );
  expect(forA).toHaveLength(2);
  expect(forA.find((r) => r._id !== full._id)!.afterRunId).toBe(full._id);
});

test('a held issue with many links is skipped, and the rest still move', async () => {
  const w = await world();
  const [held, free] = [(await w.file('Held')).id, (await w.file('Free')).id];
  await w.t.run(async (ctx) => {
    const queue = { dependsOn: [], reviewerId: w.ids.rohit, budgetMinutes: 30, maxAttempts: 1, attempts: 0, revision: 1, state: 'queued' as const };
    await ctx.db.patch('issues', held, { workQueue: queue });
    const link = { workspaceId: w.ws, projectId: w.vale, issueId: held, repoId: 501, repo: 'acme/app', kind: 'pull' as const, state: 'open' as const, title: 'Linked', url: 'https://github.com/acme/app/pull/1', at: Date.now() };
    for (let n = 0; n < 1001; n++) await ctx.db.insert('githubLinks', { ...link, number: n + 1 });
    // Links are counted only when the project they go to is connected to a repository.
    await ctx.db.insert('githubRepos', { workspaceId: w.ws, projectId: w.ops, installationId: 77, repoId: 501, fullName: 'acme/app', defaultBranch: 'main', private: true, automation: true, addedBy: w.ids.rohit });
  });
  expect(await w.owner.mutation(api.issueBulk.move, { issueIds: [held, free], projectId: w.ops })).toEqual({
    moved: [{ issueId: free, key: 'OPS-1' }],
    skipped: [{ issueId: held, reason: 'it is part of open Work queue jobs' }],
  });
  // Links to a repository Ops is not connected to stay where they are, so they count for nothing.
  const other = (await w.file('Linked elsewhere')).id;
  await w.t.run(async (ctx) => {
    const link = { workspaceId: w.ws, projectId: w.vale, issueId: other, repoId: 600, repo: 'acme/other', kind: 'pull' as const, state: 'open' as const, title: 'Linked', url: 'https://github.com/acme/other/pull/1', at: Date.now() };
    for (let n = 0; n < 1001; n++) await ctx.db.insert('githubLinks', { ...link, number: n + 1 });
  });
  expect((await w.owner.mutation(api.issueBulk.move, { issueIds: [other], projectId: w.ops })).moved).toHaveLength(1);
});

test('dropping a card back where it was keeps Undo, and so does a hundred at a time', async () => {
  const w = await world();
  const ids = [(await w.file('One')).id, (await w.file('Two')).id, (await w.file('Three')).id];
  const set = await w.owner.mutation(api.issueBulk.update, { workspaceId: w.ws, issueIds: [ids[1]], priority: 2 });
  const ranks = await w.t.run(async (ctx) => Promise.all(ids.map(async (id) => (await ctx.db.get('issues', id))!.rank)));
  // Two is between the others, whichever way new cards are added.
  const above = ids[ranks[0] < ranks[1] ? 0 : 2];
  await w.owner.mutation(api.issues.move, { issueId: ids[1], status: 'todo', before: above });
  expect(await w.owner.mutation(api.issueBulk.undo, { workspaceId: w.ws, items: set.undo })).toMatchObject({ restored: 1, kept: 0 });
  // A move takes at most a hundred issues a call; the app sends more in parts.
  const many = await w.t.run(async (ctx) => {
    const { _id: _, _creationTime: __, ...one } = (await ctx.db.get('issues', ids[0]))!;
    const out = [...ids];
    for (let n = 4; n <= 101; n++) out.push(await ctx.db.insert('issues', { ...one, number: n, title: `Issue ${n}`, rank: n * 1024 }));
    return out;
  });
  await expect(w.owner.mutation(api.issueBulk.move, { issueIds: many, projectId: w.ops })).rejects.toThrow(/at most 100 issues at once/);
});

// Background changes (KOB-153) still cross several pieces with a small fixture.
async function many(w: Awaited<ReturnType<typeof world>>, n: number, folders: (Id<'folders'> | undefined)[] = [undefined]) {
  const first = await w.file('Seed');
  return await w.t.run(async (ctx) => {
    const one = (await ctx.db.get('issues', first.id))!;
    const out = [one._id];
    for (let i = 2; i <= n; i++) {
      const { _id: _, _creationTime: __, ...rest } = one;
      out.push(await ctx.db.insert('issues', { ...rest, number: i, title: `Item ${i}`, rank: i * 1024, folderId: folders[i % folders.length] }));
    }
    return out;
  });
}
const startJob = async (w: Awaited<ReturnType<typeof world>>, args: Record<string, unknown>) => {
  const jobId = await w.owner.mutation(api.issueBulk.start, { workspaceId: w.ws, ...(args as { issueIds: Id<'issues'>[] }) });
  await w.t.finishAllScheduledFunctions(() => {});
  return jobId;
};

test('issues change in the background in pieces, and one Undo puts them all back but for what changed since', async ({ onTestFinished }) => {
  const pieceSize = vi.spyOn(bulk, 'bulkJobPieceSize').mockReturnValue(5);
  onTestFinished(() => { pieceSize.mockRestore(); });
  const w = await world();
  const parent = await w.file('Parent');
  const ids = await many(w, 12);
  // A parent closed with its sub-issues goes last, across the pieces.
  await w.owner.mutation(api.issues.update, { issueId: ids[11], parentId: parent.id });
  const jobId = await w.owner.mutation(api.issueBulk.start, { workspaceId: w.ws, issueIds: [parent.id, ...ids], status: 'done' });
  const pieces = await w.t.run((ctx) => ctx.db.query('issueBulkPieces').withIndex('by_jobId_and_index', (q) => q.eq('jobId', jobId)).take(10));
  expect(pieces.map((p) => p.issueIds.length)).toEqual([5, 5, 3]);
  expect(pieces[2].issueIds.at(-1)).toBe(parent.id);
  await w.t.finishAllScheduledFunctions(() => {});
  const job = (await w.owner.query(api.issueBulk.job, { workspaceId: w.ws, jobId }))!;
  expect(job).toMatchObject({ kind: 'update', total: 13, processed: 13, updated: 13, skipped: 0, finished: true });
  for (const id of [ids[0], ids[6], ids[11], parent.id]) expect((await w.issue(id)).issue.status).toBe('done');

  // Priya changes one in the middle piece, so Undo leaves it as she set it.
  await w.priya.mutation(api.issues.update, { issueId: ids[7], status: 'in_progress' });
  const undoId = await w.owner.mutation(api.issueBulk.undoJob, { workspaceId: w.ws, jobId });
  await w.t.finishAllScheduledFunctions(() => {});
  const undone = (await w.owner.query(api.issueBulk.job, { workspaceId: w.ws, jobId: undoId }))!;
  expect(undone).toMatchObject({ kind: 'undo', total: 13, updated: 12, kept: 1, finished: true });
  expect((await w.issue(ids[0])).issue.status).toBe('todo');
  expect((await w.issue(ids[11])).issue.status).toBe('todo');
  expect((await w.issue(ids[7])).issue.status).toBe('in_progress');
  await expect(w.owner.mutation(api.issueBulk.undoJob, { workspaceId: w.ws, jobId })).rejects.toThrow(/cannot be undone/);
  // Only the person who started a job sees it or undoes it.
  expect(await w.priya.query(api.issueBulk.job, { workspaceId: w.ws, jobId })).toBeNull();
});

test('a job spanning pieces tells each person once and starts one run per folder', async ({ onTestFinished }) => {
  const pieceSize = vi.spyOn(bulk, 'bulkJobPieceSize').mockReturnValue(5);
  onTestFinished(() => { pieceSize.mockRestore(); });
  const w = await world();
  const folderId = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Inner' });
  await w.owner.mutation(api.folders.setAccess, { folderId, members: [w.ids.lead, w.ids.priya] });
  const ids = await many(w, 12, [undefined, folderId]);

  const jobId = await startJob(w, { issueIds: ids, assigneeId: w.ids.priya, runs: 0 });
  expect((await w.owner.query(api.issueBulk.job, { workspaceId: w.ws, jobId }))!.updated).toBe(12);
  expect((await w.inbox(w.priya)).filter((i) => i.n.kind === 'assigned').map((i) => i.n.title)).toEqual(['12 issues']);

  // The count of runs is checked before anything changes: a job that went on could not take it back.
  await expect(w.owner.mutation(api.issueBulk.start, { workspaceId: w.ws, issueIds: ids, assigneeId: w.ids.lead, runs: 1 })).rejects.toThrow(/more runs/);
  expect((await w.issue(ids[0])).issue.assigneeId).toBe(w.ids.priya);

  await startJob(w, { issueIds: ids, assigneeId: w.ids.lead, runs: 2 });
  expect((await w.runsOf(w.ids.lead)).length).toBe(2);
  expect((await w.issue(ids[11])).issue.assigneeId).toBe(w.ids.lead);

  const started = await w.t.run(async (ctx) => ctx.db.query('issueBulkJobs').take(5));
  expect(started).toHaveLength(2);
});

test('an issue that cannot change is counted as skipped over every piece, and the rest go on', async () => {
  const w = await world();
  const ids = await many(w, 501);
  await w.t.run(async (ctx) => {
    await ctx.db.delete('issues', ids[3]);
    await ctx.db.delete('issues', ids[500]);
  });
  const jobId = await startJob(w, { issueIds: ids, priority: 1 });
  const pieces = await w.t.run((ctx) => ctx.db.query('issueBulkPieces').withIndex('by_jobId_and_index', (q) => q.eq('jobId', jobId)).take(3));
  expect(pieces.map((p) => p.issueIds.length)).toEqual([500, 1]);
  expect(await w.owner.query(api.issueBulk.job, { workspaceId: w.ws, jobId })).toMatchObject({ updated: 499, skipped: 2, finished: true });
}, 120_000);

test('a job refuses more than it can take, and nothing to change', async () => {
  const w = await world();
  const ids = await many(w, 2);
  await expect(w.owner.mutation(api.issueBulk.start, { workspaceId: w.ws, issueIds: ids })).rejects.toThrow(/what to change/);
  const fake = Array.from({ length: 5001 }, (_, i) => `${ids[0].slice(0, -4)}${String(i).padStart(4, '0')}`) as Id<'issues'>[];
  await expect(w.owner.mutation(api.issueBulk.start, { workspaceId: w.ws, issueIds: fake, status: 'done' })).rejects.toThrow(/at most 5000/);
});
