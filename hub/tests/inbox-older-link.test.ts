// @vitest-environment happy-dom
// The Agents page names the questions that moved to Older ("2 older questions in Inbox") and links to
// `/inbox?older`: the Inbox opens its Older group for that link, and brings it into view.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const NOW = Date.UTC(2026, 11, 16, 9, 0);
const inbox = vi.hoisted(() => ({ workspaceId: 'w1', open: [] as unknown[], none: [] as unknown[], mutate: vi.fn(() => Promise.resolve()) }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(inbox.mutate, { withOptimisticUpdate: () => inbox.mutate }),
  useAction: () => inbox.mutate,
  useConvex: () => ({}),
  useQuery: (_: unknown, args: { done?: boolean }) => ('done' in args && !args.done ? inbox.open : inbox.none),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: inbox.workspaceId, name: 'W' }, projects: [], channels: [], me: { _id: 'me', role: 'member', name: 'Sam Lee' } }),
  useShellActions: () => ({}),
  isAdmin: () => false,
}));
vi.mock('../src/shell/locality', () => ({ useLocality: () => ({ local: false }) }));
/** The lines the list was told to go to. */
const scrolled = vi.hoisted((): string[] => []);
vi.mock('@tanstack/react-virtual', async (real) => {
  const all = await real<typeof import('@tanstack/react-virtual')>();
  return {
    ...all,
    useVirtualizer: (o: Parameters<typeof all.useVirtualizer>[0]) =>
      Object.assign(all.useVirtualizer(o), { scrollToIndex: (i: number) => scrolled.push(String(o.getItemKey!(i))) }),
  };
});

const { Inbox } = await import('../src/inbox/Inbox');

const item = (id: string, older = false) => ({
  n: { _id: id, kind: older ? 'question' : 'mention', title: `Title ${id}`, _creationTime: NOW - (older ? 9 : 0) * 86_400_000 },
  source: { key: id, name: id },
  older,
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  inbox.workspaceId = 'w1';
  inbox.mutate.mockClear();
  scrolled.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  inbox.open = [item('a'), item('old1', true), item('old2', true)];
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = (path: string) => act(() => root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(Inbox))));
const group = () => host.querySelector('[data-slot="list-group"]:has([aria-expanded])');

test('the link from Agents opens the Older group and brings it into view', async () => {
  await open('/w/w1/inbox?older');
  expect(group()?.textContent).toContain('Older than a week');
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain('Title old1');
  expect(host.textContent).toContain('Title old2');
  expect(scrolled).toEqual(['#older']);
});

test('without it the Older group stays closed, and the page stays where it is', async () => {
  await open('/w/w1/inbox');
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent).not.toContain('Title old1');
  expect(scrolled).toEqual([]);
});

test('each older question has its own row, and ticking them marks only those done, even with the same agent above', async () => {
  const question = (id: string, older: boolean) => {
    const row = item(id, older);
    return { ...row, n: { ...row.n, kind: 'question' }, source: { key: 'agent:scout', name: 'Scout' } };
  };
  inbox.open = [question('new1', false), question('new2', false), question('old1', true), question('old2', true)];
  await open('/w/w1/inbox?older');
  // One row for each question: none is folded behind "+1 more".
  expect(host.querySelector('[aria-label="+1 more from Scout"]')).toBeNull();
  for (const id of ['new1', 'new2', 'old1', 'old2']) expect(host.textContent).toContain(`Title ${id}`);
  const ticks = host.querySelectorAll<HTMLElement>('[role="checkbox"]');
  expect(ticks).toHaveLength(4);
  await act(() => ticks[2].click());
  await act(() => ticks[3].click());
  // The bar loads when something is first ticked.
  const done = await vi.waitFor(async () => {
    await act(async () => {});
    const found = [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')].find((b) => b.textContent === 'Mark done');
    expect(found).toBeDefined();
    return found!;
  });
  await act(() => done.click());
  expect(inbox.mutate.mock.calls).toEqual([[{ workspaceId: 'w1', ids: ['old1', 'old2'] }]]);
});

test('Back to the Older link opens it and scrolls once per visit', async () => {
  let navigate: ReturnType<typeof useNavigate>;
  function Visit() {
    navigate = useNavigate();
    return createElement(Inbox);
  }
  await act(() => root.render(createElement(MemoryRouter, { initialEntries: ['/w/w1/inbox?older'] }, createElement(Visit))));
  const toggle = () => group()!.querySelector('button')!;
  const expanded = () => toggle().getAttribute('aria-expanded');
  expect(expanded()).toBe('true');
  await act(() => navigate('/w/w1/inbox'));
  expect(expanded()).toBe('false');
  await act(() => toggle().click());
  expect(expanded()).toBe('true');
  await act(() => toggle().click());
  expect(expanded()).toBe('false');
  await act(() => navigate(-1));
  expect(expanded()).toBe('true');
  expect(scrolled).toHaveLength(2);
  await act(() => toggle().click());
  expect(expanded()).toBe('false');
  expect(scrolled).toHaveLength(2);
  await act(() => navigate('/w/w1/inbox?older'));
  expect(expanded()).toBe('true');
  expect(scrolled).toHaveLength(3);
});

test('a manual collapse lasts for this workspace and visit only', async () => {
  const path = '/w/w1/inbox?older';
  await open(path);
  await act(() => group()!.querySelector('button')!.click());
  await open(path);
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
  expect(scrolled).toHaveLength(1);
  inbox.workspaceId = 'w2';
  await open(path);
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
  expect(scrolled).toHaveLength(2);
});
