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
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ setAttribute() {}, style: {} }),
    body: { appendChild: () => void state.overlays++ },
  });
  const listeners = new Map<string, (e: unknown) => void>();
  vi.stubGlobal('window', {
    location: { pathname: '/w/one/docs', href: 'http://127.0.0.1:47000/w/one/docs', reload: state.reload },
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
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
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
  expect(reloadForUpdate()).toBeTypeOf('function');
  // A second failed file while it waits asks nothing more.
  expect(reloadForUpdate()).toBeUndefined();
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
  expect(reloadForUpdate()).toBeTypeOf('function');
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
  expect(first.reloadForUpdate()).toBeTypeOf('function');
  await vi.advanceTimersByTimeAsync(0);
  expect(p.reload).toHaveBeenCalledTimes(1);
  expect(p.overlays).toBe(0);
  // The reloaded page fails again: the files really are missing, so it does not reload in a loop.
  vi.resetModules();
  const again = await import('../src/lib/chunkReload');
  await vi.advanceTimersByTimeAsync(59_999);
  expect(again.reloadForUpdate()).toBeUndefined();
  expect(p.reload).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  again.reloadForUpdate();
  await vi.advanceTimersByTimeAsync(0);
  expect(p.reload).toHaveBeenCalledTimes(2);
});

test('a failed preload alone (a prefetch on hover) arms no reload, and is left to reach whoever asked', async () => {
  // Every failed preload armed a reload, a prefetch too: a pointer passing over a sidebar link offline, then the home
  // answering, reloaded the page and threw away a message being typed. Cancelling it also made Vite swallow the error
  // and hand React.lazy nothing, so a page's panel could not say why it did not open.
  const p = page();
  const { installChunkReload } = await import('../src/lib/chunkReload');
  installChunkReload();
  expect(p.listeners.has('vite:preloadError')).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(p.heads).toBe(0);
  expect(p.reload).not.toHaveBeenCalled();
});

test('a page that really asked for a missing file still reloads once the home answers, and only once', async () => {
  const p = page();
  p.up = false;
  const { installChunkReload } = await import('../src/lib/chunkReload');
  installChunkReload();
  const failed = () => {
    const e = { reason: new TypeError('Failed to fetch dynamically imported module: /assets/MyIssues-abc.js'), preventDefault: vi.fn() };
    p.listeners.get('unhandledrejection')!(e);
    return e;
  };
  expect(failed().preventDefault).toHaveBeenCalled();
  failed();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(p.reload).not.toHaveBeenCalled();
  p.up = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(p.reload).toHaveBeenCalledTimes(1);
});

test('a hanging HEAD gives way to another probe, with the same reload safeguards', async () => {
  const p = page();
  const aborted = vi.fn();
  vi.mocked(fetch).mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => {
      aborted();
      reject(new Error('timed out'));
    });
  }));
  const { reloadForUpdate } = await import('../src/lib/chunkReload');
  reloadForUpdate();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(aborted).toHaveBeenCalledOnce();
  expect(p.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(p.reload).toHaveBeenCalledOnce();
});

test('an unhandled rejection is reported once without a reload or an overlay', async () => {
  const p = page();
  const send = vi.fn().mockResolvedValue(new Response());
  vi.stubGlobal('fetch', send);
  const { installChunkReload } = await import('../src/lib/chunkReload');
  installChunkReload();
  const event = { reason: new Error('Uncaught failure'), preventDefault: vi.fn() };
  p.listeners.get('unhandledrejection')!(event);
  p.listeners.get('unhandledrejection')!(event);
  await vi.dynamicImportSettled();
  expect(send).toHaveBeenCalledExactlyOnceWith('/api/client-error', expect.objectContaining({
    body: expect.stringContaining('Error: Uncaught failure'),
  }));
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(p.reload).not.toHaveBeenCalled();
  expect(p.overlays).toBe(0);
});
