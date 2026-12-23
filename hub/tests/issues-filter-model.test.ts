// The issues list's Filter chips (spec 3.6) and one row menu (spec 3.10). Pure, so these run without a database.
import { describe, expect, test, vi } from 'vitest';
import { activeFilters, FIELD, viewOf, YES } from '../src/issues/filterModel';
import { issueMenu, shortAge } from '../src/issues/rowMenu';
import { EMPTY_VIEW, type IssueView } from '../shared/issueView';

const view = (patch: Partial<IssueView>): IssueView => ({ ...EMPTY_VIEW, ...patch });

describe('activeFilters', () => {
  test('an empty view has no chips', () => {
    expect(activeFilters(EMPTY_VIEW)).toEqual([]);
  });

  test('each set filter is one chip, in the order the popover lists them', () => {
    const chips = activeFilters(
      view({ who: 'me', folder: 'none', labels: ['ui', 'bug'], pins: true, stale: true, q: '  login  ' }),
    );
    expect(chips).toEqual([
      { field: FIELD.assignee, op: 'is', values: ['me'] },
      { field: FIELD.folder, op: 'is', values: ['none'] },
      { field: FIELD.label, op: 'is any of', values: ['ui', 'bug'] },
      { field: FIELD.pinned, op: 'is', values: [YES] },
      { field: FIELD.stale, op: 'is', values: [YES] },
      { field: FIELD.title, op: 'contains', values: ['login'] },
    ]);
  });

  test('a short status set reads as it is', () => {
    expect(activeFilters(view({ statuses: ['todo'] }))).toEqual([{ field: FIELD.status, op: 'is', values: ['todo'] }]);
    expect(activeFilters(view({ statuses: ['todo', 'in_progress'] }))).toEqual([
      { field: FIELD.status, op: 'is any of', values: ['todo', 'in_progress'] },
    ]);
  });

  test('a status set that is most of the list reads as "is not" what it leaves out', () => {
    const statuses = ['backlog', 'todo', 'in_progress', 'in_review', 'canceled'] as const;
    expect(activeFilters(view({ statuses: [...statuses] }))).toEqual([
      { field: FIELD.status, op: 'is not', values: ['done'] },
    ]);
  });

  test('a set with Triage in it never reads as "not", since Triage shows only when asked for', () => {
    const statuses = ['triage', 'backlog', 'todo', 'in_progress', 'in_review'] as const;
    expect(activeFilters(view({ statuses: [...statuses] }))[0].op).toBe('is any of');
  });

  test('a priority set that is most of the levels reads as "is none of"', () => {
    expect(activeFilters(view({ priorities: [0, 1, 2] }))).toEqual([
      { field: FIELD.priority, op: 'is none of', values: ['3', '4'] },
    ]);
    expect(activeFilters(view({ priorities: [1] }))).toEqual([{ field: FIELD.priority, op: 'is', values: ['1'] }]);
  });
});

describe('viewOf', () => {
  test('the chips of a view give the view back, sort and all', () => {
    const cases: IssueView[] = [
      view({
        who: 'agents',
        folder: 'f1',
        labels: ['ui'],
        pins: true,
        q: 'login',
        sort: { by: 'priority', dir: 'desc' },
      }),
      view({ statuses: ['backlog', 'todo', 'in_progress', 'in_review', 'canceled'] }),
      view({ statuses: ['triage'] }),
      view({ priorities: [0, 1, 2, 4] }),
      view({ priorities: [2], stale: true }),
    ];
    for (const v of cases) expect(viewOf(activeFilters(v), v)).toEqual(v);
  });

  test('"is not" keeps every other open status, and leaves Triage out', () => {
    const next = viewOf([{ field: FIELD.status, op: 'is not', values: ['done'] }], EMPTY_VIEW);
    expect(next.statuses).toEqual(['backlog', 'todo', 'in_progress', 'in_review', 'canceled']);
  });

  test('values the view cannot hold are dropped', () => {
    const next = viewOf(
      [
        { field: FIELD.assignee, op: 'is', values: ['someone'] },
        { field: FIELD.status, op: 'is', values: ['nonsense', 'todo'] },
        { field: FIELD.priority, op: 'is', values: ['9', '1'] },
        { field: 'unknown', op: 'is', values: ['x'] },
      ],
      EMPTY_VIEW,
    );
    expect(next).toEqual(view({ statuses: ['todo'], priorities: [1] }));
  });

  test('removing a chip clears its filter and nothing else', () => {
    const v = view({ who: 'me', labels: ['ui'] });
    const chips = activeFilters(v).filter((f) => f.field !== FIELD.label);
    expect(viewOf(chips, v)).toEqual(view({ who: 'me' }));
  });
});

describe('issueMenu', () => {
  const base = { copyLink: vi.fn(), copyBranch: vi.fn() };
  const ids = (items: ReturnType<typeof issueMenu>) =>
    items.map((i) => ('separator' in i && i.separator ? '---' : (i as { id: string }).id));

  test('a reader gets the copy items only', () => {
    expect(ids(issueMenu({ status: 'todo', priority: 0 }, base))).toEqual(['copy-link', 'copy-branch']);
  });

  test('an editor gets status, priority, assignment, copy and delete, grouped by separators', () => {
    const items = issueMenu(
      { status: 'todo', priority: 2 },
      { ...base, setStatus: vi.fn(), setPriority: vi.fn(), assignMe: vi.fn(), remove: vi.fn() },
    );
    expect(ids(items)).toEqual(['status', 'priority', 'assign-me', '---', 'copy-link', 'copy-branch', '---', 'delete']);
    const del = items.at(-1) as { danger?: boolean; label: string };
    expect(del.danger).toBe(true);
    expect(del.label).toBe('Delete…');
  });

  test('the current status and priority are checked, and choosing one calls back with it', () => {
    const setStatus = vi.fn();
    const setPriority = vi.fn();
    const items = issueMenu({ status: 'in_review', priority: 3 }, { ...base, setStatus, setPriority });
    const status = items[0] as { items: { id: string; checked?: boolean; onSelect: () => void }[] };
    expect(status.items.filter((i) => i.checked).map((i) => i.id)).toEqual(['status-in_review']);
    status.items.find((i) => i.id === 'status-done')!.onSelect();
    expect(setStatus).toHaveBeenCalledWith('done');
    const priority = items[1] as { items: { id: string; checked?: boolean; onSelect: () => void }[] };
    expect(priority.items.filter((i) => i.checked).map((i) => i.id)).toEqual(['priority-3']);
    priority.items.find((i) => i.id === 'priority-1')!.onSelect();
    expect(setPriority).toHaveBeenCalledWith(1);
  });
});

describe('shortAge', () => {
  const now = new Date(2026, 11, 5, 12).getTime();
  test.each([
    [now - 10_000, 'just now'],
    [now - 5 * 60_000, '5m'],
    [now - 3 * 3_600_000, '3h'],
    [now - 2 * 86_400_000, '2d'],
    [now - 15 * 86_400_000, '20 Nov'],
  ])('%i reads as %s', (at, want) => {
    expect(shortAge(at, now)).toBe(want);
  });

  test('past a week it reads as a day and month', () => {
    expect(shortAge(Date.UTC(2026, 7, 14, 12), now)).toBe('14 Aug');
  });

  test('a time from another year carries the year', () => {
    expect(shortAge(new Date(2025, 2, 4, 12).getTime(), now)).toBe('4 Mar 2025');
  });

  test('a time in the future reads as just now', () => {
    expect(shortAge(now + 60_000, now)).toBe('just now');
  });
});
