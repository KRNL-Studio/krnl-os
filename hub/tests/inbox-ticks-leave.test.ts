// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// A query's answer keeps its identity between renders, as the real client's does: a new [] each time would never
// settle the page's lists.
const inbox = vi.hoisted(() => ({ open: [] as unknown[], none: [] as unknown[] }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: (_: unknown, args: { done?: boolean }) => ('done' in args ? (args.done ? inbox.none : inbox.open) : inbox.none),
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
const { useRegisteredSuggestions } = await import('../src/shell/commandSuggestions');

const item = (id: string) => ({ n: { _id: id, kind: 'mention', title: `Title ${id}`, _creationTime: Date.now() }, source: { key: id, name: id } });

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('a ticked row that leaves the inbox comes back unticked after Undo', async () => {
  inbox.open = [item('a'), item('b')];
  await act(() => root.render(createElement(MemoryRouter, null, createElement(Inbox))));
  const tick = () => host.querySelector<HTMLElement>('[aria-label="Select Title a"]');
  expect(tick()).not.toBeNull();
  await act(async () => tick()!.click());
  expect(tick()?.getAttribute('aria-checked')).toBe('true');

  // Marked done: the row leaves the list.
  inbox.open = [item('b')];
  await act(() => root.render(createElement(MemoryRouter, null, createElement(Inbox))));
  expect(tick()).toBeNull();

  // Undo: it comes back as it was before it was ticked.
  inbox.open = [item('a'), item('b')];
  await act(() => root.render(createElement(MemoryRouter, null, createElement(Inbox))));
  expect(tick()?.getAttribute('aria-checked')).toBe('false');
});

// The command menu's Suggestions on the Inbox (spec 4.5): Mark all done while there is something to mark, then the
// other views. With no page offering any, the empty menu had no Suggestions group at all.
test('the Inbox offers the command menu its own actions', async () => {
  inbox.open = [item('a')];
  let offered: readonly { label: string; onSelect: () => void }[] = [];
  function Menu() {
    offered = useRegisteredSuggestions();
    return null;
  }
  await act(() => root.render(createElement(MemoryRouter, null, createElement(Inbox), createElement(Menu))));
  expect(offered.map((s) => s.label)).toEqual(['Mark all done', 'Show done items']);
  await act(async () => offered[1].onSelect());
  expect(offered.map((s) => s.label)).toEqual(['Show open items']);
});
