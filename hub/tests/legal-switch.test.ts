// @vitest-environment happy-dom
// While the legal pages are off (LEGAL_LIVE false in shared/legal.ts, as production is until the lawyer review), a
// production build has no public pages and asks nobody to accept the Terms: nothing is written to an account. Once
// on, the Terms come first. The switch is set here, so this holds whichever way shared/legal.ts sets it;
// tests/pricing.test.ts holds the real value off.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

const auth = vi.hoisted(() => ({ signedIn: false }));
const legal = vi.hoisted(() => ({ live: false }));

vi.mock('../src/backend/react', () => {
  const backend = {};
  const ensure = async () => {};
  return {
    useConvex: () => backend,
    // The not-answering bar on the loading screen: the home answers here.
    useHomeAnswering: () => ({ answering: true, retry: () => {} }),
    useConvexAuth: () => ({ isAuthenticated: auth.signedIn, isLoading: false }),
    useMutation: () => ensure,
    // An account that has never accepted any Terms.
    useQuery: () => ({ terms: undefined }),
  };
});
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../src/lib/prefetch', () => ({ prefetchData: vi.fn(), prefetchRoute: vi.fn() }));
vi.mock('../src/pages/Landing', () => ({ Landing: () => null }));
vi.mock('../src/pages/SignIn', () => ({ SignIn: () => 'Sign in', AlreadySignedIn: () => null }));
vi.mock('../src/pages/TermsGate', () => ({ TermsGate: () => 'Accept the Terms' }));
// The pages and their routes are decided once, when the app loads: off, as in a production build with the switch off.
vi.mock('../src/lib/legal', () => ({ legalShown: false }));
// The Terms are asked for as each screen draws, so this one can change between tests.
vi.mock('../shared/legal', async (actual) => ({
  ...(await actual<typeof import('../shared/legal')>()),
  get LEGAL_LIVE() {
    return legal.live;
  },
}));

const { App } = await import('../src/app/App');
const { HomesContext } = await import('../src/homes/context');
const { HELD_PAGES, LEGAL_PAGES } = await import('../shared/legal');

afterEach(() => {
  auth.signedIn = false;
  legal.live = false;
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** `path` in the app: outside any home (os.krnl.studio), or in the desktop window on its Local home or a remote one. */
async function visit(path: string, where: 'web' | 'local' | 'remote' = 'web') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (where !== 'web') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = where === 'local' ? { id: 'local', hostType: 'local' } : { id: 'vps-1', hostType: 'vps' };
  const app = createElement(MemoryRouter, { initialEntries: [path] }, createElement(App));
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => {
    root.render(where === 'web' ? app : createElement(HomesContext.Provider, { value: { home } as never }, app));
    // The held pages' screen is loaded on demand: let it arrive.
    await import('../src/pages/NotPublished');
  });
  const text = container.textContent ?? '';
  const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  await act(() => root.unmount());
  return { text, hrefs };
}

const show = async (path: string, where?: 'web' | 'local' | 'remote') => (await visit(path, where)).text;

const held = new Set<string>(HELD_PAGES);

test.each(LEGAL_PAGES.filter((p) => !held.has(p.slug)).map((p) => `/${p.slug}`))(
  '%s is not served, signed out or in',
  async (path) => {
    expect(await show(path)).toBe('Sign in');
    auth.signedIn = true;
    const signedIn = await show(path);
    expect(signedIn).not.toContain('Accept the Terms');
    expect(signedIn).toContain('This page does not exist');
  },
);

test.each(HELD_PAGES.map((slug) => `/${slug}`))('%s says it is not published yet, signed out or in', async (path) => {
  for (const signedIn of [false, true]) {
    auth.signedIn = signedIn;
    const text = await show(path);
    expect(text).toContain('not published yet');
    expect(text).toContain('Go to KRNL OS');
    expect(text).not.toMatch(/Sign in|This page does not exist|Accept the Terms|Draft for review/);
  }
});

test('the download page still points at the releases while it is held', async () => {
  const { hrefs } = await visit('/download');
  expect(hrefs).toContain('https://github.com/KRNL-Studio/krnl-os-releases/releases');
  expect(hrefs).toContain('/');
});

test('nobody signed in is asked to accept the Terms while the switch is off, and everyone is once it is on', async () => {
  auth.signedIn = true;
  const off = await show('/no-such-page');
  expect(off).not.toContain('Accept the Terms');
  expect(off).toContain('This page does not exist');
  legal.live = true;
  expect(await show('/no-such-page')).toBe('Accept the Terms');
});

test("the desktop app never asks its one local user to accept the Terms: they are the hosted service's", async () => {
  auth.signedIn = true;
  legal.live = true;
  const local = await show('/no-such-page', 'local');
  expect(local).not.toContain('Accept the Terms');
  expect(local).toContain('This page does not exist');
  // A remote home in the same window is a service, with its Terms.
  expect(await show('/no-such-page', 'remote')).toBe('Accept the Terms');
  vi.unstubAllGlobals();
  expect(await show('/no-such-page')).toBe('Accept the Terms');
});
