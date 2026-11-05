// KOB-126: issues agents file wait in Triage for a person, audits file under one parent, likely duplicates are caught,
// and the board hides what waits while saying how much. All of that holds only once an owner or admin turns Triage on:
// a workspace starts with it off (KOB-174).
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { likeness, wordsOf } from './lib/duplicates';

const DAY = 24 * 60 * 60_000;

afterEach(() => vi.useRealTimers());

async function world({ triage = false } = {}) {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  if (triage) await owner.mutation(api.workspaces.setAgentTriage, { workspaceId: ws, on: true });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS Build' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const as =
    (agent: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action, args }),
      });
      const out = (await r.json()) as { result?: any; error?: { code: string; message: string } };
      if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`);
      return out.result;
    };
  const agent = as('claude-code@rog');
  const codex = as('codex@rog');
  const idOf = async (k: string) => (await agent('issue', { id: k })).id as Id<'issues'>;
  const read = async (issueId: Id<'issues'>) => (await owner.query(api.issues.get, { issueId }))!.issue;
  const said = async (issueId: Id<'issues'>) =>
    (await owner.query(api.issues.activity, { issueId, paginationOpts: { numItems: 50, cursor: null } })).page.map(
      (x) => x.entry.body,
    );
  const list = (statuses?: 'triage'[]) =>
    owner.query(api.issues.list, { projectId: project, ...(statuses ? { filter: { statuses } } : {}) });
  return { t, owner, ws, project, agent, codex, idOf, read, said, list };
}

test('an agent files into Triage unless it assigns the work or has started it; people file where they choose', async () => {
  const w = await world({ triage: true });
  const [finding] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  expect(finding.status).toBe('triage');
  const [handed] = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    title: 'Write the release notes',
    assignee: 'owner',
  });
  const [started] = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    title: 'Fix the importer',
    status: 'in_progress',
  });
  const person = await w.owner.mutation(api.issues.create, {
    projectId: w.project,
    title: 'Plan the launch',
    status: 'backlog',
  });
  expect((await w.read(await w.idOf(handed.key))).status).toBe('todo');
  expect((await w.read(await w.idOf(started.key))).status).toBe('in_progress');
  expect((await w.read(person.id)).status).toBe('backlog');
  // Splitting accepted work: a sub-issue of an issue past Triage does not wait.
  const [step] = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    title: 'Step three of the launch',
    parent: person.key,
  });
  expect((await w.read(await w.idOf(step.key))).status).toBe('todo');
});

test('the list leaves Triage out and counts it, and shows it when asked for by name', async () => {
  const w = await world({ triage: true });
  await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Comments on board cards' });
  await w.owner.mutation(api.issues.create, { projectId: w.project, title: 'Plan the launch' });
  const all = (await w.list())!;
  expect(all.rows.map((r) => r.issue.title)).toEqual(['Plan the launch']);
  expect(all.triage).toBe(2);
  const waiting = (await w.list(['triage']))!;
  expect(waiting.rows.map((r) => r.issue.status)).toEqual(['triage', 'triage']);
});

test('only a person accepts a finding; the agent that filed it may start it, others may not', async () => {
  const w = await world({ triage: true });
  const [a] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  const [b] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Comments on board cards' });
  await expect(w.agent('issue_update', { id: a.key, status: 'todo' })).rejects.toThrow(
    `${a.key} is waiting for triage`,
  );
  await expect(w.codex('issue_update', { id: a.key, claim: true })).rejects.toThrow('is waiting for triage');
  // The filer works on its own finding.
  await w.agent('issue_update', { id: b.key, claim: true });
  expect((await w.read(await w.idOf(b.key))).status).toBe('in_progress');

  const id = await w.idOf(a.key);
  await w.owner.mutation(api.issues.triage, { issueId: id, decision: 'accept', status: 'backlog' });
  expect((await w.read(id)).status).toBe('backlog');
  expect(await w.said(id)).toContain('accepted it into Backlog');
  await expect(w.owner.mutation(api.issues.triage, { issueId: id, decision: 'accept' })).rejects.toThrow(
    'is not waiting for triage',
  );
});

test('a workspace starts with Triage off: an agent files where it asks and moves anything out of Triage, alone and in bulk', async () => {
  const w = await world();
  expect((await w.owner.query(api.workspaces.get, { workspaceId: w.ws }))!.workspace.agentTriage).toBeUndefined();
  const [filed] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Export is slow' });
  expect(filed.status).toBeUndefined();
  expect((await w.read(await w.idOf(filed.key))).status).toBe('todo');

  // What already waits in Triage (filed there before, or by name) is any agent's to move, to any status.
  const waiting = async (title: string) =>
    (await w.agent('issue_add', { project: 'KRNL OS Build', title, status: 'triage' }))[0].key as string;
  const moves = [
    ['Templates gallery', 'backlog'],
    ['Presence cursors', 'todo'],
    ['Export to PDF', 'in_progress'],
    ['Snap to grid', 'in_review'],
    ['Keyboard zoom', 'done'],
    ['Dark theme for boards', 'canceled'],
  ] as const;
  for (const [title, status] of moves) {
    const key = await waiting(title);
    await w.codex('issue_update', { id: key, status, comment: 'Moved on Rohit’s word' });
    expect((await w.read(await w.idOf(key))).status).toBe(status);
  }
  const claimed = await waiting('Board minimap is missing');
  await w.codex('issue_update', { id: claimed, claim: true });
  expect((await w.read(await w.idOf(claimed))).status).toBe('in_progress');

  const many = [await waiting('Comments on board cards'), await waiting('Search misses titles'), await waiting('Undo for deletes')];
  const r = await w.codex('issue_update', { ids: many, status: 'in_progress', comment: 'Accepted from triage' });
  expect(r.updated).toEqual(many);
  expect(r.skipped).toEqual([]);
  for (const key of many) expect((await w.read(await w.idOf(key))).status).toBe('in_progress');
});

test('with Triage on, no agent moves another’s finding out of it, alone or in bulk, and the refusal is as before', async () => {
  const w = await world({ triage: true });
  const [a] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  const [b] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Comments on board cards' });
  expect([a.status, b.status]).toEqual(['triage', 'triage']);
  await expect(w.codex('issue_update', { id: a.key, status: 'canceled' })).rejects.toThrow(
    `conflict: ${a.key} is waiting for triage: a person accepts it, closes it as a duplicate or declines it first. To file work you will do yourself, assign it to yourself as you file it.`,
  );
  await expect(w.codex('issue_update', { id: a.key, status: 'todo' })).rejects.toThrow(
    new RegExp(`${a.key} is waiting for triage: a person accepts it, closes it as a duplicate or declines it first\\.$`),
  );
  const r = await w.codex('issue_update', { ids: [a.key, b.key], status: 'in_progress' });
  expect(r.updated).toEqual([]);
  expect(r.skipped.map((s: { issue: string; reason: string }) => [s.issue, s.reason.includes('is waiting for triage')])).toEqual([
    [a.key, true],
    [b.key, true],
  ]);
  expect((await w.read(await w.idOf(a.key))).status).toBe('triage');
  expect((await w.read(await w.idOf(b.key))).status).toBe('triage');
});

test('with Triage turned off an agent takes what already waits; on again, findings wait again', async () => {
  const w = await world({ triage: true });
  const off = (on: boolean) => w.owner.mutation(api.workspaces.setAgentTriage, { workspaceId: w.ws, on });
  const [before] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  const [other] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Comments on board cards' });

  await off(false);
  const [filed] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Export is slow' });
  expect(filed.status).toBeUndefined();
  expect((await w.read(await w.idOf(filed.key))).status).toBe('todo');
  const [child] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Export times out', parent: before.key });
  expect((await w.read(await w.idOf(child.key))).status).toBe('todo');

  await w.codex('issue_update', { id: before.key, claim: true });
  expect((await w.read(await w.idOf(before.key))).status).toBe('in_progress');
  await w.codex('issue_update', { id: other.key, status: 'backlog' });
  expect((await w.read(await w.idOf(other.key))).status).toBe('backlog');

  await off(true);
  const [again] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Search misses titles' });
  expect(again.status).toBe('triage');
  await expect(w.codex('issue_update', { id: again.key, claim: true })).rejects.toThrow('is waiting for triage');
});

test('only an owner or admin turns Triage on or off', async () => {
  const w = await world();
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  await expect(sam.mutation(api.workspaces.setAgentTriage, { workspaceId: w.ws, on: true })).rejects.toThrow(
    'Only an owner or admin can change Triage',
  );
  expect((await w.owner.query(api.workspaces.get, { workspaceId: w.ws }))!.workspace.agentTriage).toBeUndefined();
  await w.owner.mutation(api.workspaces.setAgentTriage, { workspaceId: w.ws, on: true });
  await expect(sam.mutation(api.workspaces.setAgentTriage, { workspaceId: w.ws, on: false })).rejects.toThrow(
    'Only an owner or admin can change Triage',
  );
  expect((await w.owner.query(api.workspaces.get, { workspaceId: w.ws }))!.workspace.agentTriage).toBe(true);
});

test('declining needs a reason; closing as a duplicate links both issues', async () => {
  const w = await world({ triage: true });
  const original = await w.owner.mutation(api.issues.create, {
    projectId: w.project,
    title: 'Minimap for large boards',
  });
  const [a] = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    title: 'A minimap in the corner',
    not_duplicate: true,
  });
  const [b] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Templates for new boards' });
  const aId = await w.idOf(a.key);
  const bId = await w.idOf(b.key);
  await expect(w.owner.mutation(api.issues.triage, { issueId: bId, decision: 'decline', reason: ' ' })).rejects.toThrow(
    'Say why',
  );
  await w.owner.mutation(api.issues.triage, { issueId: bId, decision: 'decline', reason: 'Not this quarter' });
  expect((await w.read(bId)).status).toBe('canceled');
  expect(await w.said(bId)).toContain('declined it: Not this quarter');

  await w.owner.mutation(api.issues.triage, { issueId: aId, decision: 'duplicate', duplicateOf: original.id });
  expect(await w.read(aId)).toMatchObject({ status: 'canceled', duplicateOf: original.id });
  expect(await w.said(aId)).toContain(`closed it as a duplicate of ${original.key}`);
  expect(await w.said(original.id)).toContain(`closed ${a.key} as a duplicate of this`);
});

test('more than five findings at once go under one parent, which is accepted or declined with them', async () => {
  const w = await world({ triage: true });
  const titles = [
    'Minimap',
    'Templates gallery',
    'Comment threads',
    'Presence cursors',
    'Export to PDF',
    'Snap to grid',
  ];
  const made = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    source: 'Boards audit',
    issues: titles.map((title) => ({ title })),
  });
  expect(made).toHaveLength(6);
  const parentKey = made[0].parent;
  expect(made.every((m: { parent: string; status: string }) => m.parent === parentKey && m.status === 'triage')).toBe(
    true,
  );
  const parentId = await w.idOf(parentKey);
  expect(await w.read(parentId)).toMatchObject({
    title: 'Boards audit: findings',
    status: 'triage',
    children: { done: 0, total: 6 },
  });
  // The parent stands for its findings until it is triaged.
  const waiting = (await w.list(['triage']))!;
  expect(waiting.rows.map((r) => r.key)).toEqual([parentKey]);
  expect((await w.list())!.triage).toBe(1);

  // Five or fewer stay as they are.
  const few = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    issues: [{ title: 'Undo for deletes' }, { title: 'Keyboard zoom' }],
  });
  expect(few.every((m: { parent?: string }) => !m.parent)).toBe(true);

  // Decline one finding on its own, then accept the rest with the parent.
  const lone = await w.idOf(made[5].key);
  await w.owner.mutation(api.issues.triage, { issueId: lone, decision: 'decline', reason: 'The grid snaps already' });
  await w.owner.mutation(api.issues.triage, { issueId: parentId, decision: 'accept' });
  expect((await w.read(parentId)).status).toBe('todo');
  expect((await w.read(await w.idOf(made[0].key))).status).toBe('todo');
  expect(await w.said(await w.idOf(made[0].key))).toContain(`accepted it into Todo with ${parentKey}`);
  expect((await w.read(lone)).status).toBe('canceled');
});

test('a title like an open issue is refused, naming it, unless the agent says it is not a duplicate', async () => {
  expect(likeness(wordsOf('Board minimap is missing'), wordsOf('Add a minimap to boards'))).toBeGreaterThanOrEqual(0.6);
  expect(likeness(wordsOf('Fix the board export'), wordsOf('Fix the doc export'))).toBeLessThan(0.6);
  expect(likeness(wordsOf('Step 3'), wordsOf('Step 4'))).toBeLessThan(0.6);
  const w = await world({ triage: true });
  const open = await w.owner.mutation(api.issues.create, { projectId: w.project, title: 'Add a minimap to boards' });
  await expect(w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' })).rejects.toThrow(
    `looks like ${open.key} "Add a minimap to boards"`,
  );
  const [filed] = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    title: 'Board minimap is missing',
    not_duplicate: true,
  });
  expect(await w.said(await w.idOf(filed.key))).toContain(`filed it although it looks like ${open.key}`);
  // Twice in one call is caught too, and the call files nothing.
  await expect(
    w.agent('issue_add', {
      project: 'KRNL OS Build',
      issues: [{ title: 'Presence cursors on boards' }, { title: 'Boards presence cursors' }],
    }),
  ).rejects.toThrow('issues[1]: "Boards presence cursors" looks like');
  expect((await w.list(['triage']))!.rows.some((r) => r.issue.title === 'Presence cursors on boards')).toBe(false);
});

test('the daily digest names findings waiting in Triage for more than two days', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const w = await world({ triage: true });
  const [old] = await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Board minimap is missing' });
  vi.setSystemTime(Date.now() + 2 * DAY);
  await w.agent('issue_add', { project: 'KRNL OS Build', title: 'Comments on board cards' });
  vi.setSystemTime(Date.now() + DAY + 60 * 60_000);
  await w.t.mutation(internal.issueAging.digest, {});
  const items = (await w.owner.query(api.inbox.list, { workspaceId: w.ws, done: false })).filter(
    (i) => i.n.kind === 'stale',
  );
  expect(items.map((i) => [i.n.title, i.n.preview])).toEqual([
    ['KRNL OS Build: 1 issue has waited too long', `${old.key} waiting for triage for 3 days`],
  ]);
});
