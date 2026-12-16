// @vitest-environment happy-dom
// The issue list on a phone (audit F52, spec 7): a row shows its key and its assignee's avatar only. A row with no
// assignee keeps no empty place for one, so its title runs on to the "⋯". Sub-issues under an issue do the same.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const rows = [
  {
    key: 'LAU-1',
    issue: { _id: 'i1', _creationTime: 1, projectId: 'p1', title: 'Assigned issue', status: 'todo', priority: 0, labels: [], assigneeId: 'm1' },
    assignee: { _id: 'm1', name: 'Verify Owner', kind: 'human' },
  },
  {
    key: 'LAU-2',
    issue: { _id: 'i2', _creationTime: 2, projectId: 'p1', title: 'Nobody has this one', status: 'todo', priority: 0, labels: [] },
  },
];
// Sub-issues as `issues:children` gives them.
const kids = [
  { _id: 'c1', key: 'LAU-10', title: 'Assigned issue', status: 'todo', assignee: { _id: 'm1', name: 'Verify Owner', kind: 'human' } },
  { _id: 'c2', key: 'LAU-11', title: 'Nobody has this one', status: 'todo' },
];
const list = {
  rows,
  canEdit: true,
  truncated: false,
  columns: { done: { shown: 0, total: 0 }, canceled: { shown: 0, total: 0 } },
  labels: [],
  reviewRounds: 2,
  triage: 0,
};
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(vi.fn(), { withOptimisticUpdate: () => vi.fn() }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args === 'skip' ? undefined : ({ 'issues:list': list, 'issues:children': kids } as Record<string, unknown>)[getFunctionName(ref)],
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
  useConvex: () => ({ refresh: vi.fn(), homeId: 'local' }),
  useAction: () => vi.fn(),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));
const { IssuesPage } = await import('../src/issues/IssuesPage');
const { SubIssues } = await import('../src/issues/IssueFamily');
const { WorkspaceContext } = await import('../src/shell/workspace');

const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspace = {
  workspace: { _id: 'w1', name: 'Verify' },
  me: { _id: 'm1', kind: 'human', role: 'owner' },
  perms,
  projects: [{ project: { _id: 'p1', name: 'Launch', key: 'LAU', color: '#4f46e5' }, perms }],
  channels: [],
  folders: [],
} as never;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('on a phone a row with no assignee reserves no avatar cell; one with an assignee shows the avatar', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w1/p/p1/issues'] },
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(
            Routes,
            null,
            createElement(Route, { path: '/w/:workspaceId/p/:projectId/issues', element: createElement(IssuesPage) }),
          ),
        ),
      ),
    ),
  );
  const row = (title: string) =>
    [...host.querySelectorAll('[data-slot=list-row]')].find((r) => r.textContent?.includes(title));
  expect(row('Assigned issue')).toBeDefined();
  expect(row('Nobody has this one')).toBeDefined();
  const cells = row('Assigned issue')!.querySelectorAll('[data-slot=row-trailing-cell]');
  expect(cells).toHaveLength(1);
  expect(cells[0].querySelector('[data-slot=avatar]')?.textContent).toBe('VO');
  expect(row('Nobody has this one')!.querySelector('[data-slot=row-trailing]')).toBeNull();
});

test('a sub-issue with nobody on it reserves no avatar cell either', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(SubIssues, {
            issue: { _id: 'i9', projectId: 'p1', children: { total: 2, done: 0 } } as never,
            issueKey: 'LAU-9',
            issuesPath: '/w/w1/p/p1/issues',
            adding: false,
            onAdding: () => {},
          }),
        ),
      ),
    ),
  );
  const row = (title: string) =>
    [...host.querySelectorAll('[data-slot=list-row]')].find((r) => r.textContent?.includes(title));
  expect(row('Assigned issue')?.querySelector('[data-slot=row-trailing] [data-slot=avatar]')).not.toBeNull();
  expect(row('Nobody has this one')).toBeDefined();
  expect(row('Nobody has this one')!.querySelector('[data-slot=row-trailing]')).toBeNull();
});
