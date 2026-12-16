// @vitest-environment happy-dom
// The List view lays a row's properties on fixed columns under a row of labels, and an empty value shows nothing.
// Before, each row scrolled its own properties sideways and "Empty" ran down every column.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CellValue, Property } from '../../shared/databases';
import { Cell } from './Cell';
import { listFieldCount, narrowFields } from './listFields';

vi.mock('convex/react', () => ({
  useQuery: () => undefined,
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: async () => ({}) }),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const property = (type: Property['type'], settings: Property['settings'] = {}) =>
  ({ id: 'p', name: 'Value', type, settings }) as Property;

function render(type: Property['type'], value: CellValue | undefined, editable = true, settings = {}) {
  act(() =>
    root.render(
      <Cell property={property(type, settings)} value={value} editable={editable} members={[]} commit={() => {}} />,
    ),
  );
  return host.querySelector('[data-empty]');
}

test('a wide list shows as many 112 px columns as fit in 65% of its width', () => {
  expect(listFieldCount(1120)).toBe(5);
  expect(listFieldCount(640)).toBe(3);
  expect(listFieldCount(100)).toBe(1);
});

test('an empty value is marked, so a list can leave it blank', () => {
  for (const editable of [true, false]) {
    expect(render('text', '', editable)?.textContent).toBe('Empty');
    expect(render('number', undefined, editable)?.textContent).toBe('Empty');
    expect(render('date', undefined, editable)?.textContent).toBe('Empty');
  }
  expect(render('select', undefined, true, { options: [{ id: 'a', name: 'A' }] })?.textContent).toBe('Empty');
});

test('a value is not marked empty', () => {
  expect(render('text', 'Hello')).toBeNull();
  expect(render('number', 0)).toBeNull();
  expect(render('date', { start: '2026-12-16' })).toBeNull();
  expect(render('select', 'a', true, { options: [{ id: 'a', name: 'A' }] })).toBeNull();
});

test('a narrow list row names the first two values that are set', () => {
  const fields = [
    { id: 'owner', type: 'email' },
    { id: 'done', type: 'checkbox' },
    { id: 'tags', type: 'multi_select' },
    { id: 'budget', type: 'number' },
    { id: 'due', type: 'date' },
    { id: 'score', type: 'formula' },
  ];
  const ids = (values: Record<string, CellValue>, computedErrors?: Record<string, string>) =>
    narrowFields({ values, computedErrors }, fields).map((p) => p.id);
  expect(ids({ owner: '', done: false, tags: [], budget: 0, due: { start: '2026-12-16' } })).toEqual(['budget', 'due']);
  expect(ids({ done: true, owner: 'ana@example.com', budget: 3 })).toEqual(['owner', 'done']);
  expect(ids({}, { score: 'Division by zero' })).toEqual(['score']);
});
