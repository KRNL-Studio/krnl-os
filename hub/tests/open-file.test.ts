// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { coreFileUrl, installDesktopFileOpener, NOT_A_LOCAL_FILE, openFile } from '../src/lib/openFile';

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

test('in the desktop, window.open of a core file saves it and anything else goes on as before', () => {
  const original = vi.fn(() => null);
  window.open = original;
  installDesktopFileOpener();
  expect(window.open).toBe(original);
  enterDesktop();
  installDesktopFileOpener();
  const saved = watchDownloads();
  expect(window.open(`${location.origin}${file}`)).toBeNull();
  expect(saved).toEqual([`${location.origin}${file}`]);
  expect(original).not.toHaveBeenCalled();
  window.open('https://example.test/', '_blank');
  expect(original).toHaveBeenCalledWith('https://example.test/', '_blank', undefined);
  expect(saved).toHaveLength(1);
});
