import { expect, test } from 'vitest';
import { activityRows } from '../src/issues/activityRows';

const change = (id: number) => ({ entry: { id, kind: 'change' } });
const comment = (id: number) => ({ entry: { id, kind: 'comment' } });

test('comments stay visible when older changes and the creation event are folded', () => {
  const rows = [comment(5), change(4), change(3), comment(2), change(1)];
  expect(activityRows(rows, false)).toEqual({
    earlier: 3, showCreation: false, rows: [comment(2), change(4), comment(5)],
  });
  expect(activityRows(rows, true)).toEqual({ earlier: 3, showCreation: true, rows: [...rows].reverse() });
});

test('one change needs no disclosure', () => {
  expect(activityRows([change(1)], false)).toEqual({ earlier: 0, showCreation: true, rows: [change(1)] });
});
