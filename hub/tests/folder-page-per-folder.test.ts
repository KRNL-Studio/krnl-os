// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type Folder = { _id: string; name: string; projectId: string; parentId?: string };
const folders: Folder[] = [
  { _id: 'fa', name: 'Research', projectId: 'p1' },
  { _id: 'fb', name: 'Notes', projectId: 'p1', parentId: 'fa' },
];
const tree = {
  folders,
  byId: new Map(folders.map((f) => [f._id, f])),
  children: (id: string) => folders.filter((f) => f.parentId === id),
  within: (id: string) => new Set([id, ...folders.filter((f) => f.parentId === id).map((f) => f._id)]),
  locked: () => false,
};
const contents = [
  { kind: 'doc', id: 'd1', folderId: 'fa', title: 'Plan', updatedAt: 1 },
  { kind: 'doc', id: 'd2', folderId: 'fb', title: 'Draft', updatedAt: 1 },
];

vi.mock('../src/backend/react', () => ({ useQuery: () => contents, useMutation: () => vi.fn() }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1', name: 'W' }, projects: [] }),
  useProject: () => ({ project: { _id: 'p1', name: 'Alpha' }, perms: {} }),
  useCan: () => true,
}));
vi.mock('../src/shell/PageHeader', () => ({
  PageHeader: () => null,
  PageBody: ({ children }: { children?: ReactNode }) => createElement('main', null, children),
}));
vi.mock('../src/shell/crumbs', () => ({ homeCrumb: () => ({ label: 'Alpha' }) }));
vi.mock('../src/folders/model', () => ({
  useFolders: () => tree,
  useCanOrganise: () => false,
  useFileItem: () => vi.fn(),
  useDropItem: () => vi.fn(),
  dragRef: () => '',
  parseRef: () => null,
}));
vi.mock('../src/folders/FolderUI', () => ({
  FolderNameDialog: () => null,
  folderMoveItems: () => [],
  useFolderActions: () => ({ items: [], dialogs: null }),
}));
vi.mock('../src/issues/NewIssue', () => ({ NewIssueDialog: () => null }));
vi.mock('../src/chat/ChatPage', () => ({ NewChannel: () => null }));
vi.mock('../src/components/ItemsBar', () => ({
  ItemsBar: ({ picked }: { picked: unknown[] }) => createElement('div', { 'data-testid': 'items-bar' }, `${picked.length} selected`),
}));

const { FolderPage } = await import('../src/folders/FolderPage');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let navigate: NavigateFunction;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Nav() {
  navigate = useNavigate();
  return null;
}

test('ticks made in one folder are not there when that folder is opened again from a subfolder', async () => {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/p/p1/f/fa'] },
        createElement(Nav),
        createElement(Routes, null, createElement(Route, { path: '/p/:projectId/f/:folderId', element: createElement(FolderPage) })),
      ),
    ),
  );
  const bar = () => host.querySelector('[data-testid="items-bar"]');
  const tick = host.querySelector<HTMLElement>('[aria-label="Select Plan"]');
  expect(tick).not.toBeNull();
  await act(async () => tick!.click());
  expect(bar()?.textContent).toBe('1 selected');

  await act(async () => void navigate('/p/p1/f/fb'));
  expect(host.textContent).toContain('Draft');
  expect(bar()).toBeNull();

  await act(async () => void navigate(-1));
  expect(host.textContent).toContain('Plan');
  expect(bar()).toBeNull();
});
