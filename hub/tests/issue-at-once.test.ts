import { getFunctionName, type FunctionReference } from 'convex/server';
import { expect, test } from 'vitest';
import { checklistProgress } from '../src/issues/checklist';
import { addComment, addIssue, isNew, tickItem } from '../src/issues/optimistic';

/* What a person does to an issue is there as they do it. On a slow route each of these took a second to show. */
type Held = { name: string; args: Record<string, unknown>; value: unknown };
const nameOf = (ref: unknown) => getFunctionName(ref as FunctionReference<'query'>);
const key = (args: unknown) => JSON.stringify(args);
const storeOf = (held: Held[]) =>
  ({
    getAllQueries: (ref: unknown) => held.filter((q) => q.name === nameOf(ref)),
    getQuery: (ref: unknown, args: unknown) => held.find((q) => q.name === nameOf(ref) && key(q.args) === key(args))?.value,
    setQuery: (ref: unknown, args: unknown, value: unknown) => void (held.find((q) => q.name === nameOf(ref) && key(q.args) === key(args))!.value = value),
  }) as never;

const row = (title: string, status: string, rank: number) => ({ key: title, issue: { _id: title, title, status, rank } });
const list = (projectId: string, more = {}): Held => ({
  name: 'issues:list',
  args: { projectId, ...more },
  value: { rows: [row('Started', 'in_progress', 1024), row('Open', 'todo', 4096), row('Later', 'backlog', 1024)] },
});
const project = { _id: 'p1', key: 'LAU', workspaceId: 'w1', nextIssueNumber: 65 };
const workspace: Held = { name: 'workspaces:get', args: { workspaceId: 'w1' }, value: { me: { _id: 'm1' }, projects: [{ project }] } };
const people: Held = { name: 'members:mentionable', args: { workspaceId: 'w1' }, value: [{ id: 'm2', name: 'Bea Lind', kind: 'human' }] };
const rows = (q: Held) => (q.value as { rows: ReturnType<typeof row>[] }).rows;

test('a new issue is in every list of its project at once, last of its status, with its number and who has it', () => {
  const lists = [list('p1'), list('p1', { closedLimit: 200 })];
  const others = [list('p2'), list('p1', { filter: { labels: ['seo'] } })];
  addIssue(storeOf([workspace, people, ...lists, ...others]), { projectId: 'p1', title: ' Collect the banners ', assigneeId: 'm2' } as never);
  for (const q of lists) {
    expect(rows(q).map((r) => r.issue.title)).toEqual(['Later', 'Open', 'Collect the banners', 'Started']);
    expect(rows(q)[2]).toMatchObject({ key: 'LAU-65', assignee: { name: 'Bea Lind' }, issue: { status: 'todo', creatorId: 'm1' } });
    // Nothing can be opened or changed by an id the server has not given.
    expect(rows(q).map((r) => isNew(r.issue._id))).toEqual([false, false, true, false]);
  }
  for (const q of others) expect(rows(q)).toHaveLength(3);
});

test('a new issue is numbered after the newest one here, when the project was read before it', () => {
  const q = list('p1');
  (rows(q)[1].issue as { number?: number }).number = 70;
  const store = storeOf([workspace, people, q]);
  addIssue(store, { projectId: 'p1', title: 'Collect the banners' } as never);
  addIssue(store, { projectId: 'p1', title: 'Hang them' } as never);
  expect(rows(q).map((r) => r.key).filter((k) => k.startsWith('LAU-'))).toEqual(['LAU-71', 'LAU-72']);
});

test('a project this browser has not read adds nothing', () => {
  const q = list('p1');
  addIssue(storeOf([q]), { projectId: 'p1', title: 'Collect the banners' } as never);
  expect(rows(q)).toHaveLength(3);
});

const get: Held = {
  name: 'issues:get',
  args: { issueId: 'i1' },
  value: { issue: { _id: 'i1', workspaceId: 'w1', ticks: [{ text: 'It is printed', at: 1, by: 'm2' }] }, tickers: { m2: 'Bea Lind' } },
};
const here: Held = { ...workspace, value: { me: { _id: 'm1', name: 'Ada Rowe' }, projects: [{ project }] } };
const names: Held = { ...people, value: [{ id: 'm1', name: 'Ada Rowe', kind: 'human' }, { id: 'm2', name: 'Bea Lind', kind: 'human' }] };

test('a comment is under its issue at once, signed, and on the newest page alone', () => {
  const page = (cursor: string | null): Held => ({ name: 'issues:activity', args: { issueId: 'i1', paginationOpts: { numItems: 50, cursor } }, value: { page: [{ entry: { _id: 'a1' } }], pageStatus: null } });
  const [newest, older] = [page(null), page('later')];
  const entries = (q: Held) => (q.value as { page: { entry: { body?: string } }[] }).page;
  addComment(storeOf([get, here, names, newest, older]), { issueId: 'i1', body: 'Over to <@m2>. ' } as never);
  expect(entries(newest)).toHaveLength(2);
  expect(entries(newest)[0]).toMatchObject({ entry: { kind: 'comment', body: 'Over to <@m2>.' }, author: { name: 'Ada Rowe' }, names: { m2: 'Bea Lind' } });
  expect(entries(older)).toHaveLength(1);
});

test('a tick shows at once with who made it, and goes at once', () => {
  const q = { ...get };
  const store = storeOf([q, here, names]);
  const ticks = () => (q.value as { issue: { ticks: { text: string; by: string }[] } }).issue.ticks.map((t) => [t.text, t.by]);
  tickItem(store, { issueId: 'i1', index: 1, text: 'It is on the wall', done: true } as never);
  expect(ticks()).toEqual([['It is printed', 'm2'], ['It is on the wall', 'm1']]);
  expect(q.value).toMatchObject({ tickers: { m1: 'Ada Rowe', m2: 'Bea Lind' } });
  tickItem(store, { issueId: 'i1', index: 0, text: 'It is printed', done: false } as never);
  expect(ticks()).toEqual([['It is on the wall', 'm1']]);
});

test('the count on a card in the list moves with a tick, though the card has no description', () => {
  const issue = { _id: 'i1', workspaceId: 'w1', title: 'Poster', status: 'todo', rank: 1 };
  const description = 'A2.\n\nDone when\n- It is printed\n- It is on the wall';
  const page: Held = { ...get, value: { issue: { ...issue, description, ticks: [{ text: 'It is printed', at: 1, by: 'm2' }] }, tickers: {} } };
  const card = () => ({ key: 'LAU-1', issue: { ...issue, checklist: { done: 1, total: 2 } } });
  const board: Held = { name: 'issues:list', args: { projectId: 'p1' }, value: { rows: [card()] } };
  const mine: Held = { name: 'issues:mine', args: { workspaceId: 'w1' }, value: [card()] };
  tickItem(storeOf([page, here, names, board, mine]), { issueId: 'i1', index: 1, text: 'It is on the wall', done: true } as never);
  for (const [shown] of [rows(board), mine.value as ReturnType<typeof rows>])
    expect(checklistProgress(shown.issue as never)).toEqual({ done: 2, total: 2 });
});

test('a card says how far its list is from either kind of row', () => {
  const ticks = [{ text: 'It is printed', at: 1, by: 'm2' }];
  expect(checklistProgress({ checklist: { done: 1, total: 3 } })).toEqual({ done: 1, total: 3 });
  // A core from before the count sends what it comes from.
  expect(checklistProgress({ description: 'Done when\n- It is printed\n- It is up', ticks } as never)).toEqual({ done: 1, total: 2 });
  expect(checklistProgress({ description: 'Nothing to tick.' })).toBeUndefined();
});
