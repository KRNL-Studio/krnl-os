// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));

const { fromBase64 } = await import('../src/homes/native');
const { NO_APP, PART_BYTES, SaveFailed, saveDownload, savedText, saveProblem, toastSaved } = await import(
  '../src/lib/saveDownload'
);

type Call = { command: string; args?: Record<string, unknown> };

/** The desktop, with a stand-in for the app's side of page_file.rs: `answer` decides each command. */
function enterDesktop(answer: (call: Call) => unknown = defaultAnswer) {
  const calls: Call[] = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return answer({ command, args });
  });
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
  return calls;
}

function defaultAnswer({ command }: Call) {
  if (command === 'save_page_file_begin') return 7;
  if (command === 'save_page_file_finish') return 'Board (2).png';
  return null;
}

let click: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  toast.success.mockReset();
  toast.error.mockReset();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a browser downloads the file from a link, as always', async () => {
  let named = '';
  click.mockImplementation(function (this: HTMLAnchorElement) {
    named = this.download;
  });
  const saved = await saveDownload(new Blob(['png']), 'Board.png');
  expect(saved).toEqual({ where: 'browser', name: 'Board.png' });
  expect(named).toBe('Board.png');
  expect(savedText(saved)).toBe('Downloaded Board.png');
});

test('the desktop app is handed the bytes in parts and says the name it saved under', async () => {
  const calls = enterDesktop();
  const bytes = new Uint8Array(PART_BYTES + 3).map((_, i) => i % 251);
  const saved = await saveDownload(new Blob([bytes]), 'Board.png');
  expect(saved).toEqual({ where: 'desktop', name: 'Board (2).png', id: 7 });
  expect(savedText(saved)).toBe('Saved Board (2).png to your Downloads folder');
  expect(click).not.toHaveBeenCalled();
  expect(calls[0]).toEqual({ command: 'save_page_file_begin', args: { name: 'Board.png', size: bytes.length } });
  const writes = calls.filter((c) => c.command === 'save_page_file_write');
  expect(writes.map((w) => w.args?.id)).toEqual([7, 7]);
  const sent = writes.map((w) => fromBase64(String(w.args?.part)));
  expect(sent.map((p) => p.length)).toEqual([PART_BYTES, 3]);
  expect(Buffer.concat(sent).equals(Buffer.from(bytes))).toBe(true);
  expect(calls.at(-1)).toEqual({ command: 'save_page_file_finish', args: { id: 7 } });
});

test('an empty file is still saved, with no parts', async () => {
  const calls = enterDesktop();
  await saveDownload(new Blob([]), 'empty.json');
  expect(calls.map((c) => c.command)).toEqual(['save_page_file_begin', 'save_page_file_finish']);
});

test('the desktop says why a file was not saved, never that it was', async () => {
  const why = 'There is no Downloads folder to save the file in.';
  const calls = enterDesktop(({ command }) => {
    if (command === 'save_page_file_begin') throw why;
    return null;
  });
  const failed = saveDownload(new Blob(['png']), 'Board.png');
  await expect(failed).rejects.toThrow(SaveFailed);
  await expect(failed).rejects.toThrow(`Board.png was not saved. ${why}`);
  expect(calls.map((c) => c.command)).toEqual(['save_page_file_begin']);
  expect(click).not.toHaveBeenCalled();
  expect(saveProblem(await failed.catch((e: unknown) => e))).toBe(`Board.png was not saved. ${why}`);
});

test('a save that fails part way is stopped, so the app leaves nothing behind', async () => {
  const why = 'There is not enough space in your Downloads folder to save the file.';
  const calls = enterDesktop((call) => {
    if (call.command === 'save_page_file_finish') throw why;
    return defaultAnswer(call);
  });
  await expect(saveDownload(new Blob(['png']), 'Board.png')).rejects.toThrow(`Board.png was not saved. ${why}`);
  await vi.waitFor(() => expect(calls.at(-1)).toEqual({ command: 'save_page_file_cancel', args: { id: 7 } }));
});

test('a desktop window that cannot reach the app says so rather than pretending', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });
  await expect(saveDownload(new Blob(['png']), 'Board.png')).rejects.toThrow(`Board.png was not saved. ${NO_APP}`);
  expect(click).not.toHaveBeenCalled();
});

test('only a failed save gives its own words; anything else keeps the caller’s', () => {
  expect(saveProblem(new SaveFailed('a.zip', 'No room.'))).toBe('a.zip was not saved. No room.');
  expect(saveProblem(new Error('internal detail'))).toBe('Something went wrong. Try again.');
  expect(saveProblem(new Error('x'), () => 'fallback')).toBe('fallback');
});

test('a file the app saved offers Show file, which names the save by its id and never a path', async () => {
  const calls = enterDesktop();
  const saved = await saveDownload(new Blob(['png']), 'Board.png');
  toastSaved(saved, { id: 'drawing' });
  const [text, options] = toast.success.mock.calls[0];
  expect(text).toBe('Saved Board (2).png to your Downloads folder');
  // One ghost action, and 8 seconds with it (spec 3.17).
  expect(options).toMatchObject({ id: 'drawing', duration: 8000, action: { label: 'Show file' } });
  options.action.onClick();
  await vi.waitFor(() => expect(calls.at(-1)).toEqual({ command: 'save_page_file_show', args: { id: 7 } }));
});

test('Show file says why when the file is no longer there', async () => {
  enterDesktop(({ command }) => {
    if (command === 'save_page_file_show') throw 'KRNL OS cannot find this file now. Look for it in your Downloads folder.';
    return defaultAnswer({ command });
  });
  toastSaved(await saveDownload(new Blob(['png']), 'Board.png'));
  toast.success.mock.calls[0][1].action.onClick();
  await vi.waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith('KRNL OS cannot find this file now. Look for it in your Downloads folder.'),
  );
});

test('Show file says the app did not answer when the page has lost its way to it', async () => {
  enterDesktop();
  toastSaved(await saveDownload(new Blob(['png']), 'Board.png'));
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  toast.success.mock.calls[0][1].action.onClick();
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(NO_APP));
});

test('a browser says it downloaded the file, with nothing to show: the browser has its own list', async () => {
  toastSaved(await saveDownload(new Blob(['png']), 'Board.png'), { id: 'drawing' });
  expect(toast.success).toHaveBeenCalledExactlyOnceWith('Downloaded Board.png', { id: 'drawing' });
});
