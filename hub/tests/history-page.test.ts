// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

const ID = 'h0x1'.padEnd(32, '0');
const backend = vi.hoisted(() => ({
  sessions: [] as unknown[],
  session: undefined as unknown,
  status: 'Exhausted' as string,
  loadMore: (() => {}) as (n: number) => void,
}));

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: vi.fn() }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'history:messages') return backend.session;
    if (name === 'history:facets') return { kinds: [], outcomes: [], topics: [] };
    if (name === 'history:watcher') return null;
    return [];
  },
  usePaginatedQuery: () => ({ results: backend.sessions, status: backend.status, loadMore: backend.loadMore }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));

const { HistoryPage } = await import('../src/history/HistoryPage');
const { SKELETON_DELAY_MS } = await import('../src/shell/QueryState');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
beforeEach(() => {
  backend.sessions = [];
  backend.session = undefined;
  backend.status = 'Exhausted';
  backend.loadMore = () => {};
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function render(path: string) {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/w/:workspaceId/history/:sessionId?', element: createElement(HistoryPage) }),
        ),
      ),
    ),
  );
  return host;
}

test('an empty history is one line and one Import, with no shell commands and no orange', () => {
  const host = render('/w/w1/history/sessions');
  expect(host.textContent).toContain('Search your past AI conversations in one place.');
  const imports = [...host.querySelectorAll('button')].filter(
    (b) => /Import/.test(b.textContent ?? '') || /Import/.test(b.getAttribute('aria-label') ?? ''),
  );
  expect(imports).toHaveLength(1);
  expect(host.textContent).not.toContain('~/.atlas');
  expect(host.textContent).not.toContain('install.sh');
  // The trail is the page's name alone, and the old explanatory paragraph is gone.
  expect(host.querySelector('.page-bar a')?.textContent).toBe('History');
  expect(host.textContent).not.toMatch(/Upload an account export/);
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});

test('sessions are two-line rows: title, then project, source and length, with the date trailing', () => {
  backend.sessions = [
    {
      _id: ID,
      title: 'Fix invoice rounding',
      project: 'billing',
      source: 'claude',
      messageCount: 14,
      endedAt: Date.now() - 3_600_000,
    },
  ];
  const host = render('/w/w1/history/sessions');
  const list = host.querySelector('[aria-label=Sessions]');
  expect(list?.getAttribute('role')).toBe('grid');
  const row = list?.querySelector('[role=row]');
  expect(row?.textContent).toContain('Fix invoice rounding');
  expect(row?.textContent).toContain('billing · Claude Code · 14 messages');
  expect(row?.querySelector(`a[href="/w/w1/history/${ID}"]`)).not.toBeNull();
  // The header holds Filter, Display, the List and Map switch and Import: four controls, no search box.
  expect(host.querySelector('[data-slot=toolbar]')?.getAttribute('data-count')).toBe('4');
  expect(host.querySelector('input[aria-label="Search history"]')).toBeNull();
});

test('a malformed session id is Not found without a call, and so is a missing one', () => {
  let host = render('/w/w1/history/not-an-id');
  expect(host.textContent).toContain('This session does not exist or was deleted');
  act(() => root?.unmount());
  backend.session = null;
  host = render(`/w/w1/history/${ID}`);
  expect(host.textContent).toContain('This session does not exist or was deleted');
});

test('a session shows its messages as plain blocks, and the one linked to is marked', () => {
  backend.session = {
    session: {
      _id: ID,
      title: 'Fix invoice rounding',
      project: 'billing',
      source: 'claude',
      messageCount: 2,
      startedAt: Date.now(),
      endedAt: Date.now(),
    },
    parent: null,
    children: [],
    from: 0,
    next: 2,
    prev: 0,
    items: [],
    messages: [
      { seq: 0, role: 'user', at: Date.now(), text: 'The export drops the tax line' },
      { seq: 1, role: 'assistant', at: Date.now(), text: 'Rounding ran before tax. Fixed.' },
    ],
  };
  const host = render(`/w/w1/history/${ID}?seq=1`);
  expect(host.querySelector('h1')?.textContent).toContain('Fix invoice rounding');
  expect(host.querySelector('#m-1')?.hasAttribute('data-target')).toBe(true);
  expect(host.querySelector('#m-0')?.hasAttribute('data-target')).toBe(false);
  // No card round each message, and no section for decisions when there are none.
  expect(host.querySelector('[data-slot=card]')).toBeNull();
  expect(host.textContent).not.toContain('Decisions and open work');
});

test('an "is not" filter that hides every loaded session looks further back before saying none match', () => {
  const at = Date.now();
  backend.sessions = Array.from({ length: 40 }, (_, i) => ({
    _id: `h${i}`.padEnd(32, '0'),
    title: `Run ${i}`,
    project: 'billing',
    source: 'claude',
    endedAt: at - i,
  }));
  backend.status = 'CanLoadMore';
  const asked: number[] = [];
  backend.loadMore = (n) => asked.push(n);
  vi.useFakeTimers();
  try {
    const host = render('/w/w1/history?project!=billing');
    expect(asked.length).toBe(1);
    expect(host.textContent).not.toContain('No sessions match');
    // It says it is still looking: the list's skeleton, after the usual short delay, not a blank page.
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS + 1));
    expect(host.querySelector('[data-slot=list-skeleton]')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('past the look-ahead, an empty filtered list offers Show more rather than a dead end', () => {
  const at = Date.now();
  backend.sessions = Array.from({ length: 400 }, (_, i) => ({
    _id: `h${i}`.padEnd(32, '0'),
    title: `Run ${i}`,
    project: 'billing',
    source: 'claude',
    endedAt: at - i,
  }));
  backend.status = 'CanLoadMore';
  const asked: number[] = [];
  backend.loadMore = (n) => asked.push(n);
  const host = render('/w/w1/history?project!=billing');
  expect(asked).toEqual([]);
  expect(host.textContent).toContain('No sessions match in the latest 400');
  const more = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Show more');
  act(() => more!.click());
  expect(asked).toEqual([60]);
});
