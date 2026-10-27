import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

// KOB-54: the importer set `key: projectKey(name)` itself, so two imported projects whose names read
// alike (Kite Studio, Kestrel Systems: both KS) shared a key, and KS-12 named two issues.
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>;
  const keys = async () =>
    (await t.run((ctx) => ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', ws)).take(100)))
      .map((p) => p.key)
      .sort();
  return { t, owner, ws, agent, keys };
}

test('importing projects whose names share a key gives each its own key', async () => {
  const { t, ws, keys } = await world();
  const imported = await t.mutation(internal.importer.workspaceLog, {
    workspaceId: ws,
    projects: [
      { id: 'a', name: 'Kite Studio', status: 'active' },
      { id: 'b', name: 'Kestrel Systems', status: 'active', notes: 'second' },
      { id: 'c', name: 'Kilo Sales', status: 'paused' },
    ],
    tasks: [{ id: 't1', title: 'Loose task', status: 'todo', created: 1 }],
    messages: [],
    looseTasksProject: 'Kitchen Supplies',
  });
  expect(imported.projects).toBe(4);
  const all = await keys();
  // The workspace's own first project is not among them: four imports, four different keys.
  expect(new Set(all).size).toBe(all.length);
  expect(all.filter((k) => k.startsWith('K'))).toHaveLength(4);
  expect(all).toContain('KS');
});

test('a board imported into a new project gets a free key too', async () => {
  const { t, ws, owner, keys } = await world();
  await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Kite Studio' });
  const first = await t.mutation(internal.importer.board, {
    workspaceId: ws,
    project: 'Kestrel Systems',
    name: 'Roadmap',
    board: JSON.stringify({ theme: 'paper' }),
  });
  expect(first.created).toBe(true);
  const all = await keys();
  expect(new Set(all).size).toBe(all.length);
  expect(all.filter((k) => k.startsWith('KS'))).toHaveLength(2);
});

test('projects made by people, agents and imports in any order never share a key', async () => {
  const { t, ws, owner, agent, keys } = await world();
  const names = ['Atlas', 'Atlantic', 'Atlantis', 'Atlas North', 'Atlas Nine', 'Atlas Nile'];
  for (const [i, name] of names.entries()) {
    if (i % 3 === 0) await owner.mutation(api.projects.create, { workspaceId: ws, name });
    else if (i % 3 === 1) await agent('project_add', { name });
    else
      await t.mutation(internal.importer.workspaceLog, {
        workspaceId: ws,
        projects: [{ id: String(i), name, status: 'active' }],
        tasks: [],
        messages: [],
        looseTasksProject: 'Loose',
      });
  }
  const all = await keys();
  expect(all.length).toBeGreaterThanOrEqual(names.length);
  expect(new Set(all).size).toBe(all.length);
});

test('a key two projects already share is refused on lookup, naming both, never read as one of them', async () => {
  const { t, ws, owner, agent } = await world();
  const first = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Kite Studio' });
  const second = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Kestrel Systems' });
  await owner.mutation(api.issues.create, { projectId: first, title: 'In Kite' });
  await owner.mutation(api.issues.create, { projectId: second, title: 'In Kestrel' });
  // What production holds: two projects keyed KS, made before keys were unique.
  await t.run((ctx) => ctx.db.patch('projects', second as Id<'projects'>, { key: 'KS' }));
  await expect(agent('issue', { id: 'KS-1' })).rejects.toThrow(
    /KS is the key of more than one project: Kite Studio, Kestrel Systems\. Use the issue's id/,
  );
  // The issue's own id still works.
  const kite = await t.run((ctx) => ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', first).eq('number', 1)).unique());
  expect((await agent('issue', { id: kite!._id })).title).toBe('In Kite');
});

// KOB-123: a key a project used to have stays that project's, so an old issue key never names another project's issue.
test('an old key still names its project’s issues, and no other project can take it until that project is gone', async () => {
  const { t, owner, ws, agent } = await world();
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const ops = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ops' });
  await owner.mutation(api.projects.update, { projectId: vale, key: 'VAL' });
  await owner.mutation(api.issues.create, { projectId: vale, title: 'Written about as VAL-1' });
  const moving = await owner.mutation(api.issues.create, { projectId: vale, title: 'Moves to Ops as VAL-2' });
  await owner.mutation(api.issueBulk.move, { issueIds: [moving.id], projectId: ops });
  await owner.mutation(api.projects.update, { projectId: vale, key: 'VLE' });

  // VAL-1 still finds Vale's issue, by its new key too, and the moved issue's old key still finds it.
  expect(await agent('issue', { id: 'VAL-1' })).toMatchObject({ key: 'VLE-1', title: 'Written about as VAL-1' });
  expect(await agent('issue', { id: 'VLE-1' })).toMatchObject({ key: 'VLE-1' });
  expect(await agent('issue', { id: 'VAL-2' })).toMatchObject({ key: 'OPS-1', title: 'Moves to Ops as VAL-2' });

  // Nobody else can take VAL, by hand or by a new project's name; the refusal says whose it was.
  await expect(owner.mutation(api.projects.update, { projectId: ops, key: 'val' })).rejects.toThrow(
    'VAL was the key of Vale, and its old issue keys still name its issues. Pick another key.',
  );
  const valerie = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Valerie' });
  const keyOf = async (id: Id<'projects'>) => (await t.run((ctx) => ctx.db.get('projects', id)))!.key;
  expect(await keyOf(valerie)).not.toBe('VAL');
  expect(await agent('issue', { id: 'VAL-1' })).toMatchObject({ key: 'VLE-1' });

  // Vale may take its old key back; then VLE is the one kept for it.
  await owner.mutation(api.projects.update, { projectId: vale, key: 'VAL' });
  expect(await agent('issue', { id: 'VLE-1' })).toMatchObject({ key: 'VAL-1' });
  await expect(owner.mutation(api.projects.update, { projectId: ops, key: 'VLE' })).rejects.toThrow(/VLE was the key of Vale/);
  const kept = await t.run((ctx) => ctx.db.query('retiredKeys').withIndex('by_projectId_and_key', (q) => q.eq('projectId', vale)).take(10));
  expect(kept.map((r) => r.key)).toEqual(['VLE']);

  // Deleting Vale for good frees both its keys.
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' });
  await t.finishAllScheduledFunctions(() => {});
  expect(await t.run((ctx) => ctx.db.query('retiredKeys').take(10))).toEqual([]);
  await owner.mutation(api.projects.update, { projectId: ops, key: 'VLE' });
  await owner.mutation(api.projects.update, { projectId: valerie, key: 'VAL' });
});

test('a pull request naming an issue by its project’s old key links and finishes that issue', async () => {
  const { t, owner, ws } = await world();
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  await owner.mutation(api.projects.update, { projectId: vale, key: 'VAL' });
  const issue = await owner.mutation(api.issues.create, { projectId: vale, title: 'Fix the export' });
  const rohit = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Rohit')!.member._id;
  await t.run((ctx) =>
    ctx.db.insert('githubRepos', {
      workspaceId: ws,
      projectId: vale,
      installationId: 77,
      repoId: 501,
      fullName: 'acme/app',
      defaultBranch: 'main',
      private: true,
      automation: true,
      addedBy: rohit,
    }),
  );
  await owner.mutation(api.projects.update, { projectId: vale, key: 'VLE' });
  const pull = {
    kind: 'pull' as const,
    installationId: 77,
    repo: { id: 501, fullName: 'acme/app', defaultBranch: 'main', private: true },
    action: 'opened',
    number: 9,
    title: 'VAL-1: fix the export',
    body: '',
    url: 'https://github.com/acme/app/pull/9',
    author: 'test',
    branch: 'val-1-fix-export',
    headSha: 'abc',
    state: 'open' as const,
    at: Date.now(),
  };
  await t.mutation(internal.github.ingest, { delivery: 'open', event: pull });
  expect(await owner.query(api.github.issueLinks, { issueId: issue.id })).toMatchObject([{ state: 'open' }]);
  await t.mutation(internal.github.ingest, { delivery: 'merge', event: { ...pull, action: 'closed', state: 'merged' as const, mergedAt: Date.now() } });
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.status).toBe('done');
});
