// @vitest-environment happy-dom
import { act, createElement, forwardRef, useImperativeHandle } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

const ID = 'h0x1'.padEnd(32, '0');
const backend = vi.hoisted(() => ({ sessions: [] as unknown[], show: [] as unknown[][] }));

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: vi.fn() }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'history:map') return backend.sessions;
    if (name === 'history:facets') return { kinds: [], outcomes: [], topics: [] };
    if (name === 'history:watcher') return null;
    return [];
  },
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
// The canvas cannot draw here: a stand-in records what the page asks it to show.
vi.mock('../src/history/map/MapCanvas', () => ({
  MapCanvas: forwardRef(function MapCanvas(_props, ref) {
    useImperativeHandle(ref, () => ({ fit: () => {}, zoom: () => {}, show: (nodes: unknown[]) => backend.show.push(nodes) }));
    return createElement('div', { 'data-testid': 'canvas' });
  }),
}));

const { MapPage } = await import('../src/history/MapPage');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
beforeEach(() => {
  backend.show = [];
  backend.sessions = [
    { id: ID, title: 'Fix invoice rounding', project: 'billing', source: 'claude', topic: 'Invoices', endedAt: Date.now(), messages: 4 },
  ];
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const page = (at = '/w/w1/history/map?q=invoice') =>
  createElement(
    MemoryRouter,
    { initialEntries: [at] },
    createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/history/map', element: createElement(MapPage) })),
  );

test('a search on the map shows its hits once, and a live update does not move the view again', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(page()));
  expect(backend.show).toHaveLength(1);
  // The same search, with the map's data refreshed underneath it.
  backend.sessions = [...backend.sessions, { id: 'h0x2'.padEnd(32, '0'), title: 'Invoice totals', project: 'billing', source: 'claude', endedAt: Date.now(), messages: 2 }];
  act(() => root!.render(page()));
  expect(backend.show).toHaveLength(1);
  expect(host.textContent).toMatch(/matches?/);
});

test('the branch list for the keyboard is one list of rows, and opening a branch keeps focus in it', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(page('/w/w1/history/map')));
  const nav = host.querySelector('nav[aria-label="Branches on the map"]')!;
  // Rows of the shared list (spec 3.1), not a column of buttons: one tab stop, arrows between them.
  expect(nav.querySelector('[role=grid]')).not.toBeNull();
  expect(nav.querySelectorAll('button')).toHaveLength(0);
  const project = [...nav.querySelectorAll<HTMLElement>('[data-slot=list-row]')].find((r) => r.textContent?.includes('billing'))!;
  expect(project).toBeDefined();
  act(() => project.focus());
  act(() => project.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  // The list now holds the project's topics, and focus moved to its first row instead of falling out.
  const rows = [...nav.querySelectorAll<HTMLElement>('[data-slot=list-row]')];
  expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Invoices')]);
  expect(nav.contains(document.activeElement)).toBe(true);
});
