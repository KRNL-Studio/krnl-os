// @vitest-environment happy-dom
// The first visit to a place waited for its code. Once the first page has settled, the shell loads the others, one at a time.
import { getFunctionName as name } from 'convex/server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

const loads = vi.hoisted(() => [] as { name: string; done: () => void }[]);
vi.mock('../src/lib/lazyPages', () => {
  const place = (name: string) => ({ prefetch: () => {}, warm: () => new Promise<void>((done) => loads.push({ name, done })) });
  return new Proxy({}, { has: () => true, get: (_, name: string) => (name === 'then' ? undefined : place(name)) });
});
const { warmDocs, warmLinks, warmPlaces } = await import('../src/lib/prefetch');

const BASE = '/w/m570pc2nfafw9t8e6dc7v8p7xg8kc000';
const client = { prefetch: vi.fn() };
let idle: (() => void)[];
const rest = () => idle.splice(0).forEach((job) => job());
beforeEach(() => {
  vi.useFakeTimers();
  loads.length = 0;
  client.prefetch.mockClear();
  idle = [];
  vi.stubGlobal('requestIdleCallback', (job: () => void) => idle.push(job));
  vi.stubGlobal('cancelIdleCallback', () => (idle = []));
  document.body.innerHTML = '<main></main>';
});
let opened: () => void;
/** The shell of a workspace opens. */
const open = () => (opened = warmPlaces(client, BASE));
afterEach(() => {
  opened?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('it waits for the open page to finish loading, then takes one place at a time', async () => {
  const main = document.querySelector('main')!;
  main.innerHTML = '<div aria-busy="true"></div>';
  open();
  rest();
  expect(client.prefetch).not.toHaveBeenCalled();
  main.innerHTML = '';
  vi.advanceTimersByTime(250);
  rest();
  // What the places open with is asked for first, all of it together, and their code after.
  expect(client.prefetch).toHaveBeenCalled();
  expect(loads).toHaveLength(0);
  await Promise.resolve();
  rest();
  expect(loads.map((l) => l.name)).toEqual(['Today']);
  // The next one waits for this one, and then for a quiet moment of its own.
  rest();
  expect(loads).toHaveLength(1);
  loads[0].done();
  await Promise.resolve();
  expect(loads).toHaveLength(1);
  rest();
  expect(loads.map((l) => l.name)).toEqual(['Today', 'Inbox']);
});

test('Today, which costs the core most, is asked for once someone comes near the sidebar', async () => {
  document.body.innerHTML = `<nav><a href="${BASE}/today">Today</a><a id="docs">Docs</a></nav><main id="page"><nav id="tabs"></nav></main>`;
  const names = () => client.prefetch.mock.calls.map(([ref]) => name(ref));
  const comes = (id: string, event: string) => document.getElementById(id)!.dispatchEvent(new Event(event, { bubbles: true }));
  for (const event of ['pointermove', 'focusin']) {
    client.prefetch.mockClear();
    const stop = open();
    rest();
    comes('page', event);
    // A page may have a navigation of its own.
    comes('tabs', event);
    // The sidebar is drawn under a pointer that rests there.
    comes('docs', 'pointerover');
    expect(names()).toEqual(expect.arrayContaining(['inbox:list', 'issues:mine', 'library:page', 'members:list']));
    expect(names()).not.toContain('today:day');
    comes('docs', event);
    comes('docs', event);
    expect(names().filter((n) => n === 'today:day')).toHaveLength(1);
    stop();
  }

  client.prefetch.mockClear();
  open()();
  comes('docs', 'pointermove');
  expect(client.prefetch).not.toHaveBeenCalled();

  // A finger does not come near first.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(hover: none)' }));
  open();
  rest();
  expect(names()).toContain('today:day');
});

test('nothing more is loaded once the workspace is closed, or on a line that has none to spare', async () => {
  const stop = open();
  rest();
  await Promise.resolve();
  rest();
  stop();
  loads[0].done();
  await Promise.resolve();
  rest();
  expect(loads).toHaveLength(1);

  client.prefetch.mockClear();
  const openOn = (connection: object) => {
    vi.stubGlobal('navigator', { connection });
    const stop = open();
    warmDocs();
    rest();
    stop();
  };
  for (const connection of [{ saveData: true }, { effectiveType: 'slow-2g' }, { effectiveType: '3g' }]) openOn(connection);
  expect(client.prefetch).not.toHaveBeenCalled();
  expect(loads).toHaveLength(1);
  openOn({ saveData: false, effectiveType: '4g' });
  expect(client.prefetch).toHaveBeenCalled();
});

test('a library loads what a page opens with in the same way, not in the frame it opens in', async () => {
  warmDocs();
  expect(loads).toHaveLength(0);
  rest();
  expect(loads.map((l) => l.name)).toEqual(['DocPage']);
  loads[0].done();
  await Promise.resolve();
  rest();
  expect(loads.map((l) => l.name)).toEqual(['DocPage', 'DocEditor']);
});

/** The pointer comes to rest on it, or the keyboard does, or a finger lands on it. */
const on = (id: string, event: string) => document.getElementById(id)!.dispatchEvent(new Event(event, { bubbles: true }));
const links = () => {
  document.body.innerHTML = `<a id="inbox" href="${BASE}/inbox"><b id="word">Inbox</b></a><a id="docs" href="${BASE}/docs">Docs</a><a id="out" href="/pricing">Pricing</a>`;
  const stop = warmLinks(client);
  onTestFinished(stop);
  return stop;
};

test('a link someone rests on, tabs to or presses has its answers on the way before the click', () => {
  const stop = links();
  on('word', 'pointerover');
  on('docs', 'pointerover');
  vi.advanceTimersByTime(1000);
  const names = () => new Set(client.prefetch.mock.calls.map(([ref]) => name(ref)));
  // The one passed on the way there is not asked for.
  expect(names()).toContain('library:page');
  expect(names()).not.toContain('inbox:list');
  on('inbox', 'focusin');
  vi.advanceTimersByTime(1000);
  expect(names()).toContain('inbox:list');
  client.prefetch.mockClear();
  on('docs', 'pointerdown');
  expect(names()).toContain('library:page');

  client.prefetch.mockClear();
  on('out', 'pointerdown');
  stop();
  on('inbox', 'pointerdown');
  expect(client.prefetch).not.toHaveBeenCalled();
});

test('when the browser is saving data, a link is asked for only as it is pressed', () => {
  vi.stubGlobal('navigator', { connection: { saveData: true } });
  links();
  on('inbox', 'pointerover');
  vi.advanceTimersByTime(1000);
  expect(client.prefetch).not.toHaveBeenCalled();
  on('inbox', 'pointerdown');
  expect(client.prefetch).toHaveBeenCalled();
});
