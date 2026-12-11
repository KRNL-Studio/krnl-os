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
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
  });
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
  useQuery: (ref: FunctionReference<'query'>) =>
    getFunctionName(ref) === 'databaseImports:latest' ? backend.latest : [],
  useAction: () => vi.fn(),
}));
// The system Select is a popup; a plain select is enough to pick a value here.
vi.mock('../src/components/OptionSelect', () => ({
  OptionSelect: ({
    value,
    onChange,
    options,
    'aria-label': label,
  }: {
    'value': string;
    'onChange': (value: string) => void;
    'options': { value: string; label: string }[];
    'aria-label'?: string;
  }) =>
    createElement(
      'select',
      { value, 'aria-label': label, 'onChange': (e: { target: { value: string } }) => onChange(e.target.value) },
      options.map((o) => createElement('option', { key: o.value, value: o.value }, o.label)),
    ),
}));
vi.mock('../src/knowledge/templates', () => ({ downloadFile: vi.fn() }));
vi.mock('../src/components/ui/button', () => ({
  Button: ({ children, disabled, onClick }: ComponentProps<'button'>) =>
    createElement('button', { disabled, onClick }, children),
  buttonVariants: () => '',
}));
vi.mock('../src/components/ui/sheet', () => {
  const part =
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children);
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? children : null),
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
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'code', name: 'Code', type: 'text' },
  ],
} as Doc<'databases'>;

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

const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find((node) => node.textContent === label);
const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
const pick = (label: string, value: string) =>
  act(async () => {
    select(label).value = value;
    select(label).dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });

test('skipping the key column drops it as the import key', async () => {
  backend.get.mockResolvedValue({ status: 'done', total: 1, done: 1, added: 1, updated: 0, errors: [], errorCount: 0 });
  backend.mutate.mockResolvedValue('import');
  const props = {
    database,
    request: {},
    visible: [],
    editable: true,
    mode: 'import' as const,
    imported: vi.fn(),
    undoImport: vi.fn(),
    members: [],
  };
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(ImportExport, props))));
  const file = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(file, 'files', { value: [new dom.File(['Name,Code\nAcme,A1'], 'leads.csv')] });
  await act(async () => {
    file.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);
  });

  await pick('Import key column', 'code');
  expect(select('Import key column').value).toBe('code');
  await pick('Map Code', '');
  expect(select('Import key column').value).toBe('');

  await act(async () => button('Import rows')!.click());
  const start = backend.mutate.mock.calls.find(([name]) => name === 'databaseImports:start');
  expect(start).toBeDefined();
  expect(start![1]).not.toHaveProperty('keyProperty');
});
