// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('../src/homes/active', () => ({ activeHomeClient: () => null, activeHomeId: () => 'local' }));
vi.mock('../src/export/runner', () => ({
  keyOf: () => 'export:workspace:w1',
  isCancel: () => false,
  describeError: (e: unknown) => String(e),
  runExport: async () => ({ blob: new Blob(['zip']), name: 'w1.zip', counts: { docs: 2 }, warnings: [] }),
}));

const { saveAgain, start, subscribe, viewOf } = await import('../src/export/controller');
const key = 'export:workspace:w1';
const why = 'There is not enough space in your Downloads folder to save the file.';

/** The desktop app, refusing to save until `room` is set. */
let room = false;
function enterDesktop() {
  const invoke = vi.fn(async (command: string) => {
    if (command === 'save_page_file_begin') {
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
  room = false;
});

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
