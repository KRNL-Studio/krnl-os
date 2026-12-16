// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/* A backend that has no App Pages, as the legacy hosted one: every question is a function it lacks. Each client
   counts what it was asked, so a test can see a page ask again or not. As the real client, it keeps its last answer
   to each question (one Error object) until a fresh one comes, and a fresh one comes after each ask. `next` is the
   backend's next answer: the same "not here", or, once the core has taken over, the value it now has. */
type Answer = { value: unknown; error: Error | null; loaded: boolean };
function legacy() {
  const asked: string[] = [];
  const last = new Map<string, Answer>();
  const notHere = (name: string): Answer => ({
    value: undefined,
    error: new Error(`Could not find public function for '${name}'`),
    loaded: true,
  });
  const backend = {
    asked,
    next: notHere,
    subscribe: (name: string, _args: unknown, changed: () => void) => {
      asked.push(name);
      queueMicrotask(() => {
        last.set(name, backend.next(name));
        changed();
      });
      return () => {};
    },
    // Nothing until the first answer comes, as the real client before its first fetch.
    current: (name: string) => last.get(name) ?? { value: undefined, error: null, loaded: false },
  };
  return backend;
}
let client = legacy();
vi.mock('convex/react', () => ({ useConvex: () => client }));

const { useAppPagesAvailable, useAppPages } = await import('../useAppPages');
const { forgetMissing, RECHECK_MS } = await import('../missing');

function Page() {
  const available = useAppPagesAvailable('w1');
  const pages = useAppPages('w1');
  return (
    <p>
      {available ? 'apps' : 'no apps'} {pages.length}
    </p>
  );
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
  forgetMissing();
  client = legacy();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A visit that does not check what the page shows: for answers other than "not here". */
async function visit2() {
  await act(async () => root.render(<Page />));
  await act(async () => root.render(null));
}

/** Opens the page, then leaves it, as moving from one page to the next does. */
async function visit() {
  await act(async () => root.render(<Page />));
  expect(host.textContent).toBe('no apps 0');
  await act(async () => root.render(null));
}

describe('a backend without App Pages is asked once, not on every page', () => {
  test('the second and later pages do not ask again', async () => {
    await visit();
    expect(client.asked.sort()).toEqual(['templates:list', 'uiPages:list']);
    await visit();
    await visit();
    expect(client.asked).toHaveLength(2);
  });

  test('another home is a new client, and it is asked', async () => {
    await visit();
    const first = client;
    client = legacy();
    await visit();
    expect(first.asked).toHaveLength(2);
    expect(client.asked).toHaveLength(2);
  });

  test('a backend updated under an open tab is asked again once the answer is old', async () => {
    await visit();
    vi.setSystemTime(Date.now() + RECHECK_MS - 1);
    await visit();
    expect(client.asked).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1);
    await visit();
    expect(client.asked).toHaveLength(4);
  });

  test('the network coming back asks again', async () => {
    await visit();
    window.dispatchEvent(new Event('online'));
    await visit();
    expect(client.asked).toHaveLength(4);
  });

  test('a tab waking after a while hidden asks again; a glance away does not', async () => {
    await visit();
    const hide = async (ms: number) => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      vi.setSystemTime(Date.now() + ms);
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    await hide(5_000);
    await visit();
    expect(client.asked).toHaveLength(2);
    await hide(60_000);
    await visit();
    expect(client.asked).toHaveLength(4);
  });

  test('once the core has taken over, the old answer the client still holds does not hide App Pages again', async () => {
    await visit();
    // The core now answers; the client still holds the old "not here" until its fresh answer comes.
    client.next = () => ({ value: [], error: null, loaded: true });
    window.dispatchEvent(new Event('online'));
    await act(async () => root.render(<Page />));
    expect(host.textContent).toBe('apps 0');
  });

  test('an error that is not a missing function is never remembered', async () => {
    client.next = () => ({ value: undefined, error: new Error('Server Error'), loaded: true });
    await visit2();
    await visit2();
    expect(client.asked).toHaveLength(4);
  });

  describe('a page already showing "not here" asks again by itself', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
    });

    /** Opens the page and keeps it open, showing "not here"; then the core takes over. */
    async function openPage() {
      await act(async () => root.render(<Page />));
      expect(host.textContent).toBe('no apps 0');
      expect(client.asked).toHaveLength(2);
      client.next = () => ({ value: [], error: null, loaded: true });
    }

    test('once the answer is old', async () => {
      await openPage();
      await act(async () => vi.advanceTimersByTime(RECHECK_MS - 1));
      expect(client.asked).toHaveLength(2);
      expect(host.textContent).toBe('no apps 0');
      await act(async () => vi.advanceTimersByTime(1));
      expect(client.asked).toHaveLength(4);
      expect(host.textContent).toBe('apps 0');
    });

    test('when the network comes back', async () => {
      await openPage();
      await act(async () => window.dispatchEvent(new Event('online')));
      expect(client.asked).toHaveLength(4);
      expect(host.textContent).toBe('apps 0');
    });

    test('when the tab wakes after a while hidden', async () => {
      await openPage();
      await act(async () => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        vi.setSystemTime(Date.now() + 60_000);
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(client.asked).toHaveLength(4);
      expect(host.textContent).toBe('apps 0');
    });

    test('and stops listening once it has left', async () => {
      await openPage();
      await act(async () => root.render(null));
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => vi.advanceTimersByTime(RECHECK_MS));
      expect(client.asked).toHaveLength(2);
    });
  });
});
