// @vitest-environment happy-dom
// A Local home has one person, so a new view's "Who sees it" (Everyone or Only me) chose between the same one
// person. It is hidden there, and a new view is shared as by default. A hosted workspace keeps the choice.
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';

const place = vi.hoisted(() => ({ locality: 'hosted' as 'hosted' | 'local', open: null as unknown }));
vi.mock('@/shell/locality', () => ({ useLocality: () => place.locality }));
vi.mock('convex/react', async () => {
  const { getFunctionName } = await import('convex/server');
  return {
    useQuery: (query: Parameters<typeof getFunctionName>[0], args: unknown) =>
      args !== 'skip' && getFunctionName(query) === 'databases:open' ? place.open : undefined,
    useMutation: () => Object.assign(vi.fn(), { withOptimisticUpdate: () => vi.fn() }),
    useAction: () => vi.fn(),
    useConvex: () => ({ query: async () => ({}) }),
  };
});
// Any id is the shape of a database id here; the page's check of the shape is tested in tests/database-not-found.
vi.mock('@/lib/ids', async (original) => ({ ...(await original<object>()), isIdOf: () => true }));
vi.mock('@/auth', () => ({ useAuth: () => ({ getAccessToken: vi.fn() }) }));
// The view itself is not what this checks: its bar shows the page's tabs and the Add view button, and nothing else.
vi.mock('./ViewControls', () => ({ ViewControls: ({ lead }: { lead?: ReactNode }) => lead }));
vi.mock('./TableGrid', () => ({ TableGrid: () => null }));
vi.mock('./Views', () => ({ OtherViews: () => null }));
vi.mock('./useRows', () => ({
  useRows: () => ({ rows: [], metadata: { total: 0 }, offset: 0, hasMore: false, loading: false }),
}));

const { DatabasePage } = await import('./DatabasePage');

const workspace = {
  workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
  me: { _id: 'm1', kind: 'human', role: 'owner' },
  perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test.each([
  ['hosted', true],
  ['local', false],
] as const)('in a %s workspace, Add view offers Who sees it: %s', async (locality, offered) => {
  place.locality = locality;
  const databaseId = 'db1';
  place.open = {
    database: { _id: databaseId, workspaceId: 'w1', name: 'Leads', properties: [{ id: 'title', name: 'Name', type: 'title' }] },
    views: [{ _id: 'v1', databaseId, name: 'Table', type: 'table', config: {} }],
    canEdit: true,
    canComment: true,
  };
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[`/w/w1/databases/${databaseId}`]}>
        <WorkspaceContext value={workspace}>
          <Routes>
            <Route path="/w/:workspaceId/databases/:databaseId" element={<DatabasePage />} />
          </Routes>
        </WorkspaceContext>
      </MemoryRouter>,
    ),
  );
  const add = document.querySelector<HTMLButtonElement>('button[aria-label="Add view"]');
  expect(add, 'the Add view button').toBeTruthy();
  await act(async () => add!.click());
  expect(document.querySelector('[aria-label="View name"]'), 'the Add view panel').toBeTruthy();
  expect(!!document.querySelector('[aria-label="Who sees it"]')).toBe(offered);
});
