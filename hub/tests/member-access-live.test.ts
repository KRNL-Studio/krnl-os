// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// The members list as the server last sent it; a test changes it and renders again, as a live query does.
const state = vi.hoisted(() => ({ rows: [] as unknown[], role: 'owner' }));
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
    me: { _id: 'me', role: state.role },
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
  const save = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save access');
  expect(save?.getAttribute('aria-description')).toBe('Choose a project for guest access');
  expect(save?.getAttribute('aria-disabled')).toBe('true');
  expect(document.body.textContent).toContain('Remove access');

  // Their workspace-wide access is removed (in this dialog or anywhere else): the warning goes.
  state.rows = [guest([])];
  render();
  expect(document.body.textContent).toContain('Sam Guest');
  expect(note()).toBeUndefined();
  expect(document.querySelector('#member-place')?.textContent).toContain('Website');
  expect(document.body.textContent).not.toContain('Remove access');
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

test('an admin cannot select an owner for removal, even in bulk', () => {
  state.role = 'admin';
  state.rows = [guest([]), { member: { _id: 'o', kind: 'human', role: 'owner', name: 'Ali' }, grants: [] }];
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(Members, { onInvite: vi.fn() }))));
  expect(host.querySelector('[aria-label="Select Sam Guest"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Select Ali"]')).toBeNull();
  expect(host.textContent).toContain('Ali');
  state.role = 'owner';
});
