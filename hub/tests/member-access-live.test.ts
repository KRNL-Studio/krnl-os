// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// The members list as the server last sent it; a test changes it and renders again, as a live query does.
const state = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(async () => null),
  useQuery: (_ref: unknown, args: unknown) => (args === 'skip' ? undefined : state.rows),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w', name: 'Studio' },
    projects: [{ project: { _id: 'p1', name: 'Website' } }],
    me: { _id: 'me', role: 'owner' },
    perms: {},
  }),
}));

const { Members } = await import('../src/pages/Settings');

const perms = { issues: 'edit' };
const guest = (grants: unknown[]) => ({
  member: { _id: 'g1', name: 'Sam Guest', kind: 'human', role: 'guest' },
  email: 'sam@example.com',
  grants,
});

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('the access dialog follows the member as the server changes them, not the copy it opened with', () => {
  state.rows = [guest([{ perms }])];
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const render = () =>
    act(() => root!.render(createElement(MemoryRouter, null, createElement(Members, { onInvite: () => undefined }))));
  render();
  const row = [...host.querySelectorAll<HTMLElement>('[data-slot=list-row]')].find((el) =>
    el.textContent?.includes('Sam Guest'),
  );
  expect(row).toBeDefined();
  act(() => row!.click());
  const note = () =>
    [...document.querySelectorAll('[role=note]')].find((n) =>
      /still reaches the whole workspace/.test(n.textContent ?? ''),
    );
  expect(note()).toBeDefined();

  // Their workspace-wide access is removed (in this dialog or anywhere else): the warning goes.
  state.rows = [guest([])];
  render();
  expect(document.body.textContent).toContain('Sam Guest');
  expect(note()).toBeUndefined();
});

test('the access dialog closes when the member leaves, and stays closed if they come back', () => {
  state.rows = [guest([{ perms }])];
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const render = () =>
    act(() => root!.render(createElement(MemoryRouter, null, createElement(Members, { onInvite: () => undefined }))));
  render();
  const row = [...host.querySelectorAll<HTMLElement>('[data-slot=list-row]')].find((el) =>
    el.textContent?.includes('Sam Guest'),
  );
  act(() => row!.click());
  const dialog = () => document.querySelector('[role=dialog]');
  expect(dialog()).not.toBeNull();
  state.rows = [];
  render();
  expect(dialog()).toBeNull();
  // A room code lets them back in as the same member: nobody asked to edit them this time.
  state.rows = [guest([{ perms }])];
  render();
  expect(dialog()).toBeNull();
});
