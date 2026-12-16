// F16: a page's file that fails to load was taken for a deploy, and the tab reloaded at once. When the reason was a
// home that did not answer (a local core stopped), the reload landed on the browser's own error page, which never
// came back by itself. The reload now waits until the page's address answers again. Time is faked.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type Fake = { id: string; textContent: string; children: Fake[]; click?: () => void };

function page() {
  const state = { up: true, status: 200, heads: 0, overlays: 0, shown: new Map<string, Fake>(), reload: vi.fn() };
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
  });
  const element = (): Fake & Record<string, unknown> => {
    const el: Fake & Record<string, unknown> = {
      id: '',
      textContent: '',
      children: [],
      style: {},
      setAttribute() {},
      append: (...kids: Fake[]) => void el.children.push(...kids),
      addEventListener: (_: string, fn: () => void) => void (el.click = fn),
    };
    return el;
  };
  vi.stubGlobal('document', {
    getElementById: (id: string) => state.shown.get(id) ?? null,
    createElement: element,
    body: {
      appendChild: (el: Fake) => {
        state.shown.set(el.id, el);
        if (el.id === 'atlas-updating') state.overlays++;
      },
    },
  });
  vi.stubGlobal('window', { location: { href: 'http://127.0.0.1:47000/w/one/docs', reload: state.reload } });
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

test('while it waits the page says the home is not answering, and Try again asks at once', async () => {
  const p = page();
  p.up = false;
  const { reloadForUpdate } = await import('../src/lib/chunkReload');
  expect(reloadForUpdate()).toBe(true);
  await vi.advanceTimersByTimeAsync(10);
  // Before: "KRNL OS was updated. Reloading" with no way out, or a blank window at boot, for the whole outage.
  const away = p.shown.get('atlas-away');
  expect(away?.children.map((c) => c.textContent)).toEqual(['Cannot reach the server.', 'Try again']);
  // Waiting through the growing pauses, then Try again: it asks at once, not after the pause.
  await vi.advanceTimersByTimeAsync(20_000);
  const heads = p.heads;
  p.up = true;
  away!.children[1].click!();
  await vi.advanceTimersByTimeAsync(10);
  expect(p.heads).toBe(heads + 1);
  expect(p.reload).toHaveBeenCalledTimes(1);
});

test('in the desktop window the words are the app on this computer', async () => {
  const p = page();
  p.up = false;
  (window as unknown as Record<string, unknown>).__KRNL_LOCAL__ = { token: 't' };
  const { reloadForUpdate } = await import('../src/lib/chunkReload');
  reloadForUpdate();
  await vi.advanceTimersByTimeAsync(10);
  expect(p.shown.get('atlas-away')?.children[0].textContent).toBe('KRNL OS on this computer is not running, or is still starting.');
});
