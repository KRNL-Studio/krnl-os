// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/* A backend that has no App Pages, as the legacy hosted one: every question is a function it lacks. Each client
   counts what it was asked, so a test can see a page ask again or not. */
function legacy() {
  const asked: string[] = [];
  return {
    asked,
    subscribe: (name: string) => {
      asked.push(name);
      return () => {};
    },
    current: (name: string) => ({ value: undefined, error: new Error(`Could not find public function for '${name}'`), loaded: true }),
  };
}
let client = legacy();
vi.mock('convex/react', () => ({ useConvex: () => client }));

const { useAppPagesAvailable, useAppPages } = await import('../useAppPages');
const { forgetMissing, RECHECK_MS } = await import('../missing');

function Page() {
  const available = useAppPagesAvailable('w1');
  const pages = useAppPages('w1');
  return <p>{available ? 'apps' : 'no apps'} {pages.length}</p>;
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
});
