// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// Each project has one board; the list answers for whichever project it is asked about.
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ refresh: vi.fn() }),
  useMutation: () => vi.fn(),
  useQuery: (_ref: unknown, args: { projectId?: string }) => ({
    canEdit: true,
    boards: [{ _id: `board-${args.projectId}`, name: `Plan ${args.projectId}`, cards: 1, updatedAt: 0, preview: [] }],
  }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/lib/prefetch', () => ({ prefetchBoards: () => undefined }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/boards/BoardThumbnail', () => ({ BoardThumbnail: () => null }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w', name: 'Studio' },
    projects: [{ project: { _id: 'a', name: 'Alpha' } }, { project: { _id: 'b', name: 'Beta' } }],
    folders: [],
    me: { role: 'owner' },
  }),
}));

const { BoardsPage } = await import('../src/boards/BoardsPage');

let root: ReturnType<typeof createRoot> | undefined;
let go: (to: string) => void = () => undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function Navigator() {
  go = useNavigate();
  return null;
}

test("a board ticked in one project is not still ticked after visiting another project's boards", () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  // The same route element serves every project, as the project page's nested Boards route does.
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w/p/a/boards'] },
        createElement(Navigator),
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/w/:workspaceId/p/:projectId/boards', element: createElement(BoardsPage) }),
        ),
      ),
    ),
  );
  const tick = () => host.querySelector<HTMLElement>('[aria-label="Select Plan a"]');
  expect(tick()).not.toBeNull();
  act(() => tick()!.click());
  expect(host.querySelector('[data-picked]')).not.toBeNull();

  act(() => go('/w/w/p/b/boards'));
  expect(host.textContent).toContain('Plan b');
  act(() => go('/w/w/p/a/boards'));
  expect(host.textContent).toContain('Plan a');
  expect(host.querySelector('[data-picked]')).toBeNull();
});
