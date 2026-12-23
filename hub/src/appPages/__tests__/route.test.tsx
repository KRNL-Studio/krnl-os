// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName } from 'convex/server';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetMissing } from '../missing';
import { Button } from '@/components/ui/button';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';

/* A stand-in for the backend: the same subscribe/current interface the app's client has, over a table of
   answers a test changes and announces, so the page under test updates live as it would. */
type Answer = { value?: unknown; error?: Error };
const answers = new Map<string, Answer>();
const listeners = new Set<() => void>();
const mutations = new Map<string, ReturnType<typeof vi.fn>>();
const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
const answer = (name: string, args: unknown, a: Answer) => answers.set(keyOf(name, args), a);
const announce = () => act(async () => listeners.forEach((l) => l()));
const missing = (name: string) => new Error(`Could not find public function for '${name}'`);

const client = {
  subscribe: (_name: string, _args: unknown, changed: () => void) => {
    listeners.add(changed);
    return () => listeners.delete(changed);
  },
  current: (name: string, args: unknown) => {
    const key = keyOf(name, args);
    // Anything nobody answered is a function this backend lacks. Kept, as the real client keeps its error.
    if (!answers.has(key)) answers.set(key, { error: missing(name) });
    const got = answers.get(key)!;
    return { value: got.value, error: got.error ?? null, loaded: true };
  },
};

vi.mock('convex/react', () => ({
  useConvex: () => client,
  useQuery: (ref: unknown, args: unknown) => answers.get(keyOf(getFunctionName(ref as never), args))?.value,
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as never);
    if (!mutations.has(name))
      mutations.set(
        name,
        vi.fn(async () => ({ id: 'x', version: 9 })),
      );
    return mutations.get(name);
  },
}));
vi.mock('@/components/ui/empty', () => ({
  Empty: ({ line, hint }: { line: string; hint?: ReactNode }) => (
    <div data-empty>
      <p>{line}</p>
      {hint}
    </div>
  ),
}));

// The panel itself is the database's own (databases/RowPeek.tsx): here, which row it is given.
vi.mock('@/databases/RowPeek', () => ({
  RowPeek: ({ rowId, fresh, onClose }: { rowId: string | null; fresh?: boolean; onClose: () => void }) =>
    rowId && (
      <Button data-peek={rowId} data-fresh={!!fresh} onClick={onClose}>
        Close
      </Button>
    ),
}));

const { AppPageRoute } = await import('../AppPageRoute');
const { useAppPages } = await import('../useAppPages');

const WS = 'workspace1';
const DB = 'database1';
const workspace = { workspace: { _id: WS, name: 'Home' }, projects: [], folders: [] } as unknown as WorkspaceData;

const spec = {
  specVersion: 1,
  id: 'spend',
  title: 'Spend',
  description: 'What went out this month',
  root: {
    type: 'stack',
    id: 'root',
    children: [
      {
        type: 'kpi_card',
        id: 'total',
        title: 'Total',
        databaseId: DB,
        propertyId: 'amount',
        aggregation: 'sum',
        format: 'number',
      },
    ],
  },
};
const props = (withAmount: boolean) => [
  { id: 'name', name: 'Name', type: 'text' },
  ...(withAmount ? [{ id: 'amount', name: 'Amount', type: 'number' }] : []),
  { id: 'cost', name: 'Cost', type: 'number' },
];
const rows = [
  { _id: 'r1', values: { name: 'Hosting', amount: 1200, cost: 1 } },
  { _id: 'r2', values: { name: 'Domain', amount: 300, cost: 2 } },
];
const page = (over: Record<string, unknown> = {}) => ({
  _id: 'page1',
  workspaceId: WS,
  title: 'Monthly spend',
  version: 4,
  spec,
  widgets: [],
  bindings: [],
  canEdit: true,
  ...over,
});

function setDatabase(withAmount: boolean, list = rows) {
  answer(
    'databases:get',
    { databaseId: DB },
    { value: { database: { _id: DB, name: 'Spend', properties: props(withAmount) } } },
  );
  // The view's request carries the viewer's day and zone: answer whatever they are.
  for (const key of [...answers.keys()]) if (key.startsWith('databases:view|')) answers.delete(key);
  viewRows = { rows: list, cursor: null, total: list.length };
}
let viewRows: unknown;
const realCurrent = client.current;
client.current = (name: string, args: unknown) =>
  name === 'databases:view' ? { value: viewRows, error: null, loaded: true } : realCurrent(name, args);

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  // Each test is a backend of its own: what an earlier one lacked says nothing here.
  forgetMissing();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  answers.clear();
  mutations.clear();
  answer('members:list', { workspaceId: WS }, { value: [] });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function open(path: string, element: ReactNode = <AppPageRoute />) {
  await act(async () =>
    root.render(
      <WorkspaceContext.Provider value={workspace}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/w/:workspaceId/apps/:pageId" element={element} />
            <Route path="/w/:workspaceId/p/:projectId/apps/:pageId" element={element} />
            <Route path="*" element={element} />
          </Routes>
        </MemoryRouter>
      </WorkspaceContext.Provider>,
    ),
  );
}
const q = (s: string) => host.querySelector(s);
const text = (s: string) => q(s)?.textContent?.trim();

describe('the App Page route', () => {
  test('opens the page named in the address and renders its spec on the live database', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    setDatabase(true);
    await open(`/w/${WS}/apps/page1`);
    expect((q('[aria-label="App page name"]') as HTMLTextAreaElement).value).toBe('Monthly spend');
    expect(host.textContent).toContain('What went out this month');
    expect(text('[data-kpi-value]')).toBe('1,500');

    // A new row comes in: the total follows.
    setDatabase(true, [...rows, { _id: 'r3', values: { name: 'Email', amount: 500, cost: 3 } }]);
    await announce();
    expect(text('[data-kpi-value]')).toBe('2,000');

    // The spec changes elsewhere: the page follows.
    answer(
      'uiPages:get',
      { pageId: 'page1' },
      {
        value: page({
          version: 5,
          spec: { ...spec, root: { ...spec.root, children: [{ ...spec.root.children[0], aggregation: 'count' }] } },
        }),
      },
    );
    await announce();
    expect(text('[data-kpi-value]')).toBe('3');
  });

  test('also opens inside a project', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page({ projectId: 'project1' }) });
    setDatabase(true);
    await open(`/w/${WS}/p/project1/apps/page1`);
    expect(text('[data-kpi-value]')).toBe('1,500');
  });

  test('a deleted bound property shows the Repair binding card, and repairing saves the spec at the live version', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    setDatabase(false);
    await open(`/w/${WS}/apps/page1`);
    expect(q('[data-kpi-value]')).toBeNull();
    expect(text('[data-ui-repair] h3')).toBe('Repair binding');
    expect(host.textContent).toContain('The value property was deleted from Spend.');
    const use = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Use this property')!;
    await act(async () => use.click());
    const update = mutations.get('uiPages:update')!;
    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0][0] as { pageId: string; expectedVersion: number; spec: typeof spec };
    expect(sent.pageId).toBe('page1');
    expect(sent.expectedVersion).toBe(4);
    expect(sent.spec.root.children[0].propertyId).toBe('cost');
  });

  test('a deleted database reads as missing, not as a crash', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    answer(
      'databases:get',
      { databaseId: DB },
      { error: new ConvexError({ code: 'not_found', message: 'No such database' }) },
    );
    viewRows = { rows: [], cursor: null, total: 0 };
    await open(`/w/${WS}/apps/page1`);
    expect(text('[data-ui-repair] h3')).toBe('Repair binding');
    expect(host.textContent).toContain('The database this block reads from was deleted');
  });

  test('a read that fails for another reason says so, and offers no repair', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    answer(
      'databases:get',
      { databaseId: DB },
      { error: new ConvexError({ code: 'internal', message: 'The store is busy' }) },
    );
    viewRows = { rows: [], cursor: null, total: 0 };
    await open(`/w/${WS}/apps/page1`);
    expect(text('[role="alert"]')).toBe("This page's data could not be read: The store is busy");
    expect(q('[data-ui-repair]')).toBeNull();
    expect(host.textContent).not.toContain('was deleted');
  });

  test('a page that is gone, and a backend with no App Pages, say so', async () => {
    answer('uiPages:get', { pageId: 'gone' }, { value: null });
    await open(`/w/${WS}/apps/gone`);
    expect(host.textContent).toContain('This app page is not here');
    await act(async () => root.unmount());
    root = createRoot(host);
    await open(`/w/${WS}/apps/other`);
    // A plain fact, with no talk of cores or copies (QH-26).
    expect(host.textContent).toContain('App pages are not available in this workspace yet.');
    expect(host.textContent).not.toMatch(/core|copy/);
  });

  test('a reader who cannot edit gets no rename, pin, delete or repair', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page({ canEdit: false }) });
    setDatabase(false);
    await open(`/w/${WS}/apps/page1`);
    expect((q('[aria-label="App page name"]') as HTMLTextAreaElement).readOnly).toBe(true);
    expect(q('button[aria-label="App page actions"]')).toBeNull();
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Use this property')).toBe(false);
  });

  test('a row opens at the side, and so does the one a button of the page has just added', async () => {
    const children = [
      { type: 'data_table', id: 'all', databaseId: DB, propertyIds: ['name'] },
      { type: 'action_button', id: 'add', label: 'Log spend', action: { type: 'db_row_create', databaseId: DB } },
    ];
    answer('uiPages:get', { pageId: 'page1' }, { value: page({ spec: { ...spec, root: { ...spec.root, children } } }) });
    setDatabase(true);
    const add = vi.fn(async () => ({ batchId: 'b1', ids: ['r9'] }));
    const undo = vi.fn(async () => ({ cursor: null, restored: 1, conflicts: 0 }));
    mutations.set('databases:rowsAdd', add);
    mutations.set('databases:undo', undo);
    await open(`/w/${WS}/apps/page1`);
    const press = (name: string) =>
      act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!.click());

    await press('Domain');
    // The panel's code is fetched when a row is first opened.
    await act(() => vi.dynamicImportSettled());
    expect(q('[data-peek]')!.getAttribute('data-peek')).toBe('r2');
    expect(q('[data-peek]')!.getAttribute('data-fresh')).toBe('false');
    await press('Close');
    expect(q('[data-peek]')).toBeNull();

    await press('Log spend');
    expect(add).toHaveBeenCalledWith({ databaseId: DB, rows: [{}] });
    expect(q('[data-peek]')!.getAttribute('data-peek')).toBe('r9');
    expect(q('[data-peek]')!.getAttribute('data-fresh')).toBe('true');
    expect(q('a[aria-label="Open Spend"]')!.getAttribute('href')).toBe(`/w/${WS}/databases/${DB}`);

    // Something typed in it, so it stays. Left as it came, it goes again, and a row that was there is never touched.
    await act(async () => void q('[data-peek]')!.dispatchEvent(new Event('input', { bubbles: true })));
    await press('Close');
    expect(undo).not.toHaveBeenCalled();
    await press('Log spend');
    await press('Close');
    expect(undo).toHaveBeenCalledExactlyOnceWith({ databaseId: DB, batchId: 'b1', undoId: expect.any(String) });
  });

  test('pinning saves at the live version', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    setDatabase(true);
    await open(`/w/${WS}/apps/page1`);
    const pin = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Pin')!;
    await act(async () => pin.click());
    expect(mutations.get('uiPages:update')).toHaveBeenCalledWith({ pageId: 'page1', expectedVersion: 4, pinned: true });
  });

  test('both route tables mount it', () => {
    const pages = readFileSync(join(import.meta.dirname, '../../lib/lazyPages.ts'), 'utf8');
    expect(pages).toContain("import('@/appPages/AppPageRoute')");
    for (const file of ['../../app/App.tsx', '../../pages/Project.tsx']) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      expect(source).toMatch(/import \{[^}]*\bAppPageRoute\b[^}]*\} from '@\/lib\/lazyPages'/);
      expect(source).toMatch(/<Route path="apps\/:pageId" element={.*<AppPageRoute \/>/);
    }
  });
});

describe('the Docs listing', () => {
  function Listing({ projectId, folderId }: { projectId?: string; folderId?: string | null }) {
    const pages = useAppPages(WS, projectId, folderId === undefined ? {} : { folderId });
    return (
      <ul>
        {pages.map((p) => (
          <li key={p._id}>{p.title}</li>
        ))}
      </ul>
    );
  }
  const names = () => [...host.querySelectorAll('li')].map((li) => li.textContent);

  test("lists a project's pages live, pinned first, without the ones inside docs", async () => {
    const list = [
      { _id: 'a', workspaceId: WS, title: 'Older', version: 1, updatedAt: 1 },
      { _id: 'b', workspaceId: WS, title: 'In a doc', version: 1, updatedAt: 3, embeddedInDocId: 'd' },
      { _id: 'c', workspaceId: WS, title: 'Pinned', version: 1, updatedAt: 0, pinned: true },
    ];
    answer('uiPages:list', { workspaceId: WS, projectId: 'project1' }, { value: list });
    await open('/', <Listing projectId="project1" />);
    expect(names()).toEqual(['Pinned', 'Older']);
    answer(
      'uiPages:list',
      { workspaceId: WS, projectId: 'project1' },
      { value: [...list, { _id: 'd', workspaceId: WS, title: 'From burn-tracker', version: 1, updatedAt: 9 }] },
    );
    await announce();
    expect(names()).toEqual(['Pinned', 'From burn-tracker', 'Older']);
  });

  test('on a backend without App Pages, or when the listing fails, shows none and does not throw', async () => {
    await open('/', <Listing />);
    expect(names()).toEqual([]);
    answer('uiPages:list', { workspaceId: WS }, { error: new Error('boom') });
    await announce();
    expect(names()).toEqual([]);
  });
});
