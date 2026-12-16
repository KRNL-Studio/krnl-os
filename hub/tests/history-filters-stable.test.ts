// @vitest-environment happy-dom
// The history filters keep their identity while the rest of the address changes. Selecting a session on the map
// sets `s`; a new filters array then rebuilt the map's whole tree, and the camera never moved to the session.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useSearchParams } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ActiveFilter } from '../src/lib/filters';

vi.mock('../src/backend/react', () => ({ useQuery: () => undefined }));

const { useHistoryFilters } = await import('../src/history/hooks');

const seen: ActiveFilter[][] = [];
let setParams: ReturnType<typeof useSearchParams>[1];

function Probe() {
  const [filters] = useHistoryFilters();
  [, setParams] = useSearchParams();
  seen.push(filters);
  return null;
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  seen.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(() =>
    root.render(createElement(MemoryRouter, { initialEntries: ['/history/map?kind=bug'] }, createElement(Probe))),
  );
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const set = (name: string, value: string) =>
  act(async () =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      n.set(name, value);
      return n;
    }),
  );

test('selecting a session keeps the same filters', async () => {
  const before = seen.at(-1)!;
  expect(before).toEqual([{ field: 'kind', op: 'is', values: ['bug'] }]);
  await set('s', 'session-1');
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.at(-1)).toBe(before);
});

test('a changed filter is a new one', async () => {
  const before = seen.at(-1)!;
  await set('kind', 'feature');
  expect(seen.at(-1)).not.toBe(before);
  expect(seen.at(-1)).toEqual([{ field: 'kind', op: 'is', values: ['feature'] }]);
});
