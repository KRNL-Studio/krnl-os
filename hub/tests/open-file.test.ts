// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import {
  coreFileUrl,
  NOT_A_FILE_LINK,
  NOT_A_LOCAL_FILE,
  openFile,
  openFileBlock,
  savedMessage,
} from '../src/lib/openFile';

const file = '/api/storage/abc?storageId=k1&token=t.s';

/** The desktop, with a stand-in for the app's side: `answer` is what `save_core_file` does with a link. */
function enterDesktop(answer: (link: string) => Promise<string> = async () => 'report.pdf') {
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command !== 'save_core_file') throw new Error(`unexpected command ${command}`);
    return answer(String(args?.link));
  });
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
  return invoke;
}

afterEach(() => {
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  vi.restoreAllMocks();
});

test('only the page origin’s own signed storage links are core files', () => {
  expect(coreFileUrl(file)?.href).toBe(`${location.origin}${file}`);
  expect(coreFileUrl(`${location.origin}${file}`)).not.toBeNull();
  for (const link of [
    `https://elsewhere.example${file}`,
    `//elsewhere.example${file}`,
    '/api/storage/',
    '/api/storage/abc/def?storageId=k1&token=t.s',
    '/api/storage/abc?storageId=k1&token=t.s&__path=health',
    '/api/storage/abc?__path=mcp/authorize&storageId=k1&token=t.s',
    '/api/storage/abc?storageId=k1&token=t.s&x=1',
    '/api/storage/abc?storageId=k1&token=t.s&token=u.v',
    '/api/storage/abc?storageId=&token=t.s',
    '/api/storage/abc?storageId=k1',
    '/api/storage/abc',
    `${file}#x`,
    '/api/storage/../rpc',
    '/api/rpc',
    'javascript:alert(1)',
    `blob:${location.origin}/0f6b`,
    'http://[not a url',
  ]) {
    expect(coreFileUrl(link), link).toBeNull();
  }
});

test('a browser opens the file in a tab it opened before waiting, with no opener', async () => {
  const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
  const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const result = openFile(async () => {
    expect(open).toHaveBeenCalledWith('', '_blank');
    return `https://files.example${file}`;
  });
  expect(await result).toEqual({ outcome: 'opened' });
  expect(tab.opener).toBeNull();
  expect(tab.location.href).toBe(`https://files.example${file}`);
});

test('a browser that blocks the tab says so, and a failed lookup closes the tab', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  expect(await openFile(async () => file)).toEqual({ outcome: 'blocked' });
  const tab = { opener: null, location: { href: '' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  await expect(openFile(async () => Promise.reject(new Error('This file is unavailable.')))).rejects.toThrow(
    'This file is unavailable.',
  );
  expect(tab.close).toHaveBeenCalled();
});

test('a browser never puts a link that is not a web address into the tab', async () => {
  for (const link of ['javascript:alert(1)', 'data:text/html,hi']) {
    const tab = { opener: null, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    await expect(openFile(async () => link)).rejects.toThrow(NOT_A_FILE_LINK);
    expect(tab.location.href).toBe('');
    expect(tab.close).toHaveBeenCalled();
  }
});

test('a browser still opens a file block’s blob link', async () => {
  const blob = `blob:${location.origin}/0f6b`;
  const tab = { opener: null, location: { href: '' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  expect(await openFile(async () => blob)).toEqual({ outcome: 'opened' });
  expect(tab.location.href).toBe(blob);
});

test('the desktop asks the app to save a core file, opens no window, and gives the saved name', async () => {
  const invoke = enterDesktop(async () => 'report (2).pdf');
  const open = vi.spyOn(window, 'open');
  expect(await openFile(async () => file)).toEqual({ outcome: 'saved', name: 'report (2).pdf' });
  expect(invoke).toHaveBeenCalledWith('save_core_file', { link: `${location.origin}${file}` });
  expect(open).not.toHaveBeenCalled();
});

test('the desktop refuses a remote, external or blob link without asking the app', async () => {
  const invoke = enterDesktop();
  for (const link of [
    `https://remote.example${file}`,
    'https://example.test/report.pdf',
    `blob:${location.origin}/0f6b`,
  ]) {
    await expect(openFile(async () => link)).rejects.toThrow(NOT_A_LOCAL_FILE);
  }
  expect(invoke).not.toHaveBeenCalled();
});

test('the app’s refusal is what the person is told', async () => {
  enterDesktop(async () => Promise.reject('There is no Downloads folder to save the file in.'));
  await expect(openFile(async () => file)).rejects.toThrow('There is no Downloads folder to save the file in.');
  const told = { info: vi.fn(), error: vi.fn() };
  await openFileBlock(file, undefined, told);
  expect(told.error).toHaveBeenCalledWith('There is no Downloads folder to save the file in.');
  expect(told.info).not.toHaveBeenCalled();
});

const say = () => ({ info: vi.fn(), error: vi.fn() });

test('the file block button saves a core file in the desktop and says the saved name', async () => {
  enterDesktop(async () => 'report.pdf');
  const told = say();
  const resolve = vi.fn(async (link: string) => (link === 'atlas://file/k1' ? file : link));
  await openFileBlock('atlas://file/k1', resolve, told);
  expect(resolve).toHaveBeenCalledWith('atlas://file/k1');
  expect(told.info).toHaveBeenCalledWith('Saved report.pdf to your Downloads folder.');
  expect(savedMessage('')).toBe('Saved the file to your Downloads folder.');
});

test('the file block button says why a remote or external file cannot open in the desktop', async () => {
  enterDesktop();
  for (const link of [`https://remote.example${file}`, 'https://example.test/report.pdf']) {
    const told = say();
    await openFileBlock(link, undefined, told);
    expect(told.error).toHaveBeenCalledWith(NOT_A_LOCAL_FILE);
  }
});

test('the file block button opens the file in a browser tab, and says when the tab was blocked', async () => {
  const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const told = say();
  await openFileBlock('atlas://file/k1', async () => `https://files.example${file}`, told);
  expect(tab.location.href).toBe(`https://files.example${file}`);
  expect(told.info).not.toHaveBeenCalled();
  expect(told.error).not.toHaveBeenCalled();
  vi.spyOn(window, 'open').mockReturnValue(null);
  await openFileBlock(file, undefined, told);
  expect(told.error).toHaveBeenCalledWith(expect.stringContaining('blocked the file window'));
});

test('window.open is left alone in the desktop', async () => {
  enterDesktop();
  const native = window.open;
  await import('../src/docs/documentToolbar');
  expect(window.open).toBe(native);
});

test("the editor toolbar replaces only BlockNote's download and replace-file buttons", async () => {
  const { getFormattingToolbarItems } = await import('@blocknote/react');
  const { documentToolbarItems } = await import('../src/docs/documentToolbar');
  const { FileOpenButton } = await import('../src/docs/FileOpenButton');
  const { FileReplaceButton } = await import('../src/docs/FileReplaceButton');
  const theirs = getFormattingToolbarItems();
  const ours = documentToolbarItems();
  expect(ours.map((item) => item.key)).toEqual(theirs.map((item) => item.key));
  const changed = ours.filter((item, i) => item.type !== theirs[i].type);
  // Replacing a file opens the app's own panel, not the browser's file field (F43).
  expect(changed.map((item) => [item.key, item.type])).toEqual([
    ['replaceFileButton', FileReplaceButton],
    ['fileDownloadButton', FileOpenButton],
  ]);
});

test('the file block button reads a refusal from the core in its own words, not as raw JSON', async () => {
  const { ConvexError } = await import('convex/values');
  enterDesktop();
  const told = say();
  const resolve = vi.fn(async () => {
    throw new ConvexError({ code: 'forbidden', message: 'You no longer have access to this file.' });
  });
  await openFileBlock('atlas://file/k1', resolve, told);
  expect(told.error).toHaveBeenCalledWith('You no longer have access to this file.');
});

test('a failure of our own keeps its words; anything else gets the plain fallback', async () => {
  const { readableError } = await import('../src/lib/errors');
  const { ConvexError } = await import('convex/values');
  expect(readableError(new Error('This file is unavailable or you no longer have access.'))).toBe(
    'This file is unavailable or you no longer have access.',
  );
  expect(readableError(new ConvexError({ message: 'Only the owner can remove this file.' }))).toBe(
    'Only the owner can remove this file.',
  );
  expect(readableError(new Error(''))).toBe('Something went wrong. Try again.');
  expect(readableError('nope')).toBe('Something went wrong. Try again.');
});
