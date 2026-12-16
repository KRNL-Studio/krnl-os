// @vitest-environment happy-dom
import { getFunctionName, type FunctionReference } from 'convex/server';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Outlet, useLocation } from 'react-router';
import { expect, test, vi } from 'vitest';
import { App } from '../src/app/App';

const workspaces = vi.hoisted(() => ({
  value: [] as { _id: string }[],
  listeners: new Set<() => void>(),
}));

vi.mock('../src/backend/react', () => {
  const backend = {};
  const ensure = async () => {};
  const subscribe = (listener: () => void) => {
    workspaces.listeners.add(listener);
    return () => workspaces.listeners.delete(listener);
  };
  const get = () => workspaces.value;
  return {
    useConvex: () => backend,
    // The not-answering bar on the loading screen: the home answers here.
    useHomeAnswering: () => ({ answering: true, retry: () => {} }),
    useConvexAuth: () => ({ isAuthenticated: true }),
    useMutation: () => ensure,
    useQuery: (ref: FunctionReference<'query'>) => {
      const mine = getFunctionName(ref) === 'workspaces:mine';
      const value = useSyncExternalStore(subscribe, get, get);
      return mine ? value : null;
    },
  };
});
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../src/lib/prefetch', () => ({ prefetchData: vi.fn(), prefetchRoute: vi.fn() }));
vi.mock('../src/pages/SignIn', () => ({ SignIn: () => null, AlreadySignedIn: () => null }));
vi.mock('../src/pages/Landing', () => ({ Landing: () => null }));
vi.mock('../src/pages/Welcome', () => ({ Welcome: () => 'Create workspace' }));
vi.mock('../src/shell/Shell', () => ({ Shell: Outlet }));
vi.mock('../src/inbox/Inbox', () => ({ Inbox: () => useLocation().pathname }));

test('first-run welcome follows workspace updates and the explicit create route stays open', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const waiting = document.createElement('div');
  const creating = document.createElement('div');
  const waitingRoot = createRoot(waiting);
  const creatingRoot = createRoot(creating);
  try {
    await act(() => waitingRoot.render(createElement(MemoryRouter, {}, createElement(App))));
    await vi.waitFor(() => expect(waiting.textContent).toBe('Create workspace'));

    // A second window commits the first workspace while this window is on welcome.
    await act(() => {
      workspaces.value = [{ _id: 'new-workspace' }];
      for (const listener of workspaces.listeners) listener();
    });
    await vi.waitFor(() => expect(waiting.textContent).toBe('/w/new-workspace/inbox'));

    await act(() => creatingRoot.render(createElement(MemoryRouter, { initialEntries: ['/welcome'] }, createElement(App))));
    expect(creating.textContent).toBe('Create workspace');
  } finally {
    await act(() => {
      waitingRoot.unmount();
      creatingRoot.unmount();
    });
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
