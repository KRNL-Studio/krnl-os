// KOB-20: the filters, the sort and the address of the issues list. Pure functions, so these run without a database.
import { describe, expect, test } from 'vitest';
import {
  EMPTY_VIEW,
  NOT_DONE,
  cleanFilter,
  cleanView,
  filterCount,
  isDefaultView,
  matchesFilter,
  parseView,
  sameView,
  sortRows,
  viewQuery,
  type IssueView,
} from '../shared/issueView';

const issue = (over: Partial<{ status: string; priority: number; labels: string[] }> = {}) => ({
  status: 'todo',
  priority: 0,
  labels: [] as string[],
  ...over,
});
const view = (over: Partial<IssueView> = {}): IssueView => ({ ...EMPTY_VIEW, ...over });
const address = (v: IssueView) => viewQuery(v).toString();

describe('filtering', () => {
  test('an empty filter lets every issue through', () => {
    expect(matchesFilter(issue({ status: 'canceled', priority: 4, labels: ['seo'] }), {})).toBe(true);
    expect(matchesFilter(issue(), { labels: [], priorities: [], statuses: [] })).toBe(true);
  });

  test('values within one filter are alternatives', () => {
    const f = { labels: ['seo', 'design'] };
    expect(matchesFilter(issue({ labels: ['seo'] }), f)).toBe(true);
    expect(matchesFilter(issue({ labels: ['web', 'design'] }), f)).toBe(true);
    expect(matchesFilter(issue({ labels: ['web'] }), f)).toBe(false);
    expect(matchesFilter(issue({ labels: [] }), f)).toBe(false);
    expect(matchesFilter(issue({ priority: 2 }), { priorities: [1, 2] })).toBe(true);
    expect(matchesFilter(issue({ priority: 3 }), { priorities: [1, 2] })).toBe(false);
    expect(matchesFilter(issue({ status: 'in_review' }), { statuses: ['todo', 'in_review'] })).toBe(true);
    expect(matchesFilter(issue({ status: 'done' }), { statuses: ['todo', 'in_review'] })).toBe(false);
  });

  test('different filters all have to match: "seo, high priority, not done"', () => {
    const f = { labels: ['seo'], priorities: [2], statuses: [...NOT_DONE] };
    expect(matchesFilter(issue({ labels: ['seo', 'web'], priority: 2, status: 'in_progress' }), f)).toBe(true);
    expect(matchesFilter(issue({ labels: ['seo'], priority: 2, status: 'done' }), f)).toBe(false);
    expect(matchesFilter(issue({ labels: ['seo'], priority: 2, status: 'canceled' }), f)).toBe(false);
    expect(matchesFilter(issue({ labels: ['seo'], priority: 3, status: 'todo' }), f)).toBe(false);
    expect(matchesFilter(issue({ labels: ['web'], priority: 2, status: 'todo' }), f)).toBe(false);
  });

  test('"Not done" is every status except done and canceled', () => {
    expect(NOT_DONE).toEqual(['backlog', 'todo', 'in_progress', 'in_review']);
    for (const status of ['backlog', 'todo', 'in_progress', 'in_review'])
      expect(matchesFilter(issue({ status }), { statuses: [...NOT_DONE] })).toBe(true);
    for (const status of ['done', 'canceled'])
      expect(matchesFilter(issue({ status }), { statuses: [...NOT_DONE] })).toBe(false);
  });

  test('a priority outside the known levels counts as none, as the list shows it', () => {
    expect(matchesFilter(issue({ priority: 9 }), { priorities: [0] })).toBe(true);
    expect(matchesFilter(issue({ priority: -1 }), { priorities: [1] })).toBe(false);
    expect(matchesFilter(issue({ priority: 1.5 }), { priorities: [0] })).toBe(true);
  });

  test('labels match whatever their case', () => {
    expect(matchesFilter(issue({ labels: ['SEO'] }), { labels: ['seo'] })).toBe(true);
  });

  test('a filter is cleaned to lower-case labels, known values, each once, in a fixed order', () => {
    expect(
      cleanFilter({
        labels: [' SEO ', 'design', 'seo', ''],
        priorities: [4, 2, 2, 7, -1, 1.5],
        statuses: ['done', 'todo', 'nope' as never, 'todo'],
      }),
    ).toEqual({
      labels: ['design', 'seo'],
      priorities: [2, 4],
      statuses: ['todo', 'done'],
    });
    expect(cleanFilter(undefined)).toEqual({ labels: [], priorities: [], statuses: [] });
  });
});

describe('sorting', () => {
  const at = (title: string, over: Record<string, unknown> = {}) => ({
    issue: { title, priority: 0, _creationTime: 1, ...over },
  });
  const titles = (rows: readonly { issue: { title: string } }[]) => rows.map((r) => r.issue.title);

  test('no sort leaves the rows as they came, the very same list', () => {
    const rows = [at('b'), at('a')];
    expect(sortRows(rows, null)).toBe(rows);
  });

  test('priority puts urgent first and "no priority" last, and the other way round', () => {
    const rows = [
      at('none', { priority: 0 }),
      at('low', { priority: 4 }),
      at('urgent', { priority: 1 }),
      at('medium', { priority: 3 }),
      at('high', { priority: 2 }),
    ];
    expect(titles(sortRows(rows, { by: 'priority', dir: 'desc' }))).toEqual([
      'urgent',
      'high',
      'medium',
      'low',
      'none',
    ]);
    expect(titles(sortRows(rows, { by: 'priority', dir: 'asc' }))).toEqual(['none', 'low', 'medium', 'high', 'urgent']);
  });

  test('equal rows keep the order they came in, in either direction', () => {
    const rows = [at('first', { priority: 2 }), at('second', { priority: 2 }), at('third', { priority: 2 })];
    expect(titles(sortRows(rows, { by: 'priority', dir: 'desc' }))).toEqual(['first', 'second', 'third']);
    expect(titles(sortRows(rows, { by: 'priority', dir: 'asc' }))).toEqual(['first', 'second', 'third']);
  });

  test('due date runs soonest first, and issues without one come last either way', () => {
    const rows = [
      at('later', { dueDate: '2026-12-01' }),
      at('none'),
      at('soon', { dueDate: '2026-10-30' }),
      at('mid', { dueDate: '2026-11-15' }),
    ];
    expect(titles(sortRows(rows, { by: 'due', dir: 'asc' }))).toEqual(['soon', 'mid', 'later', 'none']);
    expect(titles(sortRows(rows, { by: 'due', dir: 'desc' }))).toEqual(['later', 'mid', 'soon', 'none']);
  });

  test('title runs A to Z ignoring case, with numbers in order: 2 before 10', () => {
    const rows = [at('Zebra'), at('item 10'), at('apple'), at('item 2')];
    expect(titles(sortRows(rows, { by: 'title', dir: 'asc' }))).toEqual(['apple', 'item 2', 'item 10', 'Zebra']);
    expect(titles(sortRows(rows, { by: 'title', dir: 'desc' }))).toEqual(['Zebra', 'item 10', 'item 2', 'apple']);
  });

  test('created uses the date an import kept, not the day it was imported', () => {
    const rows = [
      at('imported', { _creationTime: 900, createdAt: 100 }),
      at('new', { _creationTime: 500 }),
      at('old', { _creationTime: 300 }),
    ];
    expect(titles(sortRows(rows, { by: 'created', dir: 'desc' }))).toEqual(['new', 'old', 'imported']);
    expect(titles(sortRows(rows, { by: 'created', dir: 'asc' }))).toEqual(['imported', 'old', 'new']);
  });

  test('updated uses the last change, and falls back to when the issue was made', () => {
    const rows = [
      at('touched', { _creationTime: 100, updatedAt: 800 }),
      at('untouched', { _creationTime: 500 }),
      at('imported', { _creationTime: 900, createdAt: 50 }),
    ];
    expect(titles(sortRows(rows, { by: 'updated', dir: 'desc' }))).toEqual(['touched', 'untouched', 'imported']);
    expect(titles(sortRows(rows, { by: 'updated', dir: 'asc' }))).toEqual(['imported', 'untouched', 'touched']);
  });

  test('sorting does not change the list it was given', () => {
    const rows = [at('b'), at('a')];
    sortRows(rows, { by: 'title', dir: 'asc' });
    expect(titles(rows)).toEqual(['b', 'a']);
  });
});

describe('the address', () => {
  const full = view({
    q: 'checkout',
    who: 'agents',
    folder: 'folder1',
    pins: true,
    stale: true,
    labels: ['seo', 'design'],
    priorities: [2, 1],
    statuses: [...NOT_DONE],
    sort: { by: 'due', dir: 'desc' },
  });

  test('the default view has an empty address', () => {
    expect(address(EMPTY_VIEW)).toBe('');
    expect(parseView(new URLSearchParams(''))).toEqual(EMPTY_VIEW);
  });

  test('a view survives the trip through the address, in its cleaned form', () => {
    const back = parseView(new URLSearchParams(address(full)));
    expect(back).toEqual({ ...full, labels: ['design', 'seo'], priorities: [1, 2] });
    expect(sameView(back, full)).toBe(true);
  });

  test('the address is the same however the view was built', () => {
    const a = view({ labels: ['seo', 'design'], priorities: [2, 1], statuses: ['todo', 'backlog'] });
    const b = view({ labels: ['DESIGN', 'seo', 'seo'], priorities: [1, 2], statuses: ['backlog', 'todo'] });
    expect(address(a)).toBe('label=design&label=seo&priority=1&priority=2&status=backlog&status=todo');
    expect(address(a)).toBe(address(b));
  });

  test('a sort in its first direction leaves the direction out; the other way names it', () => {
    expect(address(view({ sort: { by: 'priority', dir: 'desc' } }))).toBe('sort=priority');
    expect(address(view({ sort: { by: 'priority', dir: 'asc' } }))).toBe('sort=priority&dir=asc');
    expect(address(view({ sort: { by: 'title', dir: 'asc' } }))).toBe('sort=title');
    expect(address(view({ sort: { by: 'title', dir: 'desc' } }))).toBe('sort=title&dir=desc');
    expect(parseView(new URLSearchParams('sort=due')).sort).toEqual({ by: 'due', dir: 'asc' });
    expect(parseView(new URLSearchParams('sort=due&dir=desc')).sort).toEqual({ by: 'due', dir: 'desc' });
  });

  test('anything unknown in a link is dropped, so an old or edited link still opens', () => {
    const v = parseView(
      new URLSearchParams(
        'who=everyone&sort=colour&dir=sideways&priority=2&priority=high&priority=9&status=done&status=wip&pins=yes&label=&folder=',
      ),
    );
    expect(v).toEqual(view({ priorities: [2], statuses: ['done'] }));
    expect(parseView(new URLSearchParams('dir=asc'))).toEqual(EMPTY_VIEW);
  });

  test('a long search or folder in a link is bounded', () => {
    expect(parseView(new URLSearchParams({ q: 'x'.repeat(500) })).q).toHaveLength(200);
    expect(parseView(new URLSearchParams({ folder: 'f'.repeat(100) })).folder).toBe('all');
  });

  test('blank search words are not part of the address', () => {
    expect(address(view({ q: '   ' }))).toBe('');
    // Spaces round the words are not part of them.
    expect(address(view({ q: ' seo ' }))).toBe('q=seo');
    expect(parseView(new URLSearchParams('q=%20seo%20')).q).toBe('seo');
  });

  test('the Stale filter is in the address, and a view saved before it had one opens without it (KOB-129)', () => {
    expect(address(view({ stale: true }))).toBe('stale=1');
    expect(parseView(new URLSearchParams('stale=1')).stale).toBe(true);
    const { stale: _, ...saved } = view({ pins: true });
    expect(cleanView(saved)).toEqual(view({ pins: true }));
    expect(sameView(saved, view({ pins: true }))).toBe(true);
  });

  test('cleanView gives a stored view its one plain form', () => {
    expect(
      cleanView(view({ labels: ['B', 'a', 'b'], priorities: [3, 3, 99], statuses: ['done', 'nope' as never] })),
    ).toEqual(view({ labels: ['a', 'b'], priorities: [3], statuses: ['done'] }));
  });

  test('counting filters: each kind once, and the sort is not one', () => {
    expect(filterCount(EMPTY_VIEW)).toBe(0);
    expect(filterCount(view({ labels: ['a', 'b'], priorities: [1, 2] }))).toBe(2);
    expect(filterCount(full)).toBe(8);
    expect(filterCount(view({ q: '  ' }))).toBe(0);
    expect(filterCount(view({ sort: { by: 'title', dir: 'asc' } }))).toBe(0);
    expect(isDefaultView(view({ sort: { by: 'title', dir: 'asc' } }))).toBe(false);
    expect(isDefaultView(EMPTY_VIEW)).toBe(true);
  });
});
