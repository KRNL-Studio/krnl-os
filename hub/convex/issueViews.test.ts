// KOB-20: saved views of the issues list. Each is private to the person who made it: another member
// of the same workspace, a guest and someone from outside can neither read nor change it.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { EMPTY_VIEW, NOT_DONE, type IssueView } from '../shared/issueView';
import { VIEWS_MAX } from './issueViews';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const outsider = await signIn(t, 'Mallory');
  await outsider.mutation(api.workspaces.create, { name: 'Elsewhere' });
  return { t, owner, ws, res, other, priya, outsider };
}

const seoHigh: IssueView = {
  ...EMPTY_VIEW,
  labels: ['seo'],
  priorities: [2],
  statuses: [...NOT_DONE],
  sort: { by: 'priority', dir: 'desc' },
};
const asView = (v: Partial<IssueView>): IssueView => ({ ...EMPTY_VIEW, ...v });
const refused = async (call: Promise<unknown>) =>
  (
    await call.then(
      () => null,
      (e: { data?: { code?: string } }) => e,
    )
  )?.data?.code;

test('a saved view comes back as it was saved, after a reload', async () => {
  const { owner, res } = await world();
  const { id, replaced } = await owner.mutation(api.issueViews.save, {
    projectId: res,
    name: 'SEO, high, open',
    view: seoHigh,
  });
  expect(replaced).toBe(false);
  expect(await owner.query(api.issueViews.list, { projectId: res })).toEqual([
    { _id: id, name: 'SEO, high, open', view: seoHigh },
  ]);
});

test('a view is stored in its one plain form, whatever was sent', async () => {
  const { owner, res } = await world();
  await owner.mutation(api.issueViews.save, {
    projectId: res,
    name: '  Mixed   case ',
    view: asView({ labels: ['SEO', 'design', 'seo'], priorities: [4, 2, 2, 9], statuses: ['done', 'todo'] }),
  });
  const [view] = await owner.query(api.issueViews.list, { projectId: res });
  expect(view.name).toBe('Mixed case');
  expect(view.view).toEqual(asView({ labels: ['design', 'seo'], priorities: [2, 4], statuses: ['todo', 'done'] }));
});

test('views are listed by name, and belong to one project', async () => {
  const { owner, res, other } = await world();
  for (const name of ['Zeta', 'alpha', 'Beta 10', 'Beta 2'])
    await owner.mutation(api.issueViews.save, { projectId: res, name, view: seoHigh });
  expect((await owner.query(api.issueViews.list, { projectId: res })).map((v) => v.name)).toEqual([
    'alpha',
    'Beta 2',
    'Beta 10',
    'Zeta',
  ]);
  expect(await owner.query(api.issueViews.list, { projectId: other })).toEqual([]);
});

test('saving under a name already used replaces that view and keeps its place', async () => {
  const { owner, res } = await world();
  const first = await owner.mutation(api.issueViews.save, { projectId: res, name: 'Mine', view: seoHigh });
  const again = await owner.mutation(api.issueViews.save, {
    projectId: res,
    name: 'MINE',
    view: asView({ pins: true }),
  });
  expect(again).toEqual({ id: first.id, replaced: true });
  const views = await owner.query(api.issueViews.list, { projectId: res });
  expect(views).toEqual([{ _id: first.id, name: 'MINE', view: asView({ pins: true }) }]);
});

test('a view needs a name and something to save', async () => {
  const { owner, res } = await world();
  expect(await refused(owner.mutation(api.issueViews.save, { projectId: res, name: '   ', view: seoHigh }))).toBe(
    'bad_request',
  );
  expect(
    await refused(owner.mutation(api.issueViews.save, { projectId: res, name: 'x'.repeat(61), view: seoHigh })),
  ).toBe('bad_request');
  expect(
    await refused(owner.mutation(api.issueViews.save, { projectId: res, name: 'Nothing', view: EMPTY_VIEW })),
  ).toBe('bad_request');
  // A sort alone is enough.
  await owner.mutation(api.issueViews.save, {
    projectId: res,
    name: 'By title',
    view: asView({ sort: { by: 'title', dir: 'asc' } }),
  });
  expect(await owner.query(api.issueViews.list, { projectId: res })).toHaveLength(1);
});

test('one person keeps at most 50 views in a project, and deleting one makes room', async () => {
  const { owner, res } = await world();
  expect(VIEWS_MAX).toBe(50);
  for (let n = 0; n < VIEWS_MAX; n++)
    await owner.mutation(api.issueViews.save, {
      projectId: res,
      name: `View ${n}`,
      view: asView({ labels: [`l${n}`] }),
    });
  expect(
    await refused(owner.mutation(api.issueViews.save, { projectId: res, name: 'One too many', view: seoHigh })),
  ).toBe('bad_request');
  // Replacing one by name is still allowed.
  expect((await owner.mutation(api.issueViews.save, { projectId: res, name: 'View 3', view: seoHigh })).replaced).toBe(
    true,
  );
  const [first] = await owner.query(api.issueViews.list, { projectId: res });
  await owner.mutation(api.issueViews.remove, { viewId: first._id });
  await owner.mutation(api.issueViews.save, { projectId: res, name: 'One too many', view: seoHigh });
  expect(await owner.query(api.issueViews.list, { projectId: res })).toHaveLength(VIEWS_MAX);
}, 60_000);

test('a view can be renamed, but not to a name another of mine has', async () => {
  const { owner, res } = await world();
  const a = await owner.mutation(api.issueViews.save, { projectId: res, name: 'First', view: seoHigh });
  await owner.mutation(api.issueViews.save, { projectId: res, name: 'Second', view: seoHigh });
  await owner.mutation(api.issueViews.rename, { viewId: a.id, name: '  Renamed ' });
  expect((await owner.query(api.issueViews.list, { projectId: res })).map((v) => v.name)).toEqual([
    'Renamed',
    'Second',
  ]);
  expect(await refused(owner.mutation(api.issueViews.rename, { viewId: a.id, name: 'second' }))).toBe('conflict');
  expect(await refused(owner.mutation(api.issueViews.rename, { viewId: a.id, name: ' ' }))).toBe('bad_request');
  // Its own name, in another case, is fine.
  await owner.mutation(api.issueViews.rename, { viewId: a.id, name: 'RENAMED' });
  expect((await owner.query(api.issueViews.list, { projectId: res })).map((v) => v.name)).toEqual([
    'RENAMED',
    'Second',
  ]);
});

test('a view can be deleted', async () => {
  const { owner, res } = await world();
  const a = await owner.mutation(api.issueViews.save, { projectId: res, name: 'Gone soon', view: seoHigh });
  await owner.mutation(api.issueViews.remove, { viewId: a.id });
  expect(await owner.query(api.issueViews.list, { projectId: res })).toEqual([]);
  expect(await refused(owner.mutation(api.issueViews.remove, { viewId: a.id }))).toBe('not_found');
});

test("another member of the workspace cannot read, rename or delete someone's view", async () => {
  const { owner, res, priya } = await world();
  const mine = await owner.mutation(api.issueViews.save, { projectId: res, name: 'Private', view: seoHigh });

  expect(await priya.query(api.issueViews.list, { projectId: res })).toEqual([]);
  expect(await refused(priya.mutation(api.issueViews.rename, { viewId: mine.id, name: 'Mine now' }))).toBe('forbidden');
  expect(await refused(priya.mutation(api.issueViews.remove, { viewId: mine.id }))).toBe('forbidden');
  // Saving under the same name makes her own view; it does not touch his.
  const hers = await priya.mutation(api.issueViews.save, {
    projectId: res,
    name: 'Private',
    view: asView({ pins: true }),
  });
  expect(hers.replaced).toBe(false);
  expect(hers.id).not.toBe(mine.id);

  expect(await owner.query(api.issueViews.list, { projectId: res })).toEqual([
    { _id: mine.id, name: 'Private', view: seoHigh },
  ]);
  expect(await priya.query(api.issueViews.list, { projectId: res })).toEqual([
    { _id: hers.id, name: 'Private', view: asView({ pins: true }) },
  ]);
});

test("even an admin or the workspace owner cannot see a member's views", async () => {
  const { owner, res, priya } = await world();
  await priya.mutation(api.issueViews.save, { projectId: res, name: 'Priya only', view: seoHigh });
  expect(await owner.query(api.issueViews.list, { projectId: res })).toEqual([]);
  const [hers] = await priya.query(api.issueViews.list, { projectId: res });
  expect(await refused(owner.mutation(api.issueViews.remove, { viewId: hers._id }))).toBe('forbidden');
  expect(await refused(owner.mutation(api.issueViews.rename, { viewId: hers._id, name: 'Taken' }))).toBe('forbidden');
});

test('someone from another workspace can do nothing with a project or its views', async () => {
  const { owner, res, outsider } = await world();
  const mine = await owner.mutation(api.issueViews.save, { projectId: res, name: 'Private', view: seoHigh });
  expect(await outsider.query(api.issueViews.list, { projectId: res })).toEqual([]);
  expect(await refused(outsider.mutation(api.issueViews.save, { projectId: res, name: 'Sneaky', view: seoHigh }))).toBe(
    'forbidden',
  );
  expect(await refused(outsider.mutation(api.issueViews.rename, { viewId: mine.id, name: 'Sneaky' }))).toBe(
    'forbidden',
  );
  expect(await refused(outsider.mutation(api.issueViews.remove, { viewId: mine.id }))).toBe('forbidden');
  expect(await owner.query(api.issueViews.list, { projectId: res })).toEqual([
    { _id: mine.id, name: 'Private', view: seoHigh },
  ]);
});

test('someone signed out can do nothing with them either', async () => {
  const { t, owner, res } = await world();
  const mine = await owner.mutation(api.issueViews.save, { projectId: res, name: 'Private', view: seoHigh });
  expect(await t.query(api.issueViews.list, { projectId: res })).toEqual([]);
  expect(await refused(t.mutation(api.issueViews.save, { projectId: res, name: 'Sneaky', view: seoHigh }))).toBe(
    'forbidden',
  );
  expect(await refused(t.mutation(api.issueViews.remove, { viewId: mine.id }))).toBe('forbidden');
});

test('a guest who may only view issues can keep views of their own; one who may not see issues cannot', async () => {
  const { t, owner, ws, res } = await world();
  const viewOnly = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const noIssues = { ...viewOnly, issues: 'none' } as const;
  const enter = async (name: string, perms: typeof viewOnly | typeof noIssues) => {
    const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: res, perms });
    const guest = await signIn(t, name);
    await guest.mutation(api.rooms.enter, { code: display });
    return guest;
  };
  const reader = await enter('Reader', viewOnly);
  const saved = await reader.mutation(api.issueViews.save, { projectId: res, name: 'Mine', view: seoHigh });
  expect((await reader.query(api.issueViews.list, { projectId: res })).map((v) => v._id)).toEqual([saved.id]);

  const blind = await enter('Blind', noIssues);
  expect(await blind.query(api.issueViews.list, { projectId: res })).toEqual([]);
  expect(await refused(blind.mutation(api.issueViews.save, { projectId: res, name: 'Nope', view: seoHigh }))).toBe(
    'forbidden',
  );
});

test('a view cannot be made for a project that is gone', async () => {
  const { t, owner, other } = await world();
  await t.run((ctx) => ctx.db.delete('projects', other));
  expect(await refused(owner.mutation(api.issueViews.save, { projectId: other, name: 'Late', view: seoHigh }))).toBe(
    'not_found',
  );
  expect(await owner.query(api.issueViews.list, { projectId: other })).toEqual([]);
});
