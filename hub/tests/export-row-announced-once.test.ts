// @vitest-environment happy-dom
// The export row's live line is read out once, with how the save went: "Saving …" shows while the app writes a large
// ZIP, but a screen reader never hears it first and then the result.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../src/backend/react', async (actual) => ({
  ...(await actual<typeof import('../src/backend/react')>()),
  useConvex: () => ({ query: async () => null }),
}));
vi.mock('../src/homes/active', () => ({ activeHomeClient: () => null, activeHomeId: () => 'local' }));
vi.mock('../src/export/runner', () => ({
  keyOf: () => 'export:workspace:w1',
  isCancel: () => false,
  describeError: (e: unknown) => String(e),
  runExport: async () => ({ blob: new Blob(['zip']), name: 'w1.zip', counts: { docs: 2 }, warnings: [] }),
}));

const { ExportRow } = await import('../src/export/ExportCard');
const { start, saveAgain, viewOf } = await import('../src/export/controller');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let release = () => {};
let held = Promise.resolve();
/** The app's next save waits to begin until the test calls `release`. */
const hold = () => (held = new Promise<void>((resolve) => (release = resolve)));
const invoke = vi.fn();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The desktop app, which waits to answer until the test lets it.
  hold();
  invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'save_page_file_begin') {
      await held;
      return 1;
    }
    if (command === 'save_page_file_finish') return 'w1.zip';
    return null;
  });
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  vi.unstubAllGlobals();
});

/** What each live line on the row says now. */
const live = () => [...host.querySelectorAll('[aria-live]')].map((el) => el.textContent ?? '');

test('while the app saves the row says so, and its live line says only how it went', async () => {
  const target = { scope: 'workspace', workspaceId: 'w1' } as never;
  await act(async () => {
    root.render(createElement(ExportRow, { target, title: 'Workspace', description: 'All of it', action: 'Export' }));
  });
  let done!: Promise<void>;
  await act(async () => {
    done = start(target, async () => null, { fresh: true });
    // The ZIP is built and the app is writing it: the row renders once this scope ends.
    await vi.waitFor(() => expect(viewOf('export:workspace:w1')).toMatchObject({ kind: 'done', saving: true }));
  });
  // Still saving: shown, never announced.
  expect(host.textContent).toContain('Saving w1.zip, 1 KB');
  expect(live().join('')).not.toContain('Saving');
  await act(async () => {
    release();
    await done;
  });
  expect(host.textContent).not.toContain('Saving');
  expect(live()).toEqual(['Saved w1.zip to your Downloads folder, 1 KB']);
  // A long name wraps at word boundaries. On a phone the buttons leave the whole line to it.
  const line = host.querySelector('[aria-live]')!;
  expect(line.parentElement!.classList.contains('break-words')).toBe(true);
  expect(line.closest('[data-slot="settings-row"]')!.firstElementChild!.classList.contains('max-md:flex-col')).toBe(true);
  // Download again: the line goes quiet while it saves, and says how it went once more.
  hold();
  let again!: Promise<void>;
  await act(async () => {
    again = saveAgain('export:workspace:w1');
    await vi.waitFor(() => expect(viewOf('export:workspace:w1')).toMatchObject({ kind: 'done', saving: true }));
  });
  expect(host.textContent).toContain('Saving w1.zip, 1 KB');
  expect(live()).toEqual(['']);
  await act(async () => {
    release();
    await again;
  });
  expect(live()).toEqual(['Saved w1.zip to your Downloads folder, 1 KB']);
});

test('in the app the row can show the saved file, by its save only', async () => {
  const target = { scope: 'workspace', workspaceId: 'w1' } as never;
  await act(async () => {
    root.render(createElement(ExportRow, { target, title: 'Workspace', description: 'All of it', action: 'Export' }));
  });
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  let done!: Promise<void>;
  await act(async () => {
    done = start(target, async () => null, { fresh: true });
    await vi.waitFor(() => expect(viewOf('export:workspace:w1')).toMatchObject({ kind: 'done', saving: true }));
  });
  expect(button('Show file')).toBeUndefined();
  await act(async () => {
    release();
    await done;
  });
  await act(async () => {
    button('Show file')!.click();
  });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('save_page_file_show', { id: 1 }));
});
