// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import * as scope from '../src/homes/scope';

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

test('a failed save cannot be retried after another window removes the home', async () => {
  enterDesktop();
  await exportWorkspace();
  expect(viewOf(key)).toMatchObject({ kind: 'done', download: { ok: false } });
  vi.spyOn(scope, 'homeRemoved').mockReturnValue(true);
  room = true;
  await saveAgain(key);
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
  expect(toastSuccess).not.toHaveBeenCalled();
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
  expect(toastSuccess).toHaveBeenCalledWith(
    'Saved w1 (2).zip to your Downloads folder',
    expect.objectContaining({ action: expect.objectContaining({ label: 'Show file' }) }),
  );
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});

test('in a browser an export that finishes while no screen shows it is downloaded without a toast, as before', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const clear = await exportWorkspace();
  expect(click).toHaveBeenCalledTimes(1);
  expect(toastSuccess).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledTimes(2); // the fresh start's, and once downloaded
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});

test('in a browser the row says the export downloaded as soon as the download starts, not after the clean up', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const stop = subscribe(key, () => {});
  const { staging } = await stagingOf();
  const real = staging.clear.bind(staging);
  let cleaned = () => {};
  const held = new Promise<void>((resolve) => (cleaned = resolve));
  // The fresh start's clear goes through; the one after the download waits.
  const clear = vi.spyOn(staging, 'clear').mockImplementation(async (k) => {
    if (clear.mock.calls.length > 1) await held;
    return real(k);
  });
  const started = start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(2));
  expect(viewOf(key)).toMatchObject({ kind: 'done', saving: false, download: { ok: true } });
  cleaned();
  await started;
  stop();
});

test('Download again while the first save cleans up is the one that says how it went', async () => {
  enterDesktop();
  room = true;
  const stop = subscribe(key, () => {});
  const { staging } = await stagingOf();
  const real = staging.clear.bind(staging);
  let cleaned = () => {};
  const held = new Promise<void>((resolve) => (cleaned = resolve));
  // The fresh start's clear goes through; the one after the first save waits.
  const clear = vi.spyOn(staging, 'clear').mockImplementation(async (k) => {
    if (clear.mock.calls.length === 2) await held;
    return real(k);
  });
  const started = start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(2));
  // Saved, and the row says so: Download again is pressed, and that save is held, then Settings is left.
  let release = () => {};
  hold = new Promise<void>((resolve) => (release = resolve));
  const again = saveAgain(key);
  expect(viewOf(key)).toMatchObject({ kind: 'done', saving: true });
  stop();
  cleaned();
  await started;
  // The first save's clean up ends: the export is still saving again, so nothing is said yet and it is kept.
  expect(toastSuccess).not.toHaveBeenCalled();
  expect(viewOf(key)).toMatchObject({ kind: 'done', saving: true });
  release();
  await again;
  expect(toastSuccess).toHaveBeenCalledTimes(1);
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});
