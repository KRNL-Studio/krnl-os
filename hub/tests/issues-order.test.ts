import { expect, test } from 'vitest';
import { groupMine } from '../src/issues/MyIssues';
import { dueWords, isClosed } from '../src/issues/meta';
import { issueMenu } from '../src/issues/rowMenu';

const row = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ issue: { _id: id, status, priority: 0, ...extra } });

test('groupMine puts open work first and orders a group by due date, then priority', () => {
  const groups = groupMine([
    row('a', 'todo', { priority: 3 }),
    row('b', 'todo', { priority: 1 }),
    row('c', 'todo', { dueDate: '2026-12-01', priority: 4 }),
    row('d', 'in_review'),
  ] as never);
  expect(groups.map((g) => g.status)).toEqual(['in_review', 'todo']);
  expect(groups[1].rows.map((r) => r.issue._id)).toEqual(['c', 'b', 'a']);
});

test('groupMine puts done and cancelled after every open group', () => {
  const groups = groupMine([row('a', 'done'), row('b', 'canceled'), row('c', 'triage'), row('d', 'todo')] as never);
  expect(groups.map((g) => g.status)).toEqual(['triage', 'todo', 'done', 'canceled']);
});

test('a done or cancelled issue is never overdue; an open one past its date is', () => {
  const now = new Date(2026, 11, 11, 12);
  expect(dueWords('2026-12-01', isClosed('canceled'), now).overdue).toBe(false);
  expect(dueWords('2026-12-01', isClosed('done'), now).overdue).toBe(false);
  expect(dueWords('2026-12-01', isClosed('in_review'), now).overdue).toBe(true);
  expect(dueWords('2026-12-11', isClosed('todo'), now)).toEqual({ text: 'Today', overdue: false });
});

test("a row's menu shows the S, P and I keys on a computer, and none in a phone's sheet", () => {
  const nothing = () => {};
  const shortcuts = (keys: boolean) =>
    issueMenu(
      { status: 'todo', priority: 0 },
      { setStatus: nothing, setPriority: nothing, assignMe: nothing, copyLink: nothing, copyBranch: nothing, keys },
    ).flatMap((i) => ('shortcut' in i && i.shortcut ? [i.shortcut] : []));
  expect(shortcuts(true)).toEqual(['issue.status', 'issue.priority', 'issue.assignMe']);
  expect(shortcuts(false)).toEqual([]);
});
