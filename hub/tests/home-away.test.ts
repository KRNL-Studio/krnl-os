// @vitest-environment happy-dom
// A page file that fails while the home is not answering is no update. The last error screen said "KRNL OS was
// updated. Reloading" with no way out for the whole outage, and a failed first file left the window blank. Both now
// say the home is not answering, with Try again, and reload once it answers. Time is faked.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const reloadForUpdate = vi.fn(() => true);
vi.mock('../src/lib/chunkReload', async (real) => ({
  ...(await real<typeof import('../src/lib/chunkReload')>()),
  reloadForUpdate: () => reloadForUpdate(),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { ErrorBoundary } = await import('../src/ErrorBoundary');
const { HomeAway } = await import('../src/shell/HomeAway');

/** The home behind this page's address: `up`, `down` (refused at once), or `hangs` (never answers). */
const home = { state: 'down' as 'up' | 'down' | 'hangs', heads: [] as number[] };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  home.state = 'down';
  home.heads = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD');
      home.heads.push(Date.now());
      if (home.state === 'up') return Promise.resolve(new Response(null, { status: 200 }));
      if (home.state === 'down') return Promise.reject(new TypeError('Failed to fetch'));
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  delete (window as { __KRNL_LOCAL__?: unknown }).__KRNL_LOCAL__;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  reloadForUpdate.mockClear();
});

const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
const text = () => host.textContent ?? '';
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name);

function MissingFile(): never {
  throw new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:47000/assets/Docs-abc.js');
}

test('a page file that fails while the home is away says it is not answering, never that KRNL OS was updated', async () => {
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(MissingFile))));
  await flush();
  expect(reloadForUpdate).toHaveBeenCalled();
  expect(host.querySelector('h1')?.textContent).toBe('Cannot reach the server');
  expect(text()).not.toContain('updated');
  expect(button('Try again')).toBeTruthy();
});

test('in the desktop window the words are the app on this computer', async () => {
  (window as { __KRNL_LOCAL__?: unknown }).__KRNL_LOCAL__ = true;
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(MissingFile))));
  await flush();
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS on this computer is not running, or is still starting');
});

test('while the home is asked the screen says nothing, and a home that hangs is away after five seconds', async () => {
  home.state = 'hangs';
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(MissingFile))));
  await flush();
  expect(text()).toBe('');
  expect(host.querySelector('[aria-busy="true"]')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(4_900));
  expect(text()).toBe('');
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(host.querySelector('h1')?.textContent).toBe('Cannot reach the server');
});

test('after a deploy, with the home answering, the screen says KRNL OS was updated, as before', async () => {
  home.state = 'up';
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(MissingFile))));
  await flush();
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS was updated. Reloading');
});

test('the away screen asks again by itself, with pauses that grow to ten seconds, and reloads once the home answers', async () => {
  const reload = vi.fn();
  await act(() => root.render(createElement(HomeAway, { reload })));
  const start = Date.now();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  // 1, 2, 4, 8, then every 10 s.
  expect(home.heads.map((t) => t - start)).toEqual([1_000, 3_000, 7_000, 15_000, 25_000, 35_000, 45_000, 55_000]);
  expect(reload).not.toHaveBeenCalled();
  home.state = 'up';
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(reload).toHaveBeenCalledOnce();
});

test('Try again asks at once, and asks once even when pressed during an ask', async () => {
  const reload = vi.fn();
  await act(() => root.render(createElement(HomeAway, { reload })));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  const before = home.heads.length;
  home.state = 'hangs';
  await act(async () => button('Try again')!.click());
  expect(home.heads).toHaveLength(before + 1);
  // Disabled while it asks, but it keeps the focus.
  expect(button('Try again')!.getAttribute('aria-disabled')).toBe('true');
  home.state = 'up';
  await act(async () => button('Try again')!.click());
  expect(home.heads).toHaveLength(before + 1);
  // The hung ask gives up after five seconds and says so; the next comes a second later.
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(button('Try again')!.getAttribute('aria-disabled')).not.toBe('true');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Still not answering. Trying again by itself.');
  expect(reload).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(reload).toHaveBeenCalledOnce();
});

test('the away screen takes the focus from the page it replaced, and is read out', async () => {
  await act(() => root.render(createElement(HomeAway, { reload: vi.fn() })));
  expect(document.activeElement?.tagName).toBe('H1');
  expect(host.querySelector('main')?.getAttribute('role')).toBeNull();
  expect(host.querySelector('[role="alert"] h1')).toBeTruthy();
});
