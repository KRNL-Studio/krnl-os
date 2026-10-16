import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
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
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const keyOf = async (projectId: Id<'projects'>) => (await t.run((ctx) => ctx.db.get('projects', projectId)))!.key;
  return { t, owner, ws, vale, priya, priyaId, agent, keyOf };
}

test('new and renamed projects get a key no other project in the workspace has', async () => {
  const { owner, ws, keyOf } = await world();
  const atlas = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlas' });
  const atlantic = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlantic' });
  const third = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlantis' });
  const keys = [await keyOf(atlas), await keyOf(atlantic), await keyOf(third)];
  expect(keys[0]).toBe('ATL');
  expect(new Set(keys).size).toBe(3);
  await expect(owner.mutation(api.projects.update, { projectId: atlantic, key: 'atl' })).rejects.toThrow(
    /ATL is already the key of Atlas/,
  );
  await owner.mutation(api.projects.update, { projectId: atlantic, key: 'OCEAN' });
  expect(await keyOf(atlantic)).toBe('OCEAN');
  // Its own key is not a clash.
  await owner.mutation(api.projects.update, { projectId: atlas, key: 'ATL', name: 'Atlas hub' });
  // Another workspace may use the same key.
  const other = await owner.mutation(api.workspaces.create, { name: 'Other' });
  expect(await keyOf(await owner.mutation(api.projects.create, { workspaceId: other, name: 'Atlas' }))).toBe('ATL');
});

test('a key two projects already share never resolves to one of them silently', async () => {
  const { t, owner, ws, agent } = await world();
  const atlas = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlas' });
  const atlantic = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlantic' });
  await owner.mutation(api.issues.create, { projectId: atlas, title: 'In Atlas' });
  await owner.mutation(api.issues.create, { projectId: atlantic, title: 'In Atlantic' });
  // Data saved before keys were unique.
  await t.run((ctx) => ctx.db.patch('projects', atlantic, { key: 'ATL' }));
  await expect(agent('issue', { id: 'ATL-1' })).rejects.toThrow(
    /ATL is the key of more than one project: Atlas, Atlantic/,
  );
  await expect(agent('issues', { project: 'ATL' })).rejects.toThrow(/more than one project: Atlas, Atlantic/);
  // Names still resolve, and so do issue ids.
  expect((await agent('issues', { project: 'Atlantic' })).map((i: { title: string }) => i.title)).toEqual([
    'In Atlantic',
  ]);
});

test('Done and Canceled show their newest issues, with an honest count and more on request', async () => {
  const { t, owner, vale, priyaId } = await world();
  await t.run(async (ctx) => {
    const project = (await ctx.db.get('projects', vale))!;
    for (let n = 1; n <= 250; n++)
      await ctx.db.insert('issues', {
        workspaceId: project.workspaceId,
        projectId: vale,
        number: n,
        title: `Done ${n}`,
        status: 'done',
        priority: 0,
        creatorId: priyaId,
        labels: [],
        rank: n * 1024,
        completedAt: n,
      });
  });
  const first = (await owner.query(api.issues.list, { projectId: vale }))!;
  const done = first.rows.filter((r) => r.issue.status === 'done');
  expect(done).toHaveLength(200);
  expect(done[0].issue.title).toBe('Done 250');
  expect(done.at(-1)!.issue.title).toBe('Done 51');
  expect(first.columns.done).toEqual({ shown: 200, total: 250 });
  const more = (await owner.query(api.issues.list, { projectId: vale, closedLimit: 400 }))!;
  expect(more.rows.filter((r) => r.issue.status === 'done')).toHaveLength(250);
  expect(more.columns.done).toEqual({ shown: 250, total: 250 });
});

test('a description saved over someone else’s newer one is refused, and older versions are kept', async () => {
  const { owner, priya, vale } = await world();
  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Brief', description: 'First' });
  const opened = (await owner.query(api.issues.get, { issueId: i.id }))!.issue.descriptionRevision ?? 0;
  await priya.mutation(api.issues.update, {
    issueId: i.id,
    description: 'Priya’s version',
    descriptionRevision: opened,
  });
  await expect(
    owner.mutation(api.issues.update, { issueId: i.id, description: 'Rohit’s version', descriptionRevision: opened }),
  ).rejects.toThrow(/description changed/);
  const now = (await owner.query(api.issues.get, { issueId: i.id }))!.issue;
  expect(now.description).toBe('Priya’s version');
  await owner.mutation(api.issues.update, {
    issueId: i.id,
    description: 'Merged',
    descriptionRevision: now.descriptionRevision,
  });
  const history = await owner.query(api.issues.descriptionHistory, { issueId: i.id });
  expect(history.map((h) => [h.description, h.author?.name])).toEqual([
    ['Priya’s version', 'Priya'],
    ['First', 'Rohit'],
  ]);
});

test('an issue cannot be given to someone who cannot see it', async () => {
  const { t, owner, ws, vale } = await world();
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: other });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const guestId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Guest')!
    .member._id;
  await expect(
    owner.mutation(api.issues.create, { projectId: vale, title: 'Secret', assigneeId: guestId }),
  ).rejects.toThrow(/Guest cannot see issues in Vale/);
  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Secret' });
  await expect(owner.mutation(api.issues.update, { issueId: i.id, assigneeId: guestId })).rejects.toThrow(
    /Guest cannot see/,
  );
  // In a project they can see, it works.
  await owner.mutation(api.issues.create, { projectId: other, title: 'Theirs', assigneeId: guestId });
});

test('a mistyped project name is refused with the closest match, not created', async () => {
  const { owner, ws, agent } = await world();
  await expect(agent('issue_add', { project: 'Vael', title: 'Typo' })).rejects.toThrow(
    /No project \W+Vael\W+ Did you mean \W+Vale\W+ \(VAL\)/,
  );
  await expect(agent('issue_add', { project: 'VLA', title: 'Typo' })).rejects.toThrow(
    /Did you mean \W+Vale\W+ \(VAL\)/,
  );
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.projects.map((p) => p.project.name)).toEqual(['Vale']);
  expect(await agent('issue_add', { project: 'vale', title: 'Right' })).toEqual([
    { id: expect.any(String), key: 'VAL-1' },
  ]);
});

test('an agent cannot claim an issue from the person assigned to it without choosing to', async () => {
  const { owner, vale, priyaId, agent } = await world();
  const i = await owner.mutation(api.issues.create, { projectId: vale, title: 'Priya’s', assigneeId: priyaId });
  await expect(agent('issue_update', { id: i.key, claim: true })).rejects.toThrow(/assigned to Priya.*take_over/);
  expect((await owner.query(api.issues.get, { issueId: i.id }))!.assignee?.name).toBe('Priya');
  const taken = await agent('issue_update', { id: i.key, claim: true, take_over: true });
  expect(taken).toMatchObject({ assignee: 'codex@mac', status: 'in_progress' });
});

test('a drop beside a card shown under a filter does not take a hidden card’s rank', async () => {
  const { owner, vale } = await world();
  const a = await owner.mutation(api.issues.create, { projectId: vale, title: 'A' });
  const hidden = await owner.mutation(api.issues.create, { projectId: vale, title: 'Hidden' });
  const c = await owner.mutation(api.issues.create, { projectId: vale, title: 'C' });
  const d = await owner.mutation(api.issues.create, { projectId: vale, title: 'D' });
  // The filtered board shows A, C and D: C is dropped just below A, D just above A.
  await owner.mutation(api.issues.move, { issueId: c.id, status: 'todo', before: a.id });
  await owner.mutation(api.issues.move, { issueId: d.id, status: 'todo', after: hidden.id });
  const todo = (await owner.query(api.issues.list, { projectId: vale }))!.rows.filter((r) => r.issue.status === 'todo');
  expect(todo.map((r) => r.issue.title)).toEqual(['A', 'C', 'D', 'Hidden']);
  expect(new Set(todo.map((r) => r.issue.rank)).size).toBe(4);
});

test('labels that are too long or too many are refused, not cut', async () => {
  const { owner, vale, agent } = await world();
  const long = 'x'.repeat(31);
  await expect(owner.mutation(api.issues.create, { projectId: vale, title: 'L', labels: [long] })).rejects.toThrow(
    /at most 30 characters/,
  );
  const eleven = Array.from({ length: 11 }, (_, n) => `l${n}`);
  await expect(owner.mutation(api.issues.create, { projectId: vale, title: 'L', labels: eleven })).rejects.toThrow(
    /at most 10 labels/,
  );
  await expect(agent('issue_add', { project: 'Vale', title: 'L', labels: [long] })).rejects.toThrow(
    /at most 30 characters/,
  );
  const ok = await owner.mutation(api.issues.create, { projectId: vale, title: 'L', labels: ['x'.repeat(30)] });
  expect((await owner.query(api.issues.get, { issueId: ok.id }))!.issue.labels).toEqual(['x'.repeat(30)]);
});

test('project settings save the name, description and colour, and refuse a colour that is not one', async () => {
  const { t, owner, vale } = await world();
  await owner.mutation(api.projects.update, {
    projectId: vale,
    name: 'Vale hub',
    description: 'Résumé tools',
    color: '#0e7490',
  });
  expect(await t.run((ctx) => ctx.db.get('projects', vale))).toMatchObject({
    name: 'Vale hub',
    description: 'Résumé tools',
    color: '#0e7490',
    key: 'VAL',
  });
  await expect(
    owner.mutation(api.projects.update, { projectId: vale, color: 'red; background: url(x)' }),
  ).rejects.toThrow(/hex value/);
});
