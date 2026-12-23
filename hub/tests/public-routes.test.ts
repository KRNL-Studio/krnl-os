// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { App } from '../src/app/App';

const auth = vi.hoisted(() => ({ signedIn: false }));

vi.mock('../src/backend/react', () => {
  const backend = {};
  const ensure = async () => {};
  return {
    useConvex: () => backend,
    // The not-answering bar on the loading screen: the home answers here.
    useHomeAnswering: () => ({ answering: true, retry: () => {} }),
    useConvexAuth: () => ({ isAuthenticated: auth.signedIn, isLoading: false }),
    useMutation: () => ensure,
    useQuery: () => ({ terms: undefined }),
  };
});
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: null }) }));
// The print paints on a canvas, which this browser does not draw.
vi.mock('../src/world/LivingPrint', () => ({ LivingPrint: () => null }));
vi.mock('../src/lib/prefetch', () => ({ prefetchData: vi.fn(), prefetchRoute: vi.fn(), warmLinks: () => () => {} }));
vi.mock('../src/pages/SignIn', () => ({ SignIn: () => 'Sign in', Entrance: () => 'Sign in', AlreadySignedIn: () => null }));
vi.mock('../src/pages/TermsGate', () => ({ TermsGate: () => 'Accept the Terms' }));

const pages = [
  { path: '/docs', title: 'Getting started with KRNL Cloud', links: ['/pricing', '/docs/billing', '/docs/export'] },
  { path: '/docs/billing', title: 'KRNL Cloud billing', links: ['/refunds', '/terms', 'mailto:support@krnl.studio'] },
  {
    path: '/docs/export',
    title: 'Exporting your workspace and getting help',
    links: ['mailto:support@krnl.studio'],
    emailSupportOnly: true,
  },
  { path: '/contact', title: 'Contact', links: ['mailto:support@krnl.studio'], emailSupportOnly: true },
  {
    path: '/download',
    title: 'Download KRNL OS',
    links: ['https://github.com/KRNL-Studio/krnl-os-releases/releases/latest'],
  },
];

test.each(pages)('$path opens before sign-in or Terms acceptance', async ({ path, title, links, emailSupportOnly }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(App)));
      await import('../src/pages/Legal');
    });
    expect(container.querySelector('h1')?.textContent).toBe(title);
    for (const href of links) expect(container.querySelector(`main a[href="${href}"]`)).not.toBeNull();
    if (emailSupportOnly) expect(container.querySelector('main')?.textContent).not.toMatch(/chat in the app/i);
    for (const page of pages) expect(container.querySelector(`footer a[href="${page.path}"]`)).not.toBeNull();

    auth.signedIn = true;
    await act(async () => {
      root.render(createElement(MemoryRouter, { key: 'signed-in', initialEntries: [`${path}/`] }, createElement(App)));
    });
    expect(container.querySelector('h1')?.textContent).toBe(title);
  } finally {
    await act(() => root.unmount());
    auth.signedIn = false;
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
