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
const { LEGAL_PAGES } = await import('../shared/legal');

afterEach(() => {
  auth.signedIn = false;
  legal.live = false;
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function show(path: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(App))));
  const text = container.textContent ?? '';
  await act(() => root.unmount());
  return text;
}

test.each(LEGAL_PAGES.map((p) => `/${p.slug}`))('%s is not served, signed out or in', async (path) => {
  expect(await show(path)).toBe('Sign in');
  auth.signedIn = true;
  const signedIn = await show(path);
  expect(signedIn).not.toContain('Accept the Terms');
  expect(signedIn).toContain('This page does not exist');
});

test('nobody signed in is asked to accept the Terms while the switch is off, and everyone is once it is on', async () => {
  auth.signedIn = true;
  const off = await show('/no-such-page');
  expect(off).not.toContain('Accept the Terms');
  expect(off).toContain('This page does not exist');
  legal.live = true;
  expect(await show('/no-such-page')).toBe('Accept the Terms');
});
