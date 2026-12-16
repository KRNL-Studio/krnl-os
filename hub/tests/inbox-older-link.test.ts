// @vitest-environment happy-dom
// The Agents page names the questions that moved to Older ("2 older questions in Inbox") and links to
// `/inbox?older`: the Inbox opens its Older group for that link, and brings it into view.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const NOW = Date.UTC(2026, 11, 16, 9, 0);
const inbox = vi.hoisted(() => ({ open: [] as unknown[], mutate: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => inbox.mutate,
  useQuery: (_: unknown, args: { done?: boolean }) => ('done' in args ? (args.done ? [] : inbox.open) : []),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1', name: 'W' }, projects: [], me: { role: 'member', name: 'Sam Lee' } }),
  useShellActions: () => ({}),
  isAdmin: () => false,
}));
vi.mock('../src/shell/locality', () => ({ useLocality: () => ({ local: false }) }));
vi.mock('../src/shell/PageHeader', async () => {
  const { createElement: h } = await import('react');
  const pass = ({ children }: { children?: unknown }) => h('div', null, children as never);
  return { PageHeader: () => null, PageBody: pass, PageSection: pass };
});
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));

const { Inbox } = await import('../src/inbox/Inbox');

const item = (id: string, older = false) => ({
  n: { _id: id, kind: older ? 'question' : 'mention', title: `Title ${id}`, _creationTime: NOW - (older ? 9 : 0) * 86_400_000 },
  source: { key: id, name: id },
  older,
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
const scrolled: Element[] = [];
const realScroll = Element.prototype.scrollIntoView;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  inbox.mutate.mockClear();
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  inbox.open = [item('a'), item('old1', true), item('old2', true)];
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Element.prototype.scrollIntoView = realScroll;
});

const open = (path: string) => act(() => root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(Inbox))));
const group = () => host.querySelector('[data-slot="list-group"]');

test('the link from Agents opens the Older group and brings it into view', async () => {
  await open('/w/w1/inbox?older');
  expect(group()?.textContent).toContain('Older than a week');
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain('Title old1');
  expect(host.textContent).toContain('Title old2');
  expect(scrolled).toEqual([group()]);
});

test('without it the Older group stays closed, and the page stays where it is', async () => {
  await open('/w/w1/inbox');
  expect(group()?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent).not.toContain('Title old1');
  expect(scrolled).toEqual([]);
});

test('one tick on the older group marks only its two questions done, even with the same agent above', async () => {
  const question = (id: string, older: boolean) => {
    const row = item(id, older);
    return { ...row, n: { ...row.n, kind: 'question' }, source: { key: 'agent:scout', name: 'Scout' } };
  };
  inbox.open = [question('new1', false), question('new2', false), question('old1', true), question('old2', true)];
  await open('/w/w1/inbox?older');
  const groups = host.querySelectorAll<HTMLButtonElement>('[aria-label="+1 more from Scout"]');
  await act(() => groups[1].click());
  expect(host.textContent).toContain('Title old2');
  expect(host.textContent).not.toContain('Title new2');
  const ticks = host.querySelectorAll<HTMLElement>('[role="checkbox"]');
  expect(ticks).toHaveLength(2);
  await act(() => ticks[1].click());
  const done = [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')].find((b) => b.textContent === 'Mark done');
  await act(() => done!.click());
  expect(inbox.mutate.mock.calls).toEqual([[{ workspaceId: 'w1', ids: ['old1', 'old2'] }]]);
});
