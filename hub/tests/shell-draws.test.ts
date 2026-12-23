// @vitest-environment happy-dom
// Opening Command K drew the whole shell again, the sidebar and the bar of a phone with it. This counts work, not time.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, expect, test, vi } from 'vitest';

const ID = 'm570pc2nfafw9t8e6dc7v8p7xg8kc000';
const answer = vi.hoisted(() => ({ now: undefined as unknown }));
const drawn = vi.hoisted(() => ({ rail: 0, actions: undefined as undefined | { openPalette: () => void } }));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args !== 'skip' && getFunctionName(ref) === 'workspaces:get' ? answer.now : undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: true, retry: () => {} }),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn(), user: null }) }));
vi.mock('../src/shell/Rail', async () => {
  const { useShellActions } = await import('../src/shell/workspace');
  return {
    Rail: () => {
      drawn.rail++;
      drawn.actions = useShellActions();
      return null;
    },
  };
});
const { Shell } = await import('../src/shell/Shell');
const { ThemeProvider } = await import('../src/lib/theme');
await (await import('../src/lib/lazyPages')).Find.warm();

const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});
const finder = () => document.querySelector('.finder:not([data-closed])');
const commandK = () =>
  act(
    async () =>
      void document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }),
      ),
  );

test('Command K and the Find button open the window without drawing the sidebar again', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
  answer.now = {
    workspace: { _id: ID, name: 'Verify', color: '#888888' },
    me: { _id: 'm1', role: 'owner', name: 'Sam Lee' },
    perms,
    projects: [],
    channels: [],
    folders: [],
  };
  await act(async () =>
    root.render(
      h(
        ThemeProvider,
        null,
        h(
          MemoryRouter,
          { initialEntries: [`/w/${ID}`] },
          h(Routes, null, h(Route, { path: '/w/:workspaceId', element: h(Shell) })),
        ),
      ),
    ),
  );
  const before = drawn.rail;
  expect(before).toBeGreaterThan(0);
  await commandK();
  expect(finder()).not.toBeNull();
  await commandK();
  expect(finder()).toBeNull();
  await act(async () => drawn.actions!.openPalette());
  expect(finder()).not.toBeNull();
  expect(drawn.rail).toBe(before);
});
