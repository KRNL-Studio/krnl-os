// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { InboxRowProps } from '../src/inbox/Rows';

// How many times the Inbox draws each of its rows. A row is the dearest thing on the page, and every one was drawn
// twice on opening it and again for each J: 350 ms in one frame on a slow machine. This counts work, not time.
const inbox = vi.hoisted(() => ({ open: [] as unknown[], none: [] as unknown[] }));
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(vi.fn(), { withOptimisticUpdate: () => vi.fn() }),
  useAction: () => vi.fn(),
  useConvex: () => ({}),
  useQuery: (_: unknown, args: { done?: boolean }) => ('done' in args ? (args.done ? inbox.none : inbox.open) : inbox.none),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1', name: 'W' }, projects: [], channels: [], me: { _id: 'me', role: 'member', name: 'Sam Lee' } }),
  useShellActions: () => ({}),
  isAdmin: () => false,
}));
vi.mock('../src/shell/locality', () => ({ useLocality: () => ({ local: false }) }));
vi.mock('../src/inbox/Rows', async (original) => {
  const real = await original<typeof import('../src/inbox/Rows')>();
  const InboxRow = (p: InboxRowProps) => {
    drawn.push(p.items[0].n._id);
    return createElement(real.InboxRow, p);
  };
  return { ...real, InboxRow };
});
const { Inbox } = await import('../src/inbox/Inbox');

const item = (id: string) => ({ n: { _id: id, kind: 'mention', title: `Title ${id}`, _creationTime: Date.now() }, source: { key: id, name: id } });

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let measured: string[];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Asking how tall something is in the middle of drawing makes the browser lay the page out there and then.
  measured = [];
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.closest('.inbox-list')) measured.push(this.dataset.thing ?? this.className);
    return 900;
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The rows drawn by what `run` does, in order. */
async function drawnBy(run: () => void) {
  drawn.length = 0;
  await act(async () => run());
  return [...drawn].sort();
}
const page = () => root.render(createElement(MemoryRouter, null, createElement(Inbox)));
const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const openRow = () => host.querySelector('[data-active]')?.closest('[data-thing]')?.getAttribute('data-thing');

test('the Inbox draws a row once, and again only when that row changes', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  inbox.open = ids.map(item);
  expect(await drawnBy(page)).toEqual(ids);
  // The browser says how tall they are, once, when it has laid them out.
  expect(measured).toEqual([]);

  // J opens the first, then the next: only the two that change are drawn.
  expect(await drawnBy(() => press('j'))).toEqual(['a']);
  expect(openRow()).toBe('a');
  expect(await drawnBy(() => press('j'))).toEqual(['a', 'b']);
  expect(openRow()).toBe('b');

  // A tick is that row's.
  expect(await drawnBy(() => host.querySelector<HTMLElement>('[aria-label="Select Title d"]')!.click())).toEqual(['d']);

  // One leaves and one arrives: the others stand as they are.
  inbox.open = [item('g'), ...inbox.open.slice(0, 5)];
  expect(await drawnBy(page)).toEqual(['g']);
});

test('two issues of one name have rows and controls that say which is which', async () => {
  const named = (id: string, title: string) => ({ ...item(id), n: { ...item(id).n, kind: 'assigned', title } });
  inbox.open = [named('a', 'LAU-5 Send the invite'), named('b', 'LAU-6 Send the invite'), named('c', 'LAU-7 Book the hall')];
  await drawnBy(page);
  const names = [...host.querySelectorAll('[aria-label^="Select "]')].map((box) => box.getAttribute('aria-label'));
  expect(names).toHaveLength(3);
  expect(new Set(names).size).toBe(3);
  expect([...host.querySelectorAll('[data-slot=row-title-text] .sr-only')].map((which) => which.textContent)).toEqual([', item 1', ', item 2']);
});

test('the lines on screen are drawn first, and the few past its edge after them', async () => {
  // Drawn in one go with those, a first visit held a slow machine up for 117 to 183 ms.
  inbox.open = Array.from({ length: 40 }, (_, i) => item(`n${i}`));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  drawn.length = 0;
  flushSync(page);
  const onScreen = drawn.length;
  // A row is 69 px, and the page's name is over the list.
  expect(onScreen).toBeLessThan(window.innerHeight / 69);
  await vi.waitFor(() => expect(drawn.length).toBe(onScreen + 3));
  expect(new Set(drawn).size).toBe(onScreen + 3);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
