// F16: a page's file that fails to load was taken for a deploy, and the tab reloaded at once. When the reason was a
// home that did not answer (a local core stopped), the reload landed on the browser's own error page, which never
// came back by itself. The reload now waits until the page's address answers again. Time is faked.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

function page() {
  const state = { up: true, status: 200, heads: 0, overlays: 0, reload: vi.fn(), listeners: new Map<string, (e: unknown) => void>() };
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
  });
  vi.stubGlobal('document', {
    getElementById: () => null,
    createElement: () => ({ setAttribute() {}, style: {} }),
    body: { appendChild: () => void state.overlays++ },
  });
  const listeners = new Map<string, (e: unknown) => void>();
  vi.stubGlobal('window', {
    location: { href: 'http://127.0.0.1:47000/w/one/docs', reload: state.reload },
    addEventListener: (type: string, fn: (e: unknown) => void) => void listeners.set(type, fn),
  });
  Object.assign(state, { listeners });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD');
      state.heads++;
      if (!state.up) throw new TypeError('Failed to fetch');
      return new Response(null, { status: state.status });
    }),
  );
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('a file that failed while the home was down reloads only once the page answers again', async () => {
  const p = page();
  p.up = false;
  const { reloadForUpdate } = await import('../src/lib/chunkReload');
  expect(reloadForUpdate()).toBe(true);
  // A second failed file while it waits asks nothing more.
  expect(reloadForUpdate()).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(p.reload).not.toHaveBeenCalled();
  // It kept asking, with pauses that grew: not every second for a minute.
  expect(p.heads).toBeGreaterThan(3);
  expect(p.heads).toBeLessThan(15);
  p.up = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(p.reload).toHaveBeenCalledTimes(1);
  // The home was away, not updated: the reload does not say "KRNL OS was updated".
  expect(p.overlays).toBe(0);
});

test('a proxy page or a server still starting (5xx) is not an answer yet', async () => {
  const p = page();
  p.status = 502;
  const { reloadForUpdate } = await import('../src/lib/chunkReload');
  expect(reloadForUpdate()).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(p.reload).not.toHaveBeenCalled();
  p.status = 200;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(p.reload).toHaveBeenCalledTimes(1);
  expect(p.overlays).toBe(0);
});

test('after a deploy it reloads at once, and not again within the minute', async () => {
  const p = page();
  const first = await import('../src/lib/chunkReload');
  expect(first.reloadForUpdate()).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(p.reload).toHaveBeenCalledTimes(1);
  expect(p.overlays).toBe(1);
  // The reloaded page fails again: the files really are missing, so it does not reload in a loop.
  vi.resetModules();
  const again = await import('../src/lib/chunkReload');
  expect(again.reloadForUpdate()).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(p.reload).toHaveBeenCalledTimes(1);
});

test("Vite's failed preload goes on to the page that asked, so its panel says why, and the reload still waits", async () => {
  // Cancelling the event made Vite swallow the error and hand React.lazy nothing, so the built app's panel said
  // "This page could not load" with Try again while offline, instead of saying it opens once you reconnect.
  const p = page();
  p.up = false;
  const { installChunkReload } = await import('../src/lib/chunkReload');
  installChunkReload();
  const event = { payload: new TypeError('Failed to fetch dynamically imported module: /assets/MyIssues-abc.js'), preventDefault: vi.fn() };
  p.listeners.get('vite:preloadError')!(event);
  expect(event.preventDefault).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(p.reload).not.toHaveBeenCalled();
  p.up = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(p.reload).toHaveBeenCalledTimes(1);
});
