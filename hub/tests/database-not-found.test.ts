// @vitest-environment happy-dom
// A link to a database that was deleted, or never was, shows Not found (spec 3.18). Both backends answer
// databases:open and databases:get for it with a not_found error, which used to reach the page's error panel.
// A row's page is the same: a row of a deleted database, a cut-off row link and a deleted row each showed a panel
// of their own ("Try again", which always failed; "Go to Inbox"; "Row unavailable"). A page still waiting for its
// answer shows its skeleton, and a row archived from its own page goes back to the database.
import { act, Component, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';
import { newId } from '../server/engine/ids';

const answer = vi.hoisted(() => ({
  error: null as unknown,
  values: {} as Record<string, unknown>,
  asked: [] as string[],
  mutated: [] as [string, unknown][],
}));
vi.mock('../src/backend/react', async () => {
  const { getFunctionName } = await import('convex/server');
  return {
    useQuery: (query: Parameters<typeof getFunctionName>[0], args: unknown) => {
      if (args !== 'skip') answer.asked.push(getFunctionName(query));
      if (answer.error) throw answer.error;
      return args === 'skip' ? undefined : answer.values[getFunctionName(query)];
    },
    // A row's page sets an optimistic update on its edit. Each call is kept, by the mutation's name.
    useMutation: (mutation: Parameters<typeof getFunctionName>[0]) => {
      const call = vi.fn(async (args: unknown) => {
        answer.mutated.push([getFunctionName(mutation), args]);
        return {};
      });
      return Object.assign(call, { withOptimisticUpdate: () => call });
    },
    useAction: () => vi.fn(),
    // A row's page reads the first view's rows for its previous and next.
    useConvex: () => ({ query: vi.fn(async () => ({ rows: [], cursor: null })), retryFailed: vi.fn() }),
  };
});
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ getAccessToken: vi.fn() }) }));

const { DatabasePage } = await import('../src/databases/DatabasePage');
const { RowPage } = await import('../src/databases/RowPage');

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
  answer.values = {};
  answer.asked = [];
  answer.mutated = [];
  where.path = '';
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** Where the router is, read after each render. */
const where = { path: '' };
function Where() {
  where.path = useLocation().pathname;
  return null;
}

async function open(databaseId: string, rowId?: string) {
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [`/w/w1/databases/${databaseId}${rowId === undefined ? '' : `/rows/${rowId}`}`] },
        createElement(Where),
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
              createElement(Route, {
                path: '/w/:workspaceId/databases/:databaseId/rows/:rowId',
                element: createElement(RowPage),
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

const back = (href: string) => [...document.querySelectorAll(`a[href="${href}"]`)].map((a) => a.textContent);

test('a row of a database the backend does not have is Not found, not an error with Try again', async () => {
  answer.error = new ConvexError({ code: 'not_found', message: 'No such database' });
  await open(newId(10110), newId(10111));
  expect(document.body.textContent).toContain('This database does not exist or was deleted');
  expect(document.body.textContent).not.toContain('Try again');
  expect(back('/w/w1/docs')).toContain('Go to Knowledge');
});

test('a row link whose database id is not one is Not found without a call', async () => {
  answer.error = new Error('the page should not ask');
  await open(newId(10111), newId(10111));
  expect(document.body.textContent).toContain('This database does not exist or was deleted');
  expect(document.body.textContent).not.toContain('Go to Inbox');
  expect(answer.asked).toEqual([]);
});

const leads = (databaseId: string) => ({
  database: {
    _id: databaseId,
    workspaceId: 'w1',
    name: 'Leads',
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  },
  views: [],
  canEdit: true,
  canComment: true,
});

// The database is there, so the page says the row is missing, not the database, and leads back to the database.
test.each([
  ['a cut-off row id', () => newId(10111).slice(0, 20)],
  ['a database id in place of the row', () => newId(10110)],
])(
  'a row link with %s under a live database is the row’s Not found, and the row is never asked for',
  async (_, rowId) => {
    const databaseId = newId(10110);
    answer.values = { 'databases:get': leads(databaseId) };
    await open(databaseId, rowId());
    expect(document.body.textContent).toContain('This row does not exist or was deleted');
    expect(back(`/w/w1/databases/${databaseId}`)).toContain('Go to Leads');
    expect(answer.asked).not.toContain('databases:row');
  },
);

test('a row that was deleted from a live database is Not found, with the way back to the database', async () => {
  const databaseId = newId(10110);
  answer.values = { 'databases:get': leads(databaseId), 'databases:row': null };
  await open(databaseId, newId(10111));
  expect(document.body.textContent).toContain('This row does not exist or was deleted');
  expect(document.body.textContent).not.toContain('Row unavailable');
  expect(back(`/w/w1/databases/${databaseId}`)).toContain('Go to Leads');
});

// Until the backend answers, a query is undefined: that is a page loading, never a missing one.
test.each([
  ['a database page', false, false],
  ['a row page whose database has not answered', true, false],
  ['a row page whose row has not answered', true, true],
])('%s that is still waiting shows its skeleton, not Not found', async (_, isRow, databaseAnswered) => {
  const databaseId = newId(10110);
  if (databaseAnswered) answer.values = { 'databases:get': leads(databaseId) };
  await open(databaseId, isRow ? newId(10111) : undefined);
  expect(document.querySelector('[data-slot="skeleton"], [data-slot="page-skeleton"]')).toBeTruthy();
  expect(document.body.textContent).not.toContain('does not exist');
});

// Archive on a row's own page used to leave the person there, on "This row does not exist or was deleted".
test('archiving a row from its own page goes to the database', async () => {
  const databaseId = newId(10110);
  const rowId = newId(10111);
  const row = {
    _id: rowId,
    databaseId,
    workspaceId: 'w1',
    values: { title: 'Acme' },
    pageId: 'page1',
    archived: false,
  };
  answer.values = { 'databases:get': leads(databaseId), 'databases:row': row };
  await open(databaseId, rowId);
  const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => (element as HTMLElement).click());
  };
  const item = (text: string) =>
    [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === text);
  await click(document.querySelector('[aria-label="Row actions"]'));
  await click(item('Archive…'));
  expect(where.path).toBe(`/w/w1/databases/${databaseId}/rows/${rowId}`);
  await click(item('Keep sub-items'));
  expect(answer.mutated).toContainEqual([
    'databases:rowsUpdate',
    { databaseId, edits: [{ rowId, values: {}, archived: true, archiveChildren: false }] },
  ]);
  expect(where.path).toBe(`/w/w1/databases/${databaseId}`);
});
