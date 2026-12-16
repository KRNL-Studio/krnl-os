// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// A phone, and a project with no board yet. A phone edits boards (KOB-89), so it can make one too.
let canEdit = true;
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ refresh: vi.fn() }),
  useMutation: () => vi.fn(),
  useQuery: () => ({ canEdit, boards: [] }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/lib/prefetch', () => ({ prefetchBoards: () => undefined }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('../src/boards/BoardThumbnail', () => ({ BoardThumbnail: () => null }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w', name: 'Studio' },
    projects: [{ project: { _id: 'a', name: 'Alpha' } }],
    folders: [],
    me: { role: 'owner' },
  }),
}));

const { BoardsPage } = await import('../src/boards/BoardsPage');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function boards() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w/p/a/boards'] },
        createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/p/:projectId/boards', element: createElement(BoardsPage) })),
      ),
    ),
  );
  return host;
}

test('on a phone an empty Boards offers New board, in the header and under its one line', () => {
  canEdit = true;
  const host = boards();
  expect(host.textContent).toContain('No boards yet');
  const named = [...host.querySelectorAll('button, a')].filter((b) => (b.getAttribute('aria-label') ?? b.textContent)?.includes('New board'));
  expect(named.length).toBe(2);
  expect(host.querySelector('[data-header-actions] [aria-label="New board"]')).not.toBeNull();
});

test('someone who cannot edit boards is offered none, on a phone as elsewhere', () => {
  canEdit = false;
  const host = boards();
  expect(host.textContent).toContain('No boards yet');
  expect([...host.querySelectorAll('button, a')].some((b) => /New board/.test(b.getAttribute('aria-label') ?? b.textContent ?? ''))).toBe(false);
});
