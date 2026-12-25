// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

const auth = vi.hoisted(() => ({ signedIn: false, ensure: async () => {} }));
const legal = vi.hoisted(() => ({ live: false }));

vi.mock('../src/backend/react', () => {
  const backend = {};
  const ensure = () => auth.ensure();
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
// The print paints on a canvas, which this browser does not draw.
vi.mock('../src/world/LivingPrint', () => ({ LivingPrint: () => null }));
vi.mock('../src/lib/prefetch', () => ({ prefetchData: vi.fn(), prefetchRoute: vi.fn(), warmLinks: () => () => {} }));
vi.mock('../src/pages/SignIn', () => ({ SignIn: () => 'Sign in', Entrance: () => 'Sign in', AlreadySignedIn: () => null }));
vi.mock('../src/pages/TermsGate', () => ({ TermsGate: () => 'Accept the Terms' }));
// Use production routing, where the guides and download page are held.
vi.stubEnv('DEV', false);
// The Terms are asked for as each screen draws, so this one can change between tests.
vi.mock('../shared/legal', async (actual) => ({
  ...(await actual<typeof import('../shared/legal')>()),
  get REQUIRE_TERMS_ACCEPTANCE() {
    return legal.live;
  },
}));

const { App } = await import('../src/app/App');
const { HomesContext } = await import('../src/homes/context');
const { HELD_PAGES, LEGAL_PAGES } = await import('../shared/legal');

afterEach(() => {
  auth.signedIn = false;
  auth.ensure = async () => {};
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
    await Promise.all([import('../src/pages/NotPublished'), import('../src/pages/Legal')]);
  });
  const text = container.textContent ?? '';
  const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  await act(() => root.unmount());
  return { text, hrefs };
}

const show = async (path: string, where?: 'web' | 'local' | 'remote') => (await visit(path, where)).text;

const held = new Set<string>(HELD_PAGES);

const VERSIONS: Record<string, string> = {
  privacy: 'Version 9. 25 December 2026.',
  terms: 'Version 5. 23 December 2026.',
  pricing: 'Version 5. 23 December 2026.',
  refunds: 'Version 4. 23 December 2026.',
  security: 'Version 7. 25 December 2026.',
  dpa: 'Version 5. 24 December 2026.',
  contact: 'Version 3. 23 December 2026.',
};

/* The start of the SHA-256 of each part of the founder's name. krnl-cloud's ui/tests.rs holds the same against every page it serves. */
const FOUNDER = ['4320472dca0d474b', '0e8471cfa0858f96'];

/* Every name and place a policy may mention in the middle of a sentence. A person, a town or a street is never one of them. */
const NAMES = new Set(
  `AI AIs API Act Addendum Anthropic Apple Asia Board Cancellation ChatGPT Claude Clauses Cloudflare Code Codex Contractual Data Delhi Digital
  Dodo EU Fly Functional GDPR GST GitHub Google HTTPS History IP Inbox India Intel KRNL License Linux New OpenAI Payments Personal Policy
  Pricing Privacy Processing Protection R2 Resend Service Settings Sheet Singapore Solo Source States Sur TLS Team Terms Turnstile UK US Ubuntu United
  VAT WorkOS`.split(/\s+/),
);

test('no page of ours names the person behind the studio, or says where they are', () => {
  const policies = import.meta.glob<string>('../src/pages/legal/*.md', { query: '?raw', import: 'default', eager: true });
  const others = import.meta.glob<string>(['../src/pages/legal/docs/*.md', '../src/pages/landing/**/*.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });
  const pages = { ...policies, ...others };
  expect(Object.keys(policies).length).toBeGreaterThan(6);
  expect(Object.keys(pages).length).toBeGreaterThan(20);
  for (const [name, page] of Object.entries(pages)) {
    expect(page.toLowerCase(), name).not.toMatch(/sole propriet|trading as|postal address/);
    const words = new Set(page.toLowerCase().split(/[^\p{L}\p{N}]+/u));
    expect([...words].some((word) => FOUNDER.includes(createHash('sha256').update(word).digest('hex').slice(0, 16))), name).toBe(false);
  }
  for (const [name, page] of Object.entries(policies)) {
    const prose = page.replace(/^\*Version .*$/m, '').replace(/\]\([^)]*\)/g, ']');
    expect(prose, name).not.toMatch(/\b\d{3} ?\d{3}\b/); // a postcode
    const named = [...prose.matchAll(/(?<=[a-z\d,;] )[A-Z][A-Za-z\d]+/g)].map(([word]) => word);
    expect(named.filter((word) => !NAMES.has(word)), name).toEqual([]);
  }
});

test.each(LEGAL_PAGES.filter((p) => !held.has(p.slug)))('/$slug is public with or without a session', async ({ slug, title }) => {
  for (const signedIn of [false, true]) {
    auth.signedIn = signedIn;
    legal.live = signedIn;
    const { text, hrefs } = await visit(`/${slug}`);
    expect(text).toContain(title);
    expect(text).toContain(VERSIONS[slug] ?? 'Version 2. 19 December 2026.');
    expect(text).not.toMatch(/draft|status:|covers:|Accept the Terms/i);
    expect(hrefs).toContain('/terms');
    expect(hrefs).not.toContain('/download');
    if (slug === 'privacy') expect(text).toContain('We keep billing records for as long as tax law requires.');
    if (['privacy', 'security', 'dpa'].includes(slug)) {
      expect(text).toContain('traffic between you and KRNL Cloud, which it decrypts to pass on');
      expect(text).toMatch(/Nobody at KRNL Studio opens (it|your workspace) unless an owner or admin allows a visit\./);
    }
    if (['privacy', 'security'].includes(slug)) expect(text).toContain('we save what changed about every 30 seconds, encrypted. We also make a full backup about every 6 hours while things are changing, sooner when a lot changes, and at least once a day, and keep the latest 24.');
  }
});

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

test('someone the core already knows sees the app in a new browser before their row is ensured', async () => {
  auth.signedIn = true;
  auth.ensure = () => new Promise(() => {});
  expect(await show('/no-such-page')).toContain('This page does not exist');
});
