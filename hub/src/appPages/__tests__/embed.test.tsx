// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName } from 'convex/server';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetMissing } from '../missing';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';
import { checkUiPageSpec } from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import type { Id } from '../../../shared/api';

/* The backend as route.test.tsx stands it in: answers a test sets and announces, and every question nobody
   answered is a function this backend lacks. */
type Answer = { value?: unknown; error?: Error };
const answers = new Map<string, Answer>();
const listeners = new Set<() => void>();
const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
const answer = (name: string, args: unknown, a: Answer) => answers.set(keyOf(name, args), a);
const announce = () => act(async () => listeners.forEach((l) => l()));
let viewRows: unknown;
const client = {
  subscribe: (_name: string, _args: unknown, changed: () => void) => {
    listeners.add(changed);
    return () => listeners.delete(changed);
  },
  current: (name: string, args: unknown) => {
    if (name === 'databases:view') return { value: viewRows, error: null, loaded: true };
    const key = keyOf(name, args);
    if (!answers.has(key)) answers.set(key, { error: new Error(`Could not find public function for '${name}'`) });
    const got = answers.get(key)!;
    return { value: got.value, error: got.error ?? null, loaded: true };
  },
};
vi.mock('convex/react', () => ({
  useConvex: () => client,
  useQuery: (ref: unknown, args: unknown) => answers.get(keyOf(getFunctionName(ref as never), args))?.value,
  useMutation: () => vi.fn(async () => ({})),
}));

const { AppPageBlockView, widgetSpec } = await import('@/docs/appPageBlock');
const { DatabaseBlockContext } = await import('@/docs/blockContext');
const { DocumentToolRow } = await import('@/docs/DocumentToolRow');

const WS = 'workspace1';
const DB = 'database1';
const workspace = { workspace: { _id: WS, name: 'Home' }, projects: [], folders: [] } as unknown as WorkspaceData;
const kpi = {
  type: 'kpi_card',
  id: 'total',
  title: 'Total',
  databaseId: DB,
  propertyId: 'amount',
  aggregation: 'sum',
  format: 'number',
};
const spec = (embeddable?: { allowed: boolean; blockIds?: string[] }) => ({
  specVersion: 1,
  id: 'spend',
  title: 'Spend',
  ...(embeddable ? { embeddable } : {}),
  root: { type: 'stack', id: 'root', children: [kpi] },
});
const page = (over: Record<string, unknown> = {}) => ({
  _id: 'page1',
  workspaceId: WS,
  title: 'Monthly spend',
  version: 2,
  spec: spec(),
  widgets: [],
  bindings: [],
  canEdit: false,
  ...over,
});
const none = { pageId: '', blockId: '', widgetId: '', bindings: '{}' };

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
  answer('members:list', { workspaceId: WS }, { value: [] });
  answer(
    'databases:get',
    { databaseId: DB },
    {
      value: {
        database: {
          _id: DB,
          name: 'Spend',
          properties: [
            { id: 'name', name: 'Name', type: 'title' },
            { id: 'amount', name: 'Amount', type: 'number' },
          ],
        },
      },
    },
  );
  viewRows = {
    rows: [
      { _id: 'r1', values: { name: 'Hosting', amount: 1200 } },
      { _id: 'r2', values: { name: 'Domain', amount: 300 } },
    ],
    cursor: null,
    total: 2,
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function show(props: Partial<typeof none>, editable = false, onPick = vi.fn()): Promise<void> {
  const tree: ReactNode = (
    <WorkspaceContext.Provider value={workspace}>
      <MemoryRouter>
        <DatabaseBlockContext.Provider
          value={{ docId: 'doc1' as Id<'docs'>, workspaceId: WS as Id<'workspaces'>, editable }}
        >
          <AppPageBlockView props={{ ...none, ...props }} onPick={onPick} />
        </DatabaseBlockContext.Provider>
      </MemoryRouter>
    </WorkspaceContext.Provider>
  );
  await act(async () => root.render(tree));
}
const q = (s: string) => host.querySelector(s);
const text = (s: string) => q(s)?.textContent?.trim();

describe('an App Page in a doc', () => {
  test('renders the page live, as far as the reader reads it, with a way to its own route', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page({ projectId: 'project1' }) });
    await show({ pageId: 'page1' });
    expect(text('[data-kpi-value]')).toBe('1,500');
    expect(q('[data-app-page-embed] a')?.getAttribute('href')).toBe(`/w/${WS}/p/project1/apps/page1`);
    expect(host.textContent).toContain('Monthly spend');

    viewRows = { rows: [{ _id: 'r3', values: { name: 'Email', amount: 500 } }], cursor: null, total: 1 };
    await announce();
    expect(text('[data-kpi-value]')).toBe('500');
  });

  test('shows one block of a page only where the page lets it be embedded', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: page({ spec: spec({ allowed: true, blockIds: ['total'] }) }) });
    await show({ pageId: 'page1', blockId: 'total' });
    expect(text('[data-kpi-value]')).toBe('1,500');

    answer('uiPages:get', { pageId: 'page1' }, { value: page() });
    await announce();
    expect(q('[data-kpi-value]')).toBeNull();
    expect(text('[data-ui-embed-refused]')).toBe('This page does not allow its blocks to be embedded.');
  });

  test('a deleted page, one out of reach and a backend without App Pages each show a calm placeholder', async () => {
    answer('uiPages:get', { pageId: 'page1' }, { value: null });
    await show({ pageId: 'page1' });
    expect(text('[data-app-page-placeholder]')).toBe(
      'This app page is not available. It may have been deleted, or you cannot see it.',
    );

    answer('uiPages:get', { pageId: 'page1' }, { error: new ConvexError({ code: 'forbidden', message: 'No' }) });
    await announce();
    expect(text('[data-app-page-placeholder]')).toContain('not available');

    answers.delete(keyOf('uiPages:get', { pageId: 'page1' }));
    await show({ pageId: 'page2' });
    expect(text('[data-app-page-placeholder]')).toBe('App pages are not available in this workspace yet.');
  });

  test('a stored widget runs in its sandbox, fed by the bindings the block gives it', async () => {
    const manifest = {
      manifestVersion: 1,
      slug: 'hello',
      name: 'Hello',
      version: '1.0.0',
      reads: [],
      allowedActions: [],
    };
    answer(
      'uiWidgets:get',
      { widgetId: 'widget1' },
      {
        value: {
          _id: 'widget1',
          workspaceId: WS,
          slug: 'hello',
          title: 'Hello',
          version: 1,
          manifest,
          htmlBundle: '<p>Hi</p>',
        },
      },
    );
    await show({ widgetId: 'widget1', bindings: 'not json' });
    const frame = q('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(host.textContent).toContain('Hello');

    answer('uiWidgets:get', { widgetId: 'widget1' }, { value: null });
    await announce();
    expect(q('iframe')).toBeNull();
    expect(text('[data-app-page-placeholder]')).toContain('This widget is not available');
  });

  test('the page a widget is drawn on passes the same checks as any page', () => {
    const checked = checkUiPageSpec(
      widgetSpec({ _id: 'widget1', title: 'Hello' }, '{"spend":{"kind":"value","value":3}}'),
    );
    expect(checked.ok).toBe(true);
    expect(checkUiPageSpec(widgetSpec({ _id: 'widget1', title: 'Hello' }, '[1]')).ok).toBe(true);
  });

  test('a reader sees no picker; an editor picks from the pages Docs lists', async () => {
    await show({});
    expect(text('[data-app-page-placeholder]')).toBe('No app page has been chosen here yet.');
    expect(q('[data-app-page-picker]')).toBeNull();

    answer('uiPages:list', { workspaceId: WS }, { value: [page({ title: 'Monthly spend' })] });
    answer('uiWidgets:list', { workspaceId: WS }, { value: [] });
    await show({}, true);
    expect(q('[data-app-page-picker]')).not.toBeNull();
    const add = [...host.querySelectorAll('[data-app-page-picker] button')].find((b) => b.textContent === 'Add');
    expect((add as HTMLButtonElement).disabled).toBe(true);
  });

  test('focusing the doc never moves a block under the pointer: its tool row stays out of the text flow', async () => {
    const row = (shown: boolean) => (
      <DocumentToolRow shown={shown}>
        <Button type="button">Page link</Button>
      </DocumentToolRow>
    );
    await act(async () => root.render(row(false)));
    const hidden = q('[role="toolbar"]') as HTMLElement;
    expect(hidden).not.toBeNull();
    expect(hidden.className).toContain('invisible');
    expect(hidden.classList.contains('doc-tools')).toBe(true);
    expect(hidden.inert).toBe(true);
    expect(hidden.getAttribute('aria-hidden')).toBe('true');

    await act(async () => root.render(row(true)));
    const shown = q('[role="toolbar"]') as HTMLElement;
    expect(shown).toBe(hidden);
    expect(shown.className).not.toContain('invisible');
    expect(shown.inert).toBe(false);
    expect(shown.hasAttribute('aria-hidden')).toBe(false);
  });
});
