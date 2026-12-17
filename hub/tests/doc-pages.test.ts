// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DocEditorHandle } from '../src/docs/DocEditor';

const doc = { _id: 'a'.repeat(32), title: 'Notes', archived: false, updatedAt: 1, workspaceId: 'w' };
const backend = { mutation: vi.fn() };
const exportPage = vi.fn();
const create = vi.fn();
const download = vi.fn();
const openImport = vi.fn();
const startBody = vi.fn();
const flush = vi.fn();
let ready: (handle: Partial<DocEditorHandle>) => void;
let phone = false;
let editable = true;
vi.mock('../src/backend/react', () => ({
  useQuery: (_ref: unknown, args: { docId?: string } | 'skip') => args === 'skip' ? undefined : args.docId ? { doc, canEdit: editable } : [],
  useMutation: () => create,
  useAction: () => exportPage,
  useConvex: () => backend,
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => phone }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w' }, me: { _id: 'me', role: 'owner' }, projects: [], folders: [] }),
  useProject: () => undefined,
  isAdmin: () => true,
  useCan: () => editable,
}));
vi.mock('../src/shell/crumbs', () => ({ homeCrumb: () => ({ label: 'Home' }) }));
vi.mock('../src/shell/PageHeader', () => ({
  PageHeader: ({ actions }: { actions: ReactNode }) => actions,
  PageBody: () => null,
}));
vi.mock('../src/components/Hint', () => ({
  Hint: ({ children }: { children: ReactNode }) => children,
  ShortcutKeys: () => null,
}));
vi.mock('../src/lib/prefetch', () => ({ prefetchDocs: () => {} }));
vi.mock('../src/knowledge/ImportDocument', () => ({ useImportDocument: () => ({ open: openImport }) }));
vi.mock('../src/knowledge/templates', async (original) => ({
  ...(await original<typeof import('../src/knowledge/templates')>()),
  downloadFile: download,
}));
vi.mock('../src/docs/DocContextRail', () => ({ DocToc: () => null, DocContextRail: () => null }));
vi.mock('../src/docs/DocEditor', () => ({
  DocEditor: ({ onReady }: { onReady: typeof ready }) => {
    ready = onReady;
    return null;
  },
}));

const { DocPage } = await import('../src/docs/DocPage');
const { DocsPage } = await import('../src/docs/DocsPage');
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  doc.title = 'Notes';
  doc.archived = false;
  phone = false;
  editable = true;
  backend.mutation.mockResolvedValue(null);
  exportPage.mockResolvedValue({ doc: { title: 'Saved' }, markdown: 'Body', blocks: [{ type: 'paragraph', content: 'Body' }], attachments: [] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function render(library = false) {
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [library ? '/docs' : '/docs/' + doc._id] },
    createElement(Routes, null, createElement(Route, {
      path: '/docs/:docId?', element: createElement(library ? DocsPage : DocPage),
    })))));
  return document.querySelector('textarea')!;
}

const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const menu = (text: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
  .find((item) => item.textContent?.trim() === text);
async function click(element: HTMLElement | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
}

test.each([true, false])('the Knowledge header opens Import from the right menu on a phone (%s)', async (mobile) => {
  phone = mobile;
  await render(true);
  if (mobile) expect(button('More actions')).toBeNull();
  await click(button(mobile ? 'New' : 'More actions'));
  await click(menu('Import Markdown or JSON'));
  expect(openImport).toHaveBeenCalledOnce();
});

test('the library hides both creation menus without edit access', async () => {
  editable = false;
  await render(true);
  expect(button('New')).toBeNull();
  expect(button('More actions')).toBeNull();
});

test('Page in the New menu makes a blank document', async () => {
  create.mockResolvedValue(doc._id);
  await render(true);
  await click(button('New'));
  await click(menu('Page'));
  expect(create).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'w', projectId: undefined });
  expect(exportPage).not.toHaveBeenCalled();
});

test.each([false, true])('Enter waits for the editor unless the title lost focus (%s)', async (leave) => {
  const title = await render();
  title.focus();
  await act(async () => {
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  if (leave) {
    button('Page actions')!.focus();
    title.focus();
  }
  ready({ startBody });
  expect(startBody).toHaveBeenCalledTimes(leave ? 0 : 1);
});

test.each(['title', 'body', 'refused', 'renamed'])('Download Markdown waits for saves (%s)', async (which) => {
  const title = await render();
  const pending = Promise.withResolvers<void>();
  ready({ flush, startBody });
  if (which === 'body') flush.mockReturnValue(pending.promise);
  else backend.mutation.mockReturnValue(pending.promise);
  title.focus();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(title, 'Draft');
    title.dispatchEvent(new Event('input', { bubbles: true }));
    title.blur();
  });
  expect(backend.mutation).toHaveBeenCalledOnce();
  if (which === 'renamed') {
    doc.title = 'Remote edit';
    await render();
    expect(title.value).toBe('Draft');
    expect(document.body.textContent).toContain('Use new title');
  }
  await click(button('Page actions'));
  if (which === 'renamed') {
    await act(async () => pending.reject(new Error('Save refused')));
    const notice = vi.spyOn(toast, 'error');
    await click(menu('Download Markdown'));
    expect(download).not.toHaveBeenCalled();
    expect(exportPage).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/title/i));
    notice.mockRestore();
    return;
  }
  await click(menu('Download Markdown'));
  expect(exportPage).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  if (which === 'refused') {
    await act(async () => pending.reject(new Error('Save refused')));
    expect(exportPage).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  } else {
    await act(async () => pending.resolve());
    expect(flush).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledExactlyOnceWith('Saved', '# Saved\n\nBody\n', 'md');
  }
});

test('a remote archive keeps a tag draft for when the page is restored', async () => {
  await render();
  await click(document.querySelector('[aria-controls="doc-properties"]'));
  await click(document.querySelector('[data-slot="doc-properties"] [data-slot="popover-trigger"]'));
  const input = () => document.querySelector<HTMLInputElement>('[placeholder="Add a tag"]');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'survey, marsh');
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  doc.archived = true;
  await render();
  expect(document.body.textContent).toContain('This page is archived. Restore it to finish editing tags');
  expect(input()).toBeNull();
  expect(create).not.toHaveBeenCalled();
  doc.archived = false;
  await render();
  expect(input()?.value).toBe('survey, marsh');
  expect(create).not.toHaveBeenCalled();
  await act(async () => {
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(create).toHaveBeenCalledExactlyOnceWith({
    docId: doc._id, expectedMetadataVersion: 0, tags: ['survey', 'marsh'],
  });
});
