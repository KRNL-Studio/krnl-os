// @vitest-environment happy-dom
// A link to a database that was deleted, or never was, shows Not found as issues, docs and boards do (spec 3.18).
// Both backends answer databases:open for it with a not_found error, which used to reach the page's error panel.
import { act, Component, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';
import { newId } from '../server/engine/ids';

const answer = vi.hoisted(() => ({ error: null as unknown }));
vi.mock('../src/backend/react', () => ({
  useQuery: () => {
    if (answer.error) throw answer.error;
    return undefined;
  },
  useMutation: () => vi.fn(),
  useAction: () => vi.fn(),
  useConvex: () => ({ query: vi.fn(), retryFailed: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { DatabasePage } = await import('../src/databases/DatabasePage');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspace = {
  workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
  me: { _id: 'm1', kind: 'human', role: 'owner' },
  perms: FULL,
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

/** Stands in for the page's boundary: shows the code of what reached it. */
class Catch extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return createElement('p', null, `caught ${(this.state.error as ConvexError<{ code: string }>).data?.code}`);
  }
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  answer.error = null;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function open(databaseId: string) {
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [`/w/w1/databases/${databaseId}`] },
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(
            Catch,
            null,
            createElement(
              Routes,
              null,
              createElement(Route, {
                path: '/w/:workspaceId/databases/:databaseId',
                element: createElement(DatabasePage),
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

test('a database the backend does not have is Not found, with the way back to Knowledge', async () => {
  answer.error = new ConvexError({ code: 'not_found', message: 'No such database' });
  await open(newId(10110));
  expect(document.body.textContent).toContain('This database does not exist or was deleted');
  const links = [...document.querySelectorAll('a[href="/w/w1/docs"]')].map((a) => a.textContent);
  expect(links).toContain('Go to Knowledge');
});

test('a link whose id is not a database id is Not found without a call', async () => {
  answer.error = new Error('the page should not ask');
  await open('not-a-database');
  expect(document.body.textContent).toContain('This database does not exist or was deleted');
});

test('any other failure still reaches the error boundary', async () => {
  answer.error = new ConvexError({ code: 'forbidden', message: 'No access' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await open(newId(10110));
  expect(document.body.textContent).toBe('caught forbidden');
});
