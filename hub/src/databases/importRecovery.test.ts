import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { api, internal } from '../../convex/_generated/api';
import { setup, signIn } from '../../tests/setup';
import { toast } from 'sonner';

const ui = vi.hoisted(() => ({
  job: undefined as Doc<'databaseImports'> | null | undefined,
  buttons: [] as { children?: ReactNode; disabled?: boolean; onClick?: () => unknown }[],
  menus: [] as { children?: ReactNode; onClick?: () => Promise<void> }[],
  previous: undefined as undefined | ((batch: string) => void),
  mutate: undefined as undefined | ((ref: Parameters<typeof getFunctionName>[0], args: any) => Promise<any>),
  query: undefined as undefined | ((ref: Parameters<typeof getFunctionName>[0], args: any) => Promise<any>),
  tree: undefined as ReactNode,
  inView: false,
  captureAll: false,
  hook: 0,
  states: [] as unknown[],
}));
// A small state harness for the parent component's event callbacks in Node. It does not
// simulate a DOM, effects, focus or layout; those require the separate browser verification.
vi.mock('react', async (load) => {
  const real = await load<typeof import('react')>();
  return {
    ...real,
    useState: (initial: unknown) => {
      if (!ui.inView && !ui.captureAll) return real.useState(initial);
      const index = ui.hook++;
      if (!(index in ui.states)) ui.states[index] = typeof initial === 'function' ? initial() : initial;
      return [
        ui.states[index],
        (value: unknown) => {
          ui.states[index] = typeof value === 'function' ? value(ui.states[index]) : value;
        },
      ];
    },
  };
});
vi.mock('convex/react', () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0]) =>
    getFunctionName(ref) === 'databaseImports:latest' ? ui.job : [],
  useMutation: (ref: Parameters<typeof getFunctionName>[0]) => {
    const mutate = (args: any) => ui.mutate?.(ref, args);
    const fn = Object.assign(mutate, { withOptimisticUpdate: () => mutate });
    return fn;
  },
  useAction: () => vi.fn(),
  useConvex: () => ({ query: (ref: Parameters<typeof getFunctionName>[0], args: any) => ui.query?.(ref, args) }),
}));
vi.mock('react-router', () => ({ useSearchParams: () => [new URLSearchParams(), vi.fn()] }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; disabled?: boolean; onClick?: () => unknown }) => {
    ui.buttons.push(props);
    return createElement('button', { disabled: props.disabled }, props.children);
  },
}));
vi.mock('@/components/ui/sheet', () => {
  const Wrapper = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Sheet: Wrapper,
    SheetContent: Wrapper,
    SheetHeader: Wrapper,
    SheetTitle: Wrapper,
    SheetDescription: Wrapper,
  };
});
vi.mock('@/knowledge/templates', () => ({ downloadFile: vi.fn() }));
vi.mock('@/lib/errors', () => ({ errorText: (error: unknown) => String(error) }));
vi.mock('@/lib/deleteForever', () => ({ mayDeleteForever: () => false }));
vi.mock('@/lib/keys', () => ({ composing: () => false }));
vi.mock('@/auth', () => ({ useAuth: () => ({ getAccessToken: vi.fn() }) }));
vi.mock('@/knowledge/attachments', () => ({ uploadDocumentAttachment: vi.fn() }));
vi.mock('@/components/ui/input', () => ({ Input: () => null }));
vi.mock('@/shell/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@/shell/crumbs', () => ({ homeCrumb: vi.fn() }));
vi.mock('@/shell/workspace', () => ({ useWorkspace: () => ({}) }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/components/ui/popover', () => ({
  Popover: () => null,
  PopoverContent: () => null,
  PopoverTrigger: () => null,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenuSeparator: () => null,
  DropdownMenuItem: (props: { children?: ReactNode; onClick?: () => Promise<void> }) => {
    ui.menus.push(props);
    return createElement('button', null, props.children);
  },
}));
vi.mock('@/components/DeleteForeverDialog', () => ({ DeleteForeverDialog: () => null }));
vi.mock('./ViewSkeleton', () => ({ ViewSkeleton: () => null }));
vi.mock('./ViewControls', () => ({
  ViewControls: ({ actions, trailing }: { actions: ReactNode; trailing?: ReactNode }) =>
    createElement('div', null, actions, trailing),
}));
vi.mock('./PropertyEditor', () => ({ PropertyEditor: () => null }));
vi.mock('./Templates', () => ({
  TemplateMenu: ({ added }: { added: (batch: string) => void }) => {
    ui.previous = added;
    return null;
  },
}));
vi.mock('./Forms', () => ({ Forms: () => null, WatchDatabase: () => null }));
vi.mock('./TableGrid', () => ({ TableGrid: () => null }));
vi.mock('./Views', () => ({ OtherViews: () => null }));
vi.mock('./Confirm', () => ({ ConfirmDialog: () => null }));
vi.mock('./useRows', () => ({ useRows: () => ({ rows: [], metadata: undefined, offset: 0 }) }));
import { ImportExport } from './ImportExport';
import { DatabaseView, type DatabaseData } from './DatabasePage';

beforeEach(() => {
  ui.buttons = [];
  ui.menus = [];
  ui.job = undefined;
  ui.states = [];
  ui.previous = undefined;
  ui.mutate = undefined;
  ui.query = undefined;
  ui.captureAll = false;
  vi.clearAllMocks();
});

function renderView(data: DatabaseData) {
  ui.buttons = [];
  ui.menus = [];
  const Wrapper = () => {
    ui.hook = 0;
    ui.inView = true;
    try {
      return DatabaseView({ data, view: data.views[0], action: 'import' });
    } finally {
      ui.inView = false;
    }
  };
  return renderToStaticMarkup(createElement(Wrapper));
}

function render(
  job: Doc<'databaseImports'>,
  editable: boolean,
  undoImport: (batch: string, importId: Id<'databaseImports'>) => Promise<void> = vi.fn(),
  imported = vi.fn(),
) {
  ui.buttons = [];
  ui.job = job;
  const props = {
    database: { _id: job.databaseId, properties: [{ id: 'title', name: 'Name', type: 'title' }] } as Doc<'databases'>,
    request: {},
    visible: [],
    editable,
    imported,
    members: [],
    mode: 'import' as const,
    undoImport,
  };
  ui.hook = 0;
  ui.captureAll = true;
  let markup: string;
  const Wrapper = () => {
    const tree = ImportExport(props);
    ui.tree = tree;
    return tree;
  };
  try {
    markup = renderToStaticMarkup(createElement(Wrapper));
  } finally {
    ui.captureAll = false;
  }
  return { markup, button: ui.buttons.find((b) => b.children === 'Undo imported rows') };
}

test('the reopened failed-import action undoes its own rows and preserves an unrelated previous batch', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Undo recovery' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const previous = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    batchId: 'prior',
    rows: [{ title: 'Prior work' }],
  });
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'partial',
    total: 2,
    columns: ['title'],
    newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Imported row']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Not written']] });
  // Drive the real process transactions without racing the background action.
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.stop, { importId, message: 'Stopped' });
  const job = await owner.query(api.databaseImports.latest, { databaseId });
  if (!job) throw new Error('Expected the persisted import');
  expect(job).toMatchObject({ status: 'failed', added: 1, batchId: 'partial' });
  // This is the same API consumer as DatabasePage's generic previous-batch Undo.
  const undo = async (batchId: string, importId: Id<'databaseImports'>) => {
    await owner.mutation(api.databases.undo, { databaseId, batchId, importId, undoId: `undo-${batchId}` });
  };
  const shown = render(job, true, undo);
  expect(shown.markup).toContain('Undo imported rows');
  expect(shown.button?.disabled).toBeFalsy();
  await shown.button!.onClick!();
  const rows = (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows;
  expect(rows.map((r: any) => r._id)).toEqual(previous.ids);
});

test('the actual previous-change menu still selects its unrelated batch after a failed partial import', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Previous change' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const prior = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    batchId: 'prior',
    rows: [{ title: 'Prior' }],
  });
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'partial',
    total: 2,
    columns: ['title'],
    newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Partial']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Unwritten']] });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++) await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.stop, { importId, message: 'Stopped' });
  ui.job = await owner.query(api.databaseImports.latest, { databaseId });
  const data = {
    ...(await owner.query(api.databases.get, { databaseId })),
    request: {},
    canEdit: true,
  } as DatabaseData;
  const batches: string[] = [];
  ui.mutate = async (ref, args) => {
    if (getFunctionName(ref) === 'databases:undo') batches.push(args.batchId);
    return owner.mutation(ref as FunctionReference<'mutation'>, args);
  };
  renderView(data);
  // Use the parent's real batch-registration callback, as an earlier completed operation does.
  ui.previous!('prior');
  renderView(data);
  await ui.menus.find((menu) => menu.children === 'Undo last change')!.onClick!();
  expect(batches).toEqual(['prior']);
  const rows = (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows;
  expect(rows.some((r: any) => r._id === prior.ids[0])).toBe(false);
  expect(rows.map((r: any) => r.values.title)).toEqual(['Partial']);
});

test.each([
  ['done', 1, true],
  ['failed', 0, true],
  ['failed', 1, false],
  ['writing', 1, true],
] as const)('no failed-import Undo for status %s, changes %s, editable %s', (status, added, editable) => {
  const job = {
    status,
    added,
    updated: 0,
    errors: [],
    total: 1,
    done: 1,
    batchId: 'batch',
    finishedAt: Date.now(),
  } as unknown as Doc<'databaseImports'>;
  expect(render(job, editable).button).toBeUndefined();
});

function failedJob(patch = {}) {
  return {
    _id: 'failed-job',
    databaseId: 'database',
    status: 'failed',
    added: 1,
    updated: 0,
    errors: [],
    errorCount: 0,
    total: 2,
    done: 1,
    batchId: 'partial',
    message: 'Stopped',
    finishedAt: Date.now(),
    ...patch,
  } as unknown as Doc<'databaseImports'>;
}

test('failed Undo guards duplicate presses, reports an error, permits retry and shows completion', async () => {
  const job = failedJob();
  let reject!: (error: Error) => void;
  const undo = vi
    .fn<(batch: string, importId: Id<'databaseImports'>) => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, no) => {
          reject = no;
        }),
    )
    .mockResolvedValueOnce(undefined);
  const first = render(job, true, undo);
  expect(first.button).toBeDefined();
  const attempt = first.button!.onClick!();
  const duplicate = first.button!.onClick!();
  expect(undo).toHaveBeenCalledTimes(1);
  render(job, true, undo);
  expect(ui.buttons.find((b) => b.children === 'Undoing…')?.disabled).toBe(true);
  reject(new Error('Please try again'));
  await attempt;
  await duplicate;
  const retry = render(job, true, undo);
  expect(retry.markup).toContain('Please try again');
  expect(retry.button?.disabled).toBeFalsy();
  await retry.button!.onClick!();
  expect(undo.mock.calls).toEqual([
    ['partial', 'failed-job'],
    ['partial', 'failed-job'],
  ]);
  const done = render(job, true, undo);
  expect(done.button).toBeUndefined();
  expect(done.markup).toContain('Undo finished.');
});

test('an old failed import is outside the existing recent-import window', () => {
  expect(render(failedJob({ finishedAt: Date.now() - 25 * 60 * 60_000 }), true).button).toBeUndefined();
});

test('the explicit action uses the parent cursor loop and keeps the generic previous batch', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Cursor Undo' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const data = {
    ...(await owner.query(api.databases.get, { databaseId })),
    request: {},
    canEdit: true,
  } as DatabaseData;
  ui.job = failedJob({ databaseId });
  const calls: any[] = [];
  ui.mutate = async (_ref, args) => {
    calls.push(args);
    return { restored: 1, conflicts: calls.length === 1 ? 2 : 1, cursor: calls.length === 1 ? 'next' : null };
  };
  renderView(data);
  ui.previous!('prior');
  renderView(data);
  await ui.buttons.find((b) => b.children === 'Undo imported rows')!.onClick!();
  expect(calls).toHaveLength(2);
  expect(calls.map((c) => [c.batchId, c.cursor])).toEqual([
    ['partial', undefined],
    ['partial', 'next'],
  ]);
  expect(calls[0].undoId).toBe(calls[1].undoId);
  expect(calls.slice(0, 2).every((c) => c.importId === 'failed-job')).toBe(true);
  expect(toast.success).toHaveBeenLastCalledWith('Undone. 3 later changes kept.');
  renderView(data);
  await ui.menus.find((menu) => menu.children === 'Undo last change')!.onClick!();
  expect(calls[2].batchId).toBe('prior');
});

function inputIn(tree: ReactNode): Record<string, any> | undefined {
  if (Array.isArray(tree)) return tree.map(inputIn).find(Boolean);
  if (!isValidElement<Record<string, any>>(tree)) return undefined;
  if (tree.props['aria-label'] === 'CSV file') return tree.props;
  return inputIn(tree.props.children as ReactNode);
}

test('a clean public import still registers its successful batch through the real component', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Success registration' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  let batch: string | undefined;
  ui.mutate = async (ref, args) => {
    if (getFunctionName(ref) === 'databaseImports:start') batch = args.batchId;
    return owner.mutation(ref as FunctionReference<'mutation'>, args);
  };
  ui.query = (ref, args) => owner.query(ref as FunctionReference<'query'>, args);
  const old = failedJob({ databaseId, finishedAt: 0 });
  const imported = vi.fn();
  render(old, true, vi.fn(), imported);
  inputIn(ui.tree)!.onChange({ target: { files: [new File(['Name\nImported'], 'import.csv')] } });
  await vi.waitFor(() => {
    render(old, true, vi.fn(), imported);
    expect(ui.buttons.some((b) => b.children === 'Import rows')).toBe(true);
  });
  ui.buttons.find((b) => b.children === 'Import rows')!.onClick!();
  await vi.waitFor(() => expect(imported).toHaveBeenCalledWith(batch), { timeout: 10_000 });
  expect(batch).toBeTruthy();
  expect(
    (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows.map(
      (r: any) => r.values.title,
    ),
  ).toEqual(['Imported']);
});

test('integrity1 actual failed-job callback preserves earlier import and ordinary rows sharing the batch', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Shared batch' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const prior = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    batchId: 'shared',
    rows: [{ title: 'Ordinary' }],
  });
  const start = () =>
    owner.mutation(api.databaseImports.start, {
      databaseId,
      batchId: 'shared',
      total: 1,
      columns: ['title'],
      newProperties: [],
    });
  const first = await start();
  await owner.mutation(api.databaseImports.addChunk, { importId: first, offset: 0, records: [['Earlier import']] });
  await owner.mutation(api.databaseImports.run, { importId: first });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId: first })).toMatchObject({ status: 'done', added: 1 });
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'shared',
    total: 2,
    columns: ['title'],
    newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Partial']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Unwritten']] });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++) await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.stop, { importId, message: 'Stopped' });
  ui.job = await owner.query(api.databaseImports.latest, { databaseId });
  const data = {
    ...(await owner.query(api.databases.get, { databaseId })),
    request: {},
    canEdit: true,
  } as DatabaseData;
  const calls: any[] = [];
  ui.mutate = async (ref, args) => {
    calls.push(args);
    return owner.mutation(ref as FunctionReference<'mutation'>, args);
  };
  renderView(data);
  await ui.buttons.find((b) => b.children === 'Undo imported rows')!.onClick!();
  const rows = (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows;
  console.log('integrity1 actual callback', { calls, rows });
  expect(rows.some((r: any) => r._id === prior.ids[0])).toBe(true);
  expect(rows.map((r: any) => r.values.title).sort()).toEqual(['Earlier import', 'Ordinary']);
});

test('the actual failed-job action refuses old shared scope and leaves every row intact', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Old job scope' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  await owner.mutation(api.databases.rowsAdd, { databaseId, batchId: 'shared', rows: [{ title: 'Ordinary' }] });
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'shared',
    total: 2,
    columns: ['title'],
    newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Partial']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Unwritten']] });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++) await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.stop, { importId, message: 'Stopped' });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { importGroup: undefined }));
  ui.job = await owner.query(api.databaseImports.latest, { databaseId });
  const data = {
    ...(await owner.query(api.databases.get, { databaseId })),
    request: {},
    canEdit: true,
  } as DatabaseData;
  const calls: any[] = [];
  const refusals: string[] = [];
  ui.mutate = async (ref, args) => {
    calls.push(args);
    try {
      return await owner.mutation(ref as FunctionReference<'mutation'>, args);
    } catch (error) {
      refusals.push(String(error));
      throw error;
    }
  };
  renderView(data);
  await ui.buttons.find((b) => b.children === 'Undo imported rows')!.onClick!();
  expect(calls).toHaveLength(1);
  expect(calls[0].importId).toBe(importId);
  expect(refusals).toHaveLength(1);
  expect(refusals[0]).toContain('no reliable Undo provenance');
  expect(
    (await owner.query(api.databases.view, { databaseId, request: {} })).rows.map((r: any) => r.values.title).sort(),
  ).toEqual(['Ordinary', 'Partial']);
});

test('the actual scoped action follows real cursor pages with one undo identity and leaves shared ordinary rows', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Real scoped cursor' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    batchId: 'shared',
    rows: Array.from({ length: 500 }, (_, i) => ({ title: `Ordinary ${i}` })),
  });
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'shared',
    total: 2,
    columns: ['title'],
    newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Partial']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Unwritten']] });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++) await t.mutation(internal.databaseImports.process, { importId });
  await t.mutation(internal.databaseImports.stop, { importId, message: 'Stopped' });
  ui.job = await owner.query(api.databaseImports.latest, { databaseId });
  const data = {
    ...(await owner.query(api.databases.get, { databaseId })),
    request: {},
    canEdit: true,
  } as DatabaseData;
  const calls: any[] = [];
  const answers: any[] = [];
  ui.mutate = async (ref, args) => {
    calls.push(args);
    const result = await owner.mutation(ref as FunctionReference<'mutation'>, args);
    answers.push(result);
    return result;
  };
  renderView(data);
  await ui.buttons.find((b) => b.children === 'Undo imported rows')!.onClick!();
  expect(calls).toHaveLength(2);
  expect(new Set(calls.map((c) => c.undoId)).size).toBe(1);
  expect(calls.every((c) => c.importId === importId && c.batchId === 'shared')).toBe(true);
  expect(calls[1].cursor).toBeTruthy();
  expect(answers.map((a) => [a.restored, a.conflicts])).toEqual([
    [1, 0],
    [0, 0],
  ]);
  const rows = (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows;
  expect(rows).toHaveLength(500);
  expect(rows.every((r: any) => r.values.title.startsWith('Ordinary '))).toBe(true);
}, 120_000);
