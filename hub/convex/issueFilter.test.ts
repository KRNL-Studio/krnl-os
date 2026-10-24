// KOB-20: the issues list narrows on the server, because a project's Done and Canceled columns hold
// only their latest issues at first, and a filter run afterwards would miss the rest.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const make = async (
    title: string,
    over: {
      priority?: number;
      labels?: string[];
      status?: 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
    } = {},
  ) => (await owner.mutation(api.issues.create, { projectId: project, title, ...over })).id;
  return { t, owner, ws, project, priya, make };
}

const titles = (data: { rows: { issue: { title: string } }[] } | null) => data!.rows.map((r) => r.issue.title).sort();

test('"label seo, high priority, not done" finds the issues that are all three', async () => {
  const { owner, project, make } = await world();
  await make('Fix sitemap', { labels: ['seo'], priority: 2, status: 'todo' });
  await make('Rewrite titles', { labels: ['seo', 'content'], priority: 2, status: 'in_progress' });
  await make('Old redirects', { labels: ['seo'], priority: 2, status: 'done' });
  await make('Alt text', { labels: ['seo'], priority: 3, status: 'todo' });
  await make('Pricing page', { labels: ['content'], priority: 2, status: 'todo' });
  await make('Unlabelled', { priority: 2, status: 'todo' });

  const found = await owner.query(api.issues.list, {
    projectId: project,
    filter: { labels: ['seo'], priorities: [2], statuses: ['backlog', 'todo', 'in_progress', 'in_review'] },
  });
  expect(titles(found)).toEqual(['Fix sitemap', 'Rewrite titles']);
  expect((await owner.query(api.issues.list, { projectId: project }))!.rows).toHaveLength(6);
});

test('values within one filter are alternatives: any of several labels, priorities or statuses', async () => {
  const { owner, project, make } = await world();
  await make('A', { labels: ['seo'], priority: 1 });
  await make('B', { labels: ['design'], priority: 2 });
  await make('C', { labels: ['web'], priority: 3 });
  await make('D', { labels: ['seo', 'design'], priority: 4, status: 'done' });
  const list = (filter: Parameters<typeof owner.query<typeof api.issues.list>>[1]['filter']) =>
    owner.query(api.issues.list, { projectId: project, filter });
  expect(titles(await list({ labels: ['seo', 'design'] }))).toEqual(['A', 'B', 'D']);
  expect(titles(await list({ priorities: [1, 3] }))).toEqual(['A', 'C']);
  expect(titles(await list({ statuses: ['todo', 'done'] }))).toEqual(['A', 'B', 'C', 'D']);
  expect(titles(await list({ statuses: ['done'] }))).toEqual(['D']);
  expect(titles(await list({ labels: [], priorities: [], statuses: [] }))).toEqual(['A', 'B', 'C', 'D']);
});

test('a label is matched whatever its case in the request', async () => {
  const { owner, project, make } = await world();
  await make('A', { labels: ['SEO'] });
  expect(titles(await owner.query(api.issues.list, { projectId: project, filter: { labels: [' Seo '] } }))).toEqual([
    'A',
  ]);
});

test('the Done column filters before it counts and limits: a match older than the latest page is found', async () => {
  const { owner, project, make } = await world();
  // Oldest first. The two labelled seo are the oldest of seven closed issues.
  await make('Seo one', { labels: ['seo'], status: 'done' });
  await make('Seo two', { labels: ['seo'], status: 'done' });
  for (const n of [1, 2, 3, 4, 5]) await make(`Other ${n}`, { status: 'done' });

  const unfiltered = await owner.query(api.issues.list, { projectId: project, closedLimit: 3 });
  expect(unfiltered!.rows.map((r) => r.issue.title).sort()).toEqual(['Other 3', 'Other 4', 'Other 5']);
  expect(unfiltered!.columns.done).toMatchObject({ shown: 3, total: 7 });

  const seo = await owner.query(api.issues.list, { projectId: project, closedLimit: 3, filter: { labels: ['seo'] } });
  expect(titles(seo)).toEqual(['Seo one', 'Seo two']);
  expect(seo!.columns.done).toEqual({ shown: 2, total: 2 });
});

test('a status that is not asked for is not read, and its column says nothing was loaded', async () => {
  const { owner, project, make } = await world();
  await make('Open', { status: 'todo' });
  await make('Closed', { status: 'done' });
  const open = await owner.query(api.issues.list, {
    projectId: project,
    filter: { statuses: ['todo', 'in_progress'] },
  });
  expect(titles(open)).toEqual(['Open']);
  expect(open!.columns.done).toEqual({ shown: 0, total: 0 });
});

test('the labels to choose from are those in use, counted whichever filter is on', async () => {
  const { owner, project, make } = await world();
  await make('A', { labels: ['seo', 'web'] });
  await make('B', { labels: ['seo'] });
  await make('C', { labels: ['design'] });
  await make('D', { labels: ['seo'], status: 'done' });
  const all = await owner.query(api.issues.list, { projectId: project });
  expect(all!.labels).toEqual([
    { label: 'seo', count: 3 },
    { label: 'design', count: 1 },
    { label: 'web', count: 1 },
  ]);
  // Choosing a label leaves the others on offer.
  const seo = await owner.query(api.issues.list, { projectId: project, filter: { labels: ['seo'] } });
  expect(seo!.labels).toEqual(all!.labels);
  // Only the statuses that are read are counted.
  const open = await owner.query(api.issues.list, { projectId: project, filter: { statuses: ['todo'] } });
  expect(open!.labels).toEqual([
    { label: 'seo', count: 2 },
    { label: 'design', count: 1 },
    { label: 'web', count: 1 },
  ]);
});

test('labels on issues in a folder the caller cannot open are neither listed nor counted', async () => {
  const { t, owner, ws, project, priya, make } = await world();
  void t;
  const hr = await owner.mutation(api.folders.create, { projectId: project, name: 'HR' });
  const rohit = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Rohit')!
    .member._id;
  await owner.mutation(api.folders.setAccess, { folderId: hr, members: [rohit] });
  await owner.mutation(api.issues.create, {
    projectId: project,
    folderId: hr,
    title: 'Grievance',
    labels: ['secret-case'],
  });
  await make('Public', { labels: ['seo'] });

  const theirs = await priya.query(api.issues.list, { projectId: project });
  expect(titles(theirs)).toEqual(['Public']);
  expect(theirs!.labels).toEqual([{ label: 'seo', count: 1 }]);
  expect(
    (await priya.query(api.issues.list, { projectId: project, filter: { labels: ['secret-case'] } }))!.rows,
  ).toEqual([]);
  expect((await owner.query(api.issues.list, { projectId: project }))!.labels.map((l) => l.label)).toContain(
    'secret-case',
  );
});

test('an issue is updated when something is written on its activity, and not when it only changes place', async () => {
  const { owner, project, make } = await world();
  const a = await make('A', { status: 'todo' });
  const b = await make('B', { status: 'todo' });
  const read = async (id: typeof a) => (await owner.query(api.issues.get, { issueId: id }))!.issue;
  expect((await read(a)).updatedAt).toBeUndefined();

  await owner.mutation(api.issues.update, { issueId: a, priority: 2 });
  const edited = (await read(a)).updatedAt!;
  expect(edited).toBeGreaterThan(0);

  await new Promise((r) => setTimeout(r, 5));
  await owner.mutation(api.issues.comment, { issueId: a, body: 'Looks fine' });
  const commented = (await read(a)).updatedAt!;
  expect(commented).toBeGreaterThan(edited);

  await new Promise((r) => setTimeout(r, 5));
  await owner.mutation(api.issues.move, { issueId: b, status: 'todo', before: a });
  expect((await read(a)).updatedAt).toBe(commented);
  expect((await read(b)).updatedAt).toBeUndefined();
  // And it reaches the list, which sorts on it.
  const listed = await owner.query(api.issues.list, { projectId: project });
  expect(listed!.rows.find((r) => r.issue._id === a)!.issue.updatedAt).toBe(commented);
});
