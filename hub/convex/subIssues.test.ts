// KOB-127: long work splits into sub-issues one level deep, and a "Done when" list is ticked item by item.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { checklistOf } from '../shared/checklist';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS Build' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Website' });
  // Priya can read the project's issues and nothing more.
  const perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: project, perms });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const agent = async (action: string, args: Record<string, unknown> = {}) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', action, args }),
    });
    const out = (await r.json()) as { result?: any; error?: { code: string; message: string } };
    if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.result;
  };
  const make = async (
    title: string,
    more: { parentId?: Id<'issues'>; description?: string; projectId?: Id<'projects'> } = {},
  ) => {
    const r = await owner.mutation(api.issues.create, { projectId: project, title, ...more });
    return { id: r.id, key: r.key };
  };
  const read = async (issueId: Id<'issues'>) => (await owner.query(api.issues.get, { issueId }))!;
  const said = async (issueId: Id<'issues'>) =>
    (await owner.query(api.issues.activity, { issueId, paginationOpts: { numItems: 50, cursor: null } })).page.map(
      (x) => x.entry.body,
    );
  return { t, owner, priya, ws, project, other, agent, make, read, said };
}

test('a parent counts its sub-issues as they move, and says when one joins or leaves', async () => {
  const w = await world();
  const parent = await w.make('Ship sub-issues');
  const a = await w.make('Server rules', { parentId: parent.id });
  const b = await w.make('Checklist on the page', { parentId: parent.id });
  expect((await w.read(parent.id)).issue.children).toEqual({ done: 0, total: 2 });
  expect((await w.read(a.id)).parent).toMatchObject({ key: parent.key, title: 'Ship sub-issues' });

  await w.owner.mutation(api.issues.update, { issueId: a.id, status: 'done' });
  expect((await w.read(parent.id)).issue.children).toEqual({ done: 1, total: 2 });
  // A canceled sub-issue is left out of the count, but still listed.
  await w.owner.mutation(api.issues.update, { issueId: b.id, status: 'canceled' });
  expect((await w.read(parent.id)).issue.children).toEqual({ done: 1, total: 1 });
  expect((await w.owner.query(api.issues.children, { issueId: parent.id })).map((c) => c.key)).toEqual([a.key, b.key]);

  await w.owner.mutation(api.issues.update, { issueId: b.id, parentId: null });
  expect((await w.read(parent.id)).issue.children).toEqual({ done: 1, total: 1 });
  expect(await w.said(parent.id)).toEqual(
    expect.arrayContaining([`added sub-issue ${a.key}`, `removed sub-issue ${b.key}`]),
  );
  expect(await w.said(b.id)).toContain(`took it out of ${parent.key}`);
  await w.owner.mutation(api.issues.update, { issueId: a.id, parentId: null });
  expect((await w.read(parent.id)).issue.children).toBeUndefined();
});

test('sub-issues go one level deep, inside one project', async () => {
  const w = await world();
  const parent = await w.make('Parent');
  const child = await w.make('Child', { parentId: parent.id });
  const loose = await w.make('Loose');
  await expect(w.make('Grandchild', { parentId: child.id })).rejects.toThrow(`${child.key} is a sub-issue itself`);
  await expect(w.owner.mutation(api.issues.update, { issueId: parent.id, parentId: loose.id })).rejects.toThrow(
    `${parent.key} has sub-issues of its own`,
  );
  await expect(w.owner.mutation(api.issues.update, { issueId: loose.id, parentId: loose.id })).rejects.toThrow(
    'its own sub-issue',
  );
  const elsewhere = await w.owner.mutation(api.issues.create, { projectId: w.other, title: 'On the website' });
  await expect(
    w.owner.mutation(api.issues.update, { issueId: elsewhere.id, parentId: parent.id }),
  ).rejects.toThrow('is in another project');
  // A person who can only read the issues cannot file under one.
  await expect(w.priya.mutation(api.issues.update, { issueId: loose.id, parentId: parent.id })).rejects.toThrow();
});

test('closing a parent with open sub-issues is refused unless asked for; closing them together works in bulk', async () => {
  const w = await world();
  const parent = await w.make('Parent');
  const a = await w.make('First', { parentId: parent.id });
  await w.make('Second', { parentId: parent.id });
  await expect(w.owner.mutation(api.issues.update, { issueId: parent.id, status: 'done' })).rejects.toThrow(
    `${parent.key} has 2 open sub-issues`,
  );
  await expect(w.agent('issue_update', { id: parent.key, status: 'done' })).rejects.toThrow('open sub-issues');
  await w.agent('issue_update', { id: parent.key, status: 'canceled', close_with_open_children: true });
  expect((await w.read(parent.id)).issue.status).toBe('canceled');

  const other = await w.make('Other parent');
  const c = await w.make('Third', { parentId: other.id });
  // The parent comes first in the list, and still closes: its sub-issue is closed before it.
  const r = await w.owner.mutation(api.issueBulk.update, {
    workspaceId: w.ws,
    issueIds: [other.id, c.id],
    status: 'done',
  });
  expect(r.skipped).toEqual([]);
  expect((await w.read(other.id)).issue).toMatchObject({ status: 'done', children: { done: 1, total: 1 } });
  expect((await w.read(a.id)).issue.status).toBe('todo');
});

test('moving to another project or deleting for good takes an issue out of its family', async () => {
  const w = await world();
  const parent = await w.make('Parent');
  const a = await w.make('Goes to the website', { parentId: parent.id });
  const b = await w.make('Stays', { parentId: parent.id });
  await w.owner.mutation(api.issueBulk.move, { issueIds: [a.id], projectId: w.other });
  expect((await w.read(a.id)).issue.parentId).toBeUndefined();
  expect((await w.read(parent.id)).issue.children).toEqual({ done: 0, total: 1 });
  expect(await w.said(parent.id)).toContain(`removed sub-issue ${a.key}: moved to Website`);

  await w.owner.mutation(api.deleteForever.remove, { target: { kind: 'issue', id: parent.id }, confirm: parent.key });
  expect((await w.read(b.id)).issue.parentId).toBeUndefined();
  expect(await w.said(b.id)).toContain(`is no longer a sub-issue of ${parent.key}: deleted for good`);
});

const DESCRIPTION = `Make long work visible.

**Done when:**
- A parent shows "3 of 7 done"
- Each \`Done when\` item can be ticked
  on its own
  - by a person or an agent

Notes after the list.`;

test('a "Done when" list is read from the description, nested items and wrapped lines too', () => {
  expect(checklistOf(DESCRIPTION)).toEqual([
    { text: 'A parent shows "3 of 7 done"', depth: 0 },
    { text: 'Each `Done when` item can be ticked on its own', depth: 0 },
    { text: 'by a person or an agent', depth: 1 },
  ]);
  expect(checklistOf('## Done when\n\n1. One\n2) Two\n- [x] Three')).toEqual([
    { text: 'One', depth: 0 },
    { text: 'Two', depth: 0 },
    { text: 'Three', depth: 0 },
  ]);
  expect(checklistOf('Nothing to tick here.\n- a bullet')).toEqual([]);
});

test('ticking keeps who, when and the proof; an edit keeps the ticks of the items it left alone', async () => {
  const w = await world();
  const issue = await w.make('Ship checklists', { description: DESCRIPTION });
  await w.owner.mutation(api.issues.check, {
    issueId: issue.id,
    index: 0,
    text: 'A parent shows "3 of 7 done"',
    done: true,
  });
  const ticked = await w.agent('issue_check', { id: issue.key, item: 3, ref: '#214' });
  expect(ticked.checklist).toMatchObject([
    { item: 1, done: true, by: 'Rohit' },
    { item: 2, done: false },
    { item: 3, done: true, by: 'claude-code@rog', ref: '#214' },
  ]);
  // By its words, in any case; false unticks it.
  await w.agent('issue_check', { id: issue.key, item: 'a parent shows "3 of 7 done"', done: false });
  expect((await w.agent('issue', { id: issue.key })).checklist[0].done).toBe(false);
  expect(await w.said(issue.id)).toEqual(
    expect.arrayContaining([
      'ticked “A parent shows "3 of 7 done"”',
      'ticked “by a person or an agent” (#214)',
      'unticked “A parent shows "3 of 7 done"”',
    ]),
  );

  // The list changed under a stale tick: refused, not the wrong item ticked.
  const { issue: doc } = await w.read(issue.id);
  await w.owner.mutation(api.issues.update, {
    issueId: issue.id,
    description: DESCRIPTION.replace('- A parent shows "3 of 7 done"\n', ''),
    descriptionRevision: doc.descriptionRevision ?? 0,
  });
  await expect(
    w.owner.mutation(api.issues.check, {
      issueId: issue.id,
      index: 0,
      text: 'A parent shows "3 of 7 done"',
      done: true,
    }),
  ).rejects.toThrow('changed since you read it');
  expect((await w.agent('issue', { id: issue.key })).checklist).toMatchObject([
    { item: 1, done: false },
    { item: 2, text: 'by a person or an agent', done: true, ref: '#214' },
  ]);
  await expect(w.agent('issue_check', { id: issue.key, item: 7 })).rejects.toThrow('No item 7');
  await expect(
    w.priya.mutation(api.issues.check, { issueId: issue.id, index: 0, text: 'x', done: true }),
  ).rejects.toThrow();
});

test('agents file sub-issues and read a parent with its sub-issues', async () => {
  const w = await world();
  const parent = await w.make('KOB-9 remaining work');
  const made = await w.agent('issue_add', {
    project: 'KRNL OS Build',
    parent: parent.key,
    issues: [{ title: 'Step 3' }, { title: 'Step 4' }],
  });
  await w.agent('issue_update', { id: made[0].key, status: 'done' });
  const read = await w.agent('issue', { id: parent.key });
  expect(read).toMatchObject({
    sub_issues_done: '1 of 2',
    sub_issues: [
      { key: made[0].key, status: 'done' },
      { key: made[1].key, status: 'todo' },
    ],
  });
  expect((await w.agent('issue', { id: made[1].key })).parent).toBe(parent.key);
  await w.agent('issue_update', { id: made[1].key, parent: null });
  expect((await w.agent('issue', { id: parent.key })).sub_issues_done).toBe('1 of 1');
});

async function withRestrictedFolder(w: Awaited<ReturnType<typeof world>>) {
  const perms = { chat: 'view', issues: 'edit', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, projectId: w.project, perms });
  const sam = await signIn(w.t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const folderId = await w.owner.mutation(api.folders.create, { projectId: w.project, name: 'Restricted' });
  await w.owner.mutation(api.folders.setAccess, { folderId, members: [] });
  return { sam, folderId };
}

test('leaving a parent takes edit access to it', async () => {
  const w = await world();
  const { sam, folderId } = await withRestrictedFolder(w);
  const hidden = await w.owner.mutation(api.issues.create, { projectId: w.project, folderId, title: 'Salary review' });
  const child = await w.make('Public part', { parentId: hidden.id });
  await expect(sam.mutation(api.issues.update, { issueId: child.id, parentId: null })).rejects.toThrow('No such parent issue');
  expect((await w.read(child.id)).issue.parentId).toBe(hidden.id);
  expect(await w.said(hidden.id)).not.toContain(`removed sub-issue ${child.key}`);
});

test('closing a parent hides keys and counts when an open sub-issue is hidden', async () => {
  const w = await world();
  const { sam, folderId } = await withRestrictedFolder(w);
  const parent = await w.make('Ship it');
  await w.make('Visible part', { parentId: parent.id });
  const secret = await w.owner.mutation(api.issues.create, { projectId: w.project, folderId, parentId: parent.id, title: 'Secret part' });
  const why = await sam.mutation(api.issues.update, { issueId: parent.id, status: 'done' }).then(() => 'closed', (e: Error) => e.message);
  expect(why).toContain(`${parent.key} has open sub-issues. Close them first, or confirm closing it with them open.`);
  expect(why).not.toContain(secret.key);
  // Someone who sees them all is told which, as before.
  await expect(w.owner.mutation(api.issues.update, { issueId: parent.id, status: 'done' })).rejects.toThrow(`${parent.key} has 2 open sub-issues`);
});
