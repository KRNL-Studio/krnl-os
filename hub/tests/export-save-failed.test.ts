// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';

const { toastError, toastSuccess } = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess } }));
vi.mock('../src/homes/active', () => ({ activeHomeClient: () => null, activeHomeId: () => 'local' }));
vi.mock('../src/export/runner', () => ({
  keyOf: () => 'export:workspace:w1',
  isCancel: () => false,
  describeError: (e: unknown) => String(e),
  runExport: async () => ({ blob: new Blob(['zip']), name: 'w1.zip', counts: { docs: 2 }, warnings: [] }),
}));

const { saveAgain, stagingOf, start, subscribe, viewOf } = await import('../src/export/controller');
const key = 'export:workspace:w1';
const why = 'There is not enough space in your Downloads folder to save the file.';
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

/** The desktop app, refusing to save until `room` is set. `hold`, when set, keeps a save waiting until it ends. */
let room = false;
let hold: Promise<void> | null = null;
function enterDesktop() {
  const invoke = vi.fn(async (command: string) => {
    if (command === 'save_page_file_begin') {
      await hold;
      if (!room) throw why;
      return 1;
    }
    if (command === 'save_page_file_finish') return 'w1 (2).zip';
    return null;
  });
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
}

afterEach(() => {
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  vi.restoreAllMocks();
  toastError.mockReset();
  toastSuccess.mockReset();
  room = false;
  hold = null;
});

/** Start a workspace export, with the staging's clear counted. */
async function exportWorkspace() {
  const { staging } = await stagingOf();
  const clear = vi.spyOn(staging, 'clear');
  await start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  return clear;
}

test('an export the app could not save says why on its row, and saves when asked again', async () => {
  enterDesktop();
  const stop = subscribe(key, () => {});
  await start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  expect(viewOf(key)).toMatchObject({ kind: 'done', download: { ok: false, text: `w1.zip was not saved. ${why}` } });
  expect(toastError).not.toHaveBeenCalled();
  room = true;
  await saveAgain(key);
  expect(viewOf(key)).toMatchObject({
    kind: 'done',
    download: { ok: true, text: 'Saved w1 (2).zip to your Downloads folder' },
  });
  stop();
});

test('an export that fails to save while no screen shows it says so, and is kept to save again', async () => {
  enterDesktop();
  await start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  expect(toastError).toHaveBeenCalledWith(`w1.zip was not saved. ${why}`);
  expect(viewOf(key)).toMatchObject({ kind: 'done', download: { ok: false } });
});

test('an export the app could not save is kept, staged pages and all, when Settings is left', async () => {
  enterDesktop();
  const stop = subscribe(key, () => {});
  const clear = await exportWorkspace();
  expect(clear).toHaveBeenCalledTimes(1); // only the fresh start's
  stop();
  await flush();
  expect(viewOf(key)).toMatchObject({ kind: 'done', download: { ok: false } });
  // Saved at last: the staged pages go.
  room = true;
  const back = subscribe(key, () => {});
  await saveAgain(key);
  expect(clear).toHaveBeenCalledTimes(2);
  back();
});

test('Download again saves once at a time, and says how it went when no row shows it any more', async () => {
  enterDesktop();
  const stop = subscribe(key, () => {});
  await exportWorkspace();
  room = true;
  let release = () => {};
  hold = new Promise<void>((resolve) => (release = resolve));
  const first = saveAgain(key);
  expect(viewOf(key)).toMatchObject({ kind: 'done', saving: true });
  await saveAgain(key); // a second press while the first runs does nothing
  stop(); // Settings is left while it saves
  release();
  await first;
  const invoke = (window as unknown as { __TAURI_INTERNALS__: { invoke: ReturnType<typeof vi.fn> } })
    .__TAURI_INTERNALS__.invoke;
  const begins = invoke.mock.calls.filter(([command]) => command === 'save_page_file_begin');
  expect(begins).toHaveLength(2); // the failed first save, and one Download again
  expect(toastSuccess).toHaveBeenCalledWith('Saved w1 (2).zip to your Downloads folder');
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});
