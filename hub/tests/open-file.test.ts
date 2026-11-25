// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { coreFileUrl, NOT_A_FILE_LINK, NOT_A_LOCAL_FILE, openFile, openFileBlock } from '../src/lib/openFile';

const file = '/api/storage/abc?storageId=k1&token=t.s';
const enterDesktop = () => Object.defineProperty(window, '__KRNL_LOCAL__', { value: {}, configurable: true });

/** The links the page asked to download: an anchor with `download`, clicked. */
function watchDownloads() {
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download')) saved.push(this.href);
  });
  return saved;
}

afterEach(() => {
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  vi.restoreAllMocks();
});

test('only the page origin’s own storage links are core files', () => {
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
  const saved = watchDownloads();
  const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
  const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const result = openFile(async () => {
    expect(open).toHaveBeenCalledWith('', '_blank');
    return `https://files.example${file}`;
  });
  expect(await result).toBe('opened');
  expect(tab.opener).toBeNull();
  expect(tab.location.href).toBe(`https://files.example${file}`);
  expect(saved).toEqual([]);
});

test('a browser that blocks the tab says so, and a failed lookup closes the tab', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  expect(await openFile(async () => file)).toBe('blocked');
  const tab = { opener: null, location: { href: '' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  await expect(openFile(async () => Promise.reject(new Error('This file is unavailable.')))).rejects.toThrow(
    'This file is unavailable.',
  );
  expect(tab.close).toHaveBeenCalled();
});

test('the desktop saves a core file without opening a window', async () => {
  enterDesktop();
  const saved = watchDownloads();
  const open = vi.spyOn(window, 'open');
  expect(await openFile(async () => file)).toBe('saved');
  expect(saved).toEqual([`${location.origin}${file}`]);
  expect(open).not.toHaveBeenCalled();
  expect(document.querySelector('a[download]')).toBeNull();
});

test('the desktop refuses a file on another origin', async () => {
  enterDesktop();
  const saved = watchDownloads();
  await expect(openFile(async () => `https://remote.example${file}`)).rejects.toThrow(NOT_A_LOCAL_FILE);
  expect(saved).toEqual([]);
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

const say = () => ({ info: vi.fn(), error: vi.fn() });

test('the file block button saves a core file in the desktop and says so, without window.open', async () => {
  enterDesktop();
  const saved = watchDownloads();
  const open = vi.spyOn(window, 'open');
  const told = say();
  const resolve = vi.fn(async (link: string) => (link === 'atlas://file/k1' ? file : link));
  await openFileBlock('atlas://file/k1', resolve, told);
  expect(resolve).toHaveBeenCalledWith('atlas://file/k1');
  expect(saved).toEqual([`${location.origin}${file}`]);
  expect(told.info).toHaveBeenCalledWith('Saving the file to your Downloads folder.');
  expect(open).not.toHaveBeenCalled();
});

test('the file block button says why a remote or external file cannot open in the desktop', async () => {
  enterDesktop();
  const saved = watchDownloads();
  for (const link of [`https://remote.example${file}`, 'https://example.test/report.pdf']) {
    const told = say();
    await openFileBlock(link, undefined, told);
    expect(told.error).toHaveBeenCalledWith(NOT_A_LOCAL_FILE);
  }
  expect(saved).toEqual([]);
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

test('window.open is left alone in the desktop: a same-origin storage link from another caller is not saved', async () => {
  enterDesktop();
  const native = window.open;
  await import('../src/docs/documentToolbar');
  expect(window.open).toBe(native);
});

test("the editor toolbar replaces only BlockNote's download button", async () => {
  const { getFormattingToolbarItems } = await import('@blocknote/react');
  const { documentToolbarItems } = await import('../src/docs/documentToolbar');
  const { FileOpenButton } = await import('../src/docs/FileOpenButton');
  const theirs = getFormattingToolbarItems();
  const ours = documentToolbarItems();
  expect(ours.map((item) => item.key)).toEqual(theirs.map((item) => item.key));
  const changed = ours.filter((item, i) => item.type !== theirs[i].type);
  expect(changed.map((item) => [item.key, item.type])).toEqual([['fileDownloadButton', FileOpenButton]]);
});
