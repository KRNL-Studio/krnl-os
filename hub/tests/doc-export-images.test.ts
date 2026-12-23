// @vitest-environment happy-dom
// Download Markdown puts a page's images inside the file, within a size budget. An image too big for the room left
// is never read: its stored size says so before a byte is fetched (a phone tab would not survive reading 150 MB to
// drop it). And whatever the Markdown leaves out is said once, in one short warning.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { dataLength, imageAsData, lossMessage, type StoredFile } from '../src/docs/useReadableExport';

const URL_OF = 'atlas://file/kg2038kx88qftw1xnys9m4dc1zh863hq';
const PNG_BYTES = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) =>
  c.charCodeAt(0),
);
const stored = (size: number, contentType = 'image/png'): StoredFile => ({ url: 'http://localhost/api/storage/x', size, contentType });

afterEach(() => vi.unstubAllGlobals());

describe('an image is read only when it fits the room left', () => {
  test('too big by its stored size: nothing is fetched', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const room = 1000;
    expect(await imageAsData(URL_OF, room, async () => stored(150 * 1024 * 1024))).toBeUndefined();
    expect(await imageAsData(URL_OF, room, async () => stored(dataLength(room, 'image/png')))).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a file that is not an image, or not a file of this page, is never fetched', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await imageAsData(URL_OF, 1e9, async () => stored(10, 'application/pdf'))).toBeUndefined();
    expect(await imageAsData(URL_OF, 1e9, async () => undefined)).toBeUndefined();
    expect(await imageAsData('https://example.com/a.png', 1e9, async () => stored(10))).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a server that says it will send more than the room is stopped before the body is read', async () => {
    const cancel = vi.fn(async () => undefined);
    const blob = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, headers: new Headers({ 'content-length': String(50 * 1024 * 1024) }), body: { cancel }, blob })),
    );
    expect(await imageAsData(URL_OF, 10_000, async () => stored(100))).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
    expect(blob).not.toHaveBeenCalled();
  });

  test('with no size from the store nor the server, nothing is read', async () => {
    const cancel = vi.fn(async () => undefined);
    const blob = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, headers: new Headers(), body: { cancel }, blob })));
    expect(await imageAsData(URL_OF, 10_000, async () => ({ ...stored(0), size: null }))).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
    expect(blob).not.toHaveBeenCalled();
  });

  test('an image that fits comes back as a data address', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob([PNG_BYTES], { type: 'image/png' }), { headers: { 'content-type': 'image/png' } })),
    );
    const data = await imageAsData(URL_OF, 10_000, async () => stored(PNG_BYTES.length));
    expect(data).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
    expect(data!.length).toBe(dataLength(PNG_BYTES.length, 'image/png'));
  });
});

describe('what was left out is said once', () => {
  test('kinds of formatting first, then the things counted', () => {
    expect(lossMessage({ files: 2, colours: 1 })).toBe('Some formatting does not fit in Markdown: colours and 2 files were left out.');
    expect(lossMessage({ underline: 1 })).toBe('Some formatting does not fit in Markdown: underline was left out.');
    expect(lossMessage({ images: 1, mergedCells: 1, alignment: 1 })).toBe(
      'Some formatting does not fit in Markdown: alignment, merged cells and one image were left out.',
    );
    expect(lossMessage({ views: 2, apps: 1 })).toBe(
      'Some formatting does not fit in Markdown: 2 database views and an app page were left out.',
    );
  });

  test('a copy, which never carries images, says where to get them', () => {
    expect(lossMessage({ images: 3 }, true)).toBe(
      'Some formatting does not fit in Markdown: 3 images were left out. Download Markdown puts the images in.',
    );
    expect(lossMessage({ colours: 1 }, true)).toBe('Some formatting does not fit in Markdown: colours were left out.');
  });

  test('the same warning names changes to table headers and numbered lists', () => {
    const warning = lossMessage({ headerlessTable: 1, listRestart: 1, underline: 1 });
    expect(warning).toContain('tables without a header row');
    expect(warning).toContain('list restarts at one');
    expect(warning).toContain('underline');
  });

  test('nothing left out, nothing said', () => {
    expect(lossMessage({})).toBeUndefined();
    expect(lossMessage({ images: 0 })).toBeUndefined();
  });
});
