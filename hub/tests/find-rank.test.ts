import { expect, test } from 'vitest';
import { namedFirst, rank, type Words } from '../src/shell/find/rank';

const rows: Words[] = [
  { label: 'Canvases', note: 'Go', also: 'boards' },
  { label: 'New issue', note: 'Make', also: 'create add task' },
  { label: 'New doc', note: 'Make' },
  { label: 'Website relaunch', note: 'Project' },
  { label: 'Launch', note: 'Project' },
  { label: 'Releases', note: 'Launch' },
  { label: 'Café menu', note: 'Project' },
  { label: 'हिन्दी', note: 'Project' },
];
const found = (typed: string) => {
  const { sure, others } = rank(rows, typed);
  return [...sure, ...others].map((row) => row.label);
};

test('the row whose name starts with what was typed comes first, then a word inside a name, then what is said about it', () => {
  expect(found('launch')).toEqual(['Launch', 'Website relaunch', 'Releases']);
  expect(rank(rows, 'launch').sure.map((r) => r.label)).toEqual(['Launch']);
  expect(found('canvas')).toEqual(['Canvases']);
  expect(found('boards')).toEqual(['Canvases']);
});

test('every word must be found, in any order, and initials do', () => {
  expect(found('launch releases')).toEqual(['Releases']);
  expect(found('releases launch')).toEqual(['Releases']);
  expect(found('new x')).toEqual([]);
  expect(found('ni')).toEqual(['New issue']);
  expect(found('  new   doc ')).toEqual(['New doc']);
});

test('an accent, a capital letter or the way an accent is written makes no difference; a vowel sign does', () => {
  expect(found('CAFE')).toEqual(['Café menu']);
  expect(found('cafe\u0301')).toEqual(['Café menu']);
  expect(found('हिन्दी')).toEqual(['हिन्दी']);
  expect(found('हन्दी')).toEqual([]);
});

test('rows that answer equally well keep their order', () => {
  expect(found('new')).toEqual(['New issue', 'New doc']);
});

test('what a search brought back starts with the key that was typed, then what is called that, then what only says it', () => {
  const brought = [
    { label: 'Diary of the audit week', note: 'Doc' },
    { label: 'Audit: share loop', note: 'CUS-70 · Customer flow', key: 'CUS-70' },
    { label: 'Customer flow audit (6 Oct 2026)', note: 'Resume' },
    { label: 'Audit of the customer flow', note: 'Resume' },
  ];
  const named = (typed: string) => namedFirst(brought, typed).map((row) => row.label);
  expect(named('customer flow audit')).toEqual([
    'Customer flow audit (6 Oct 2026)',
    'Audit of the customer flow',
    'Diary of the audit week',
    'Audit: share loop',
  ]);
  for (const key of ['CUS-70', 'cus 70', 'Cus70']) expect(named(key)[0]).toBe('Audit: share loop');
  // Nothing is lost, and what only mentions it keeps its order.
  expect(named('pandit')).toEqual(brought.map((row) => row.label));
});
