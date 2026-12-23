import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

let browser: Window;
let root: Root;
const fetcher = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  browser = new Window({ url: 'https://home.example/' });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', browser.document);
  vi.stubGlobal('sessionStorage', browser.sessionStorage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetcher.mockReset());
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(path: string, homeAuth?: string, signedIn = false, expiresAt = Number.MAX_SAFE_INTEGER) {
  browser.happyDOM.setURL(new URL(path, browser.location.origin).href);
  const reload = vi.spyOn(browser.location, 'reload').mockImplementation(() => {});
  fetcher.mockResolvedValueOnce(
    Response.json(
      signedIn
        ? { homeAuth, user: { id: 'owner' }, accessToken: 'fixture', expiresAt }
        : { homeAuth, user: null },
      { status: signedIn ? 200 : 401 },
    ),
  );
  const { AuthProvider, useAuth } = await import('../desktop/authkit');
  let auth!: ReturnType<typeof useAuth>;
  function Probe() {
    auth = useAuth();
    return null;
  }
  await act(async () => root.render(createElement(AuthProvider, { children: createElement(Probe) })));
  return { reload, auth, now: () => auth };
}

test.each(['/', '/w/one/inbox?tab=all', '/connect/mcp?state=a%2Bb+c%26%3D&scope=read'])(
  'a lost token session asks the core for the same page at %s',
  async (path) => {
    const { reload, auth } = await open(path, 'token');
    expect(reload).toHaveBeenCalledOnce();
    expect(browser.location.pathname + browser.location.search).toBe(path);
    expect(auth.isLoading).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('/api/auth/token');
  },
);

test('an open token home asks the core for sign-in only when its session ends', async () => {
  const { reload, auth } = await open('/w/one/inbox', 'token', true);
  expect(reload).not.toHaveBeenCalled();
  expect(auth.user?.id).toBe('owner');
  const replace = vi.spyOn(browser.location, 'replace').mockImplementation(() => {});
  await act(() => auth.expire?.());
  expect(replace).toHaveBeenCalledExactlyOnceWith('/auth/sign-in?return=%2Fw%2Fone%2Finbox');
});

test.each(['workos', undefined])('other cores keep their signed-out routes (%s)', async (mode) => {
  const { reload, auth } = await open('/connect/mcp', mode);
  expect(reload).not.toHaveBeenCalled();
  expect(auth.isLoading).toBe(false);
  expect(auth.user).toBeNull();
  if (!mode) expect(auth.mcpHandoff?.inWindow).toBe(false);
});

test('a tab nobody is at renews its token as a timer does, and a sleeping workspace signs nobody out', async () => {
  const minutes = (n: number) => n * 60_000;
  vi.useFakeTimers({ toFake: ['Date'], now: minutes(100) });
  try {
    const { auth, now } = await open('/w/one/inbox', 'workos', true, minutes(110));
    const background = () => new Headers(fetcher.mock.lastCall![1]!.headers).get('x-krnl-background');
    expect(background()).toBeNull();

    vi.setSystemTime(minutes(111));
    const asleep = { status: 503, headers: { 'x-krnl-asleep': '1' } };
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'waking' } }, asleep));
    await act(async () => expect(await auth.getAccessToken()).toBeNull());
    expect(background()).toBe('1');
    expect(now().user?.id).toBe('owner');

    browser.dispatchEvent(new browser.Event('keydown'));
    const again = { user: { id: 'owner' }, accessToken: 'second', expiresAt: minutes(121) };
    fetcher.mockResolvedValueOnce(Response.json(again));
    await act(async () => expect(await auth.getAccessToken()).toBe('second'));
    expect(background()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

const PAGE = '/w/one/issues?tab=all';
const signedIn = (token: string) => Response.json({ user: { id: 'owner' }, accessToken: token, expiresAt: Number.MAX_SAFE_INTEGER });

test.each([
  ['a restart', () => Promise.resolve(new Response('Workspace unavailable.', { status: 503 }))],
  ['a broken connection', () => Promise.reject(new TypeError('Failed to fetch'))],
])('%s signs nobody out: the page goes on loading until the core answers', async (_, answer) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fetcher.mockImplementationOnce(answer).mockImplementationOnce(answer);
    const { now } = await open(PAGE, 'workos', true);
    expect(now().isLoading).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(now().isLoading).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(now().isLoading).toBe(false);
    expect(now().user?.id).toBe('owner');

    // The same while the page is open.
    fetcher.mockImplementationOnce(answer);
    await act(async () => expect(await now().getAccessToken({ forceRefreshToken: true })).toBeNull());
    expect(now().user?.id).toBe('owner');
    fetcher.mockResolvedValueOnce(signedIn('second'));
    await act(async () => expect(await now().getAccessToken({ forceRefreshToken: true })).toBe('second'));

    // A refusal does end it.
    fetcher.mockResolvedValueOnce(new Response('Sign in again from KRNL Cloud.', { status: 401 }));
    await act(async () => expect(await now().getAccessToken({ forceRefreshToken: true })).toBeNull());
    expect(now().user).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('the first script asks who is here only where somebody was, and the app takes its answer', async () => {
  vi.stubGlobal('localStorage', browser.localStorage);
  const { askGrantEarly } = await import('../src/lib/grant');
  askGrantEarly();
  expect(fetcher).not.toHaveBeenCalled();

  browser.localStorage.setItem('krnl.grant', '1');
  fetcher.mockResolvedValueOnce(signedIn('early'));
  askGrantEarly();
  const { now } = await open(PAGE, 'workos', true);
  expect(await now().getAccessToken()).toBe('early');
  expect(fetcher).toHaveBeenCalledOnce();

  // The next one is asked afresh, and a refusal means there is nothing to ask for early.
  await act(async () => expect(await now().getAccessToken({ forceRefreshToken: true })).toBe('fixture'));
  expect(browser.localStorage.getItem('krnl.grant')).toBe('1');
  fetcher.mockResolvedValueOnce(new Response('Sign in again from KRNL Cloud.', { status: 401 }));
  await act(async () => expect(await now().getAccessToken({ forceRefreshToken: true })).toBeNull());
  expect(browser.localStorage.getItem('krnl.grant')).toBeNull();
});

test('a tab left signed out opens again when another tab signs in', async () => {
  const { now } = await open(PAGE, 'workos');
  expect(now().isLoading).toBe(false);
  expect(now().user).toBeNull();
  const told = (newValue: string | null) =>
    act(async () => browser.dispatchEvent(new browser.StorageEvent('storage', { key: 'krnl.grant', newValue })));
  await told(null);
  expect(fetcher).toHaveBeenCalledOnce();
  fetcher.mockResolvedValueOnce(signedIn('elsewhere'));
  await told('1');
  expect(now().user?.id).toBe('owner');
  // One that is signed in has nothing to ask.
  await told('1');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('a page that loads offline asks again as soon as the connection is back', async () => {
  fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const { now } = await open(PAGE, 'workos', true);
  expect(now().isLoading).toBe(true);
  await act(async () => browser.dispatchEvent(new browser.Event('online')));
  expect(now().user?.id).toBe('owner');
});

test.each([
  ['/', '/auth/sign-in'],
  [PAGE, '/auth/sign-in?return=%2Fw%2Fone%2Fissues%3Ftab%3Dall'],
])('signing in comes back to %s', async (path, to) => {
  const { now } = await open(path, 'workos');
  const assign = vi.spyOn(browser.location, 'assign').mockImplementation(() => {});
  now().signIn();
  expect(assign).toHaveBeenCalledExactlyOnceWith(to);
});
