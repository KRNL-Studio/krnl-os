// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const projects: Record<string, string> = { p1: 'Alpha', p2: 'Beta' };

vi.mock('../src/backend/react', () => ({
  useQuery: (_: unknown, args: unknown) => (args === 'skip' ? undefined : { product: null, canManage: true, available: true, provisioning: null }),
  useAction: () => vi.fn(),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1', name: 'W' }, projects: [] }),
  useProject: (id: string) => ({ project: { _id: id, name: projects[id] }, perms: { docs: 'edit' } }),
}));
vi.mock('../src/shell/PageHeader', () => ({ PageHeader: () => null, PageBody: () => null, PageSection: () => null }));
vi.mock('../src/shell/crumbs', () => ({ homeCrumb: () => ({ label: 'Home' }) }));
vi.mock('../src/productDocs/LinkTokenDialog', () => ({
  LinkTokenDialog: ({ projectId }: { projectId: string }) => createElement('div', { role: 'dialog' }, `Link docs for ${projectId}`),
}));
vi.mock('../src/productDocs/EnableDocsDialog', () => ({ EnableDocsDialog: () => null }));

const { ProductDocsPage } = await import('../src/productDocs/ProductDocsPage');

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

test('a docs dialog opened for one project does not follow to the next project', async () => {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/p/p1/product-docs'] },
        createElement(Nav),
        createElement(Routes, null, createElement(Route, { path: '/p/:projectId/product-docs', element: createElement(ProductDocsPage) })),
      ),
    ),
  );
  const setUp = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Set up product docs'));
  expect(setUp).toBeDefined();
  await act(async () => setUp!.click());
  expect(host.querySelector('[role="dialog"]')?.textContent).toBe('Link docs for p1');

  await act(async () => void navigate('/p/p2/product-docs'));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain('Set up product docs');
});
