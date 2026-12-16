// @vitest-environment happy-dom
// QH-15: someone who joins a workspace with a code lands on its Inbox with a welcome that names the workspace, a few
// of its projects and #general, once. Whoever made the workspace, a local workspace and people who joined long ago
// never see it.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => vi.fn(async () => null),
  useAction: () => vi.fn(async () => null),
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
}));

const { HomesContext } = await import('../src/homes/context');
const { WelcomeJoiner, JOINER_WINDOW_MS } = await import('../src/pages/WelcomeJoiner');

const MADE = Date.UTC(2026, 10, 2, 9, 0);
const JOINED = Date.UTC(2026, 11, 14, 10, 30);
const NOW = JOINED + 60 * 60_000;

function workspace(
  over: {
    joined?: number;
    role?: string;
    projects?: number;
    id?: string;
    maker?: string;
    kind?: string;
    made?: number;
    channels?: { _id: string; name: string; projectId?: string }[];
  } = {},
): WorkspaceData {
  const names = ['Website relaunch', 'Mobile', 'Launch', 'Billing'];
  return {
    workspace: { _id: 'w1', _creationTime: over.made ?? MADE, name: 'Northwind', color: '#888888', createdBy: over.maker ?? 'u1' },
    me: {
      _id: over.id ?? 'm7',
      userId: 'u7',
      _creationTime: over.joined ?? JOINED,
      kind: over.kind ?? 'human',
      role: over.role ?? 'member',
      name: 'Sam Ito',
    },
    perms: {},
    projects: names
      .slice(0, over.projects ?? 4)
      .map((name, i) => ({ project: { _id: `p${i}`, name, color: '#b45309' }, perms: {} })),
    channels: over.channels ?? [{ _id: 'c1', name: 'general' }],
    folders: [],
  } as unknown as WorkspaceData;
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function show(w: WorkspaceData, where: 'hosted' | 'local' = 'hosted', hidden = false, id = 'vps-1') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = {
    home: { id: where === 'local' ? 'local' : id, hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  await act(() =>
    root.render(
      h(
        HomesContext.Provider,
        { value: home as never },
        h(WorkspaceContext, { value: w }, h(MemoryRouter, null, h(WelcomeJoiner, { now: NOW, hidden }))),
      ),
    ),
  );
  return host.textContent ?? '';
}

const links = () => [...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);

test('a new joiner sees the workspace, three of its projects and #general', async () => {
  const text = await show(workspace());
  expect(text).toContain('Welcome to Northwind');
  expect(links()).toEqual([
    ['Website relaunch', '/w/w1/p/p0'],
    ['Mobile', '/w/w1/p/p1'],
    ['Launch', '/w/w1/p/p2'],
    ['Say hello in #general', '/w/w1/chat/c1'],
  ]);
  expect(text).toContain('Everyone in the workspace is here');
});

test('it shows once: after leaving the Inbox it does not come back', async () => {
  expect(await show(workspace())).toContain('Welcome to Northwind');
  await act(() => root.unmount());
  root = createRoot(host);
  expect(await show(workspace())).toBe('');
});

test('Dismiss hides it at once, and for good', async () => {
  await show(workspace());
  const dismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
  await act(async () => dismiss.click());
  expect(host.textContent).toBe('');
  await act(() => root.unmount());
  root = createRoot(host);
  expect(await show(workspace())).toBe('');
});

test('whoever made the workspace, a local workspace, an old member and an empty workspace get none', async () => {
  // The owner's row is made with the workspace.
  expect(await show(workspace({ joined: MADE + 1_000, role: 'owner' }))).toBe('');
  expect(await show(workspace(), 'local')).toBe('');
  vi.unstubAllGlobals();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  expect(await show(workspace({ joined: NOW - JOINER_WINDOW_MS - 1 }))).toBe('');
  expect(await show(workspace({ projects: 0 }))).toBe('');
});

test('the account that made the workspace gets none, however late its member row is', async () => {
  expect(await show(workspace({ maker: 'u7' }))).toBe('');
});

test('a dismissal holds when the Inbox stays mounted while the workspace changes under it', async () => {
  await show(workspace());
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
  // Another workspace, where this person is a different member and new too.
  expect(await show(workspace({ id: 'm8' }))).toContain('Welcome to Northwind');
  expect(await show(workspace())).toBe('');
});

test('an agent that joins gets none', async () => {
  expect(await show(workspace({ kind: 'agent' }))).toBe('');
});

test('joining within the first minute of the workspace counts as making it; a moment later is joining', async () => {
  // isNewJoiner reads the times only, so the boundary is exact.
  expect(await show(workspace({ made: JOINED - 60_000 }))).toBe('');
  expect(await show(workspace({ made: JOINED - 60_001 }))).toContain('Welcome to Northwind');
});

test('Say hello names #general, not the first channel outside a project', async () => {
  await show(
    workspace({
      channels: [
        { _id: 'c0', name: 'random' },
        { _id: 'cp', name: 'website', projectId: 'p0' },
        { _id: 'c1', name: 'general' },
      ],
    }),
  );
  expect(links().at(-1)).toEqual(['Say hello in #general', '/w/w1/chat/c1']);
});

test('the Inbox switching to Done and back keeps the welcome for the visit', async () => {
  expect(await show(workspace())).toContain('Welcome to Northwind');
  expect(await show(workspace(), 'hosted', true)).toBe('');
  expect(await show(workspace())).toContain('Welcome to Northwind');
});

test('a visit that opens on another view has not seen it', async () => {
  expect(await show(workspace(), 'hosted', true)).toBe('');
  await act(() => root.unmount());
  root = createRoot(host);
  expect(await show(workspace())).toContain('Welcome to Northwind');
});

test('the same member id in another home has its own welcome', async () => {
  expect(await show(workspace())).toContain('Welcome to Northwind');
  await act(() => root.unmount());
  root = createRoot(host);
  expect(await show(workspace(), 'hosted', false, 'vps-2')).toContain('Welcome to Northwind');
  expect(await show(workspace())).toBe('');
});
