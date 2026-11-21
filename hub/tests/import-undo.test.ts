import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Doc, Id } from '../convex/_generated/dataModel';

const dom = await vi.hoisted(async () => {
  const { Window } = await import('happy-dom');
  const window = new Window({ url: 'http://localhost' });
  // The column mapping is the system Select, which asks what kind of element it stands on.
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement });
  return window;
});

const backend = vi.hoisted(() => ({
  latest: undefined as Doc<'databaseImports'> | undefined,
  get: vi.fn(),
  mutate: vi.fn(),
}));

vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ query: backend.get }),
  useMutation: (ref: FunctionReference<'mutation'>) => (args: unknown) => backend.mutate(getFunctionName(ref), args),
  useQuery: (ref: FunctionReference<'query'>) => getFunctionName(ref) === 'databaseImports:latest' ? backend.latest : [],
  useAction: () => vi.fn(),
}));
vi.mock('../src/knowledge/templates', () => ({ downloadFile: vi.fn() }));
vi.mock('../src/components/ui/button', () => ({
  Button: ({ children, disabled, onClick }: ComponentProps<'button'>) =>
    createElement('button', { disabled, onClick }, children),
  buttonVariants: () => '',
}));
vi.mock('../src/components/ui/sheet', () => {
  const part = (tag: string) => ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => open ? children : null,
    SheetContent: part('section'),
    SheetHeader: part('header'),
    SheetTitle: part('h2'),
    SheetDescription: part('p'),
  };
});
const { ImportExport } = await import('../src/databases/ImportExport');

const database = {
  _id: 'database',
  name: 'Leads',
  properties: [{ id: 'title', name: 'Name', type: 'title' }],
} as Doc<'databases'>;
const failed: Doc<'databaseImports'> = {
  _id: 'partial' as Id<'databaseImports'>,
  _creationTime: 1,
  workspaceId: 'workspace' as Id<'workspaces'>,
  createdBy: 'member' as Id<'members'>,
  databaseId: database._id,
  batchId: 'failed-import-batch',
  status: 'failed',
  total: 2,
  received: 2,
  done: 1,
  columns: ['title'],
  startedAt: 1,
  added: 1,
  updated: 0,
  errors: [],
  errorCount: 0,
  message: 'The import stopped after writing one row.',
};
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  backend.latest = undefined;
  backend.get.mockReset();
  backend.mutate.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) => Array.from(host.querySelectorAll('button')).find((node) => node.textContent === label);
async function show(undoImport: (batchId: string) => Promise<void>) {
  const props = { database, request: {}, visible: [], editable: true, mode: 'import' as const, imported: vi.fn(), undoImport, members: [] };
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(ImportExport, props))));
}

test.each(['current', 'reloaded'])('Undo targets its own batch in a %s failed import', async (source) => {
  if (source === 'reloaded') backend.latest = { ...failed, finishedAt: Date.now() };
  backend.get.mockResolvedValue(failed);
  backend.mutate.mockResolvedValue(failed._id);
  const undoImport = vi.fn(async (_batchId: string) => {});
  await show(undoImport);
  if (source === 'current') {
    const file = host.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(file, 'files', { value: [new dom.File(['Name\nAcme'], 'leads.csv')] });
    await act(async () => { file.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event); });
    await act(async () => button('Import rows')!.click());
  }
  expect(host.textContent).toContain(failed.message);
  expect(button('Undo import')).toBeDefined();
  await act(async () => button('Undo import')!.click());
  expect(undoImport).toHaveBeenCalledExactlyOnceWith(failed.batchId);
  expect(button('Undo import')).toBeUndefined();
});

test('a failed import that committed no rows has no Undo', async () => {
  backend.latest = { ...failed, added: 0, done: 0, finishedAt: Date.now() };
  await show(vi.fn());
  expect(host.textContent).toContain(failed.message);
  expect(button('Undo import')).toBeUndefined();
});

test('a reloaded paused import sends only the original rows it still needs', async () => {
  backend.latest = { ...failed, status: 'writing', sourceNeeded: 1 };
  backend.get.mockResolvedValue({ ...failed, status: 'done', done: 2, added: 2 });
  await show(vi.fn());
  expect(host.textContent).toContain('Choose the original source');
  const file = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(file, 'files', { value: [new dom.File(['Name\nFirst\nSecond'], 'leads.csv')] });
  await act(async () => { file.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event); });
  await act(async () => button('Resume import')!.click());
  expect(backend.mutate).toHaveBeenCalledExactlyOnceWith('databaseImports:addChunk', {
    importId: failed._id, offset: 1, records: [['Second']],
  });
  expect(host.textContent).toContain('2 rows imported');
});
