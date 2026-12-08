// @vitest-environment happy-dom
// The issues screens' own layout rules (spec 7): My issues sits in a `list` column grouped by status, and the bulk
// bar's Assignee carries an icon like the rest of its actions.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const query = vi.hoisted(() => ({ rows: undefined as unknown }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: () => query.rows,
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', async (real) => ({
  // The real context, empty, so a page header can ask for project tabs and find none.
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w1' }, me: { _id: 'm1', kind: 'human' }, projects: [] }),
  atLeast: () => true,
}));
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));

const { MyIssues, groupMine } = await import('../src/issues/MyIssues');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const row = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  key: `LAU-${id}`,
  issue: { _id: id, title: `Issue ${id}`, status, priority: 0, ...extra },
  project: { _id: 'p1', name: 'Launch', color: '#4f46e5' },
});

const draw = () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(MyIssues))));
  return host;
};

test('My issues sits in the list column, grouped by status with the project named on each row', () => {
  query.rows = [row('1', 'todo'), row('2', 'in_progress'), row('3', 'todo')];
  const host = draw();
  const body = host.querySelector('[data-slot=page-body]');
  expect(body?.getAttribute('data-width')).toBe('list');
  // A list column, not an edge-to-edge list with banded group headers.
  expect(host.querySelector('[data-layout=full]')).toBeNull();
  const text = body?.textContent ?? '';
  expect(text.indexOf('In progress')).toBeLessThan(text.indexOf('Todo'));
  expect(host.querySelectorAll('[data-slot=list-row]')).toHaveLength(3);
  expect(text).toContain('Launch');
});

test('My issues with nothing assigned says so in one line', () => {
  query.rows = [];
  const host = draw();
  expect(host.textContent).toContain('Nothing assigned to you');
  expect(host.querySelector('[data-slot=list-row]')).toBeNull();
});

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
