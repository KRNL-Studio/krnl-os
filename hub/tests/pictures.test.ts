// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { inlineImages } from '../src/boards/boardExport';
import { openFile } from '../src/lib/openFile';
import { pictureAt, thumbnail, wholePicture } from '../src/lib/pictures';

/* A browser holds a picture at its own size however small it is on the page, so what an <img> shows asks the core for
   a copy the size of its frame. Whatever is opened, saved or stored is the file itself. */

const file = '/api/storage/abc123?storageId=k1&token=cGF5bG9hZA.c2ln';
const query = vi.hoisted(() => vi.fn());
vi.mock('../src/backend/react', () => ({
  useQuery: (_: unknown, args: unknown) => (args === 'skip' ? undefined : query()),
  useConvex: () => ({ query }),
}));
vi.mock('convex/react', () => ({ useConvex: () => ({ query }) }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ getAccessToken: async () => null }) }));

beforeEach(() => {
  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(() => {
  document.body.innerHTML = '';
  query.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What a hook gives, or a component draws. */
async function drawn(node: () => ReturnType<typeof h> | null) {
  const host = document.body.appendChild(document.createElement('div'));
  await act(async () => createRoot(host).render(h(node)));
  return host;
}

describe('the link a picture is shown from', () => {
  test('says how large it is shown, in the pixels of the screen', () => {
    expect(pictureAt(file, 448, 240)).toBe(`${file}&w=896&h=480`);
    expect(pictureAt(`https://home.example${file}`, 100.2)).toBe(`https://home.example${file}&w=201`);
    // Asked again at another size, and never both.
    expect(pictureAt(pictureAt(file, 448, 240), 300)).toBe(`${file}&w=600`);
    expect(wholePicture(pictureAt(file, 448, 240))).toBe(file);
  });

  test('is left alone when it is not to a stored file', () => {
    for (const url of [
      'https://example.com/photo.jpg?size=3',
      'https://example.com/api/storage/photo.jpg?w=20',
      'data:image/png;base64,AAAA',
      'blob:https://app.example/1',
      'atlas://file/k1',
      '/brand/krnl-os-mark.svg',
    ]) {
      expect(pictureAt(url, 100)).toBe(url);
      expect(wholePicture(url)).toBe(url);
    }
  });
});

describe('a stored picture', () => {
  test('on a message or an issue is asked for at the size of its frame', async () => {
    query.mockReturnValue({ url: file });
    const { AttachedFiles } = await import('../src/attachments/AttachUI');
    const picture = { storageId: 's1' as never, name: 'photo.jpg', size: 2048, contentType: 'image/jpeg' };
    const host = await drawn(() => h(AttachedFiles, { files: [picture] }));
    expect(host.querySelector('img')!.getAttribute('src')).toBe(`${file}&w=896&h=480`);
  });

  test('on a page is asked for as wide as the column, and another file is not', async () => {
    const { useDocumentAttachments } = await import('../src/knowledge/attachments');
    let resolve: (url: string) => Promise<string>;
    await drawn(() => {
      resolve = useDocumentAttachments('d1' as never).resolveFileUrl;
      return null;
    });
    query.mockResolvedValue({ url: file, contentType: 'image/jpeg' });
    expect(await resolve!('atlas://file/k1')).toBe(`${file}&w=1440`);
    query.mockResolvedValue({ url: file, contentType: 'video/mp4' });
    expect(await resolve!('atlas://file/k1')).toBe(file);
  });

  test('is opened and saved whole', async () => {
    const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    await openFile(async () => pictureAt(file, 448, 240));
    expect(tab.location.href).toBe(new URL(file, location.href).href);
  });

  test('on a gallery card and beside a pin is asked for at the size of its frame', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(read('../src/databases/Views.tsx')).toContain('pictureAt(attachment.url, width)');
    expect(read('../src/devmode/IssuePins.tsx')).toContain('src={pictureAt(s.url,');
  });

  test('in a saved canvas is read from the file, whatever the canvas shows of it', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      asked.push(url.pathname + url.search);
      return new Response(new Blob(['whole'], { type: 'image/jpeg' }));
    });
    const copy = document.createElement('div');
    copy.innerHTML = `<img data-media="photo.jpg" src="${file}&w=140"><img src="data:image/png;base64,AAAA">`;
    await inlineImages(copy, location.href, null, (name) => (name === 'photo.jpg' ? file : null));
    expect(asked).toEqual([file]);
    expect(copy.querySelector('img')!.src).toMatch(/^data:image\/jpeg/);
  });
});

describe('a photo waiting to be sent', () => {
  const photo = new File(['a photo'], 'photo.jpg', { type: 'image/jpeg' });
  const shown = () => vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:small');

  test('is shown from a copy the size of its place, and the whole of it is let go', async () => {
    const image = { width: 4000, height: 3000, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', async () => image);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never);
    const small = new Blob(['small']);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(small));
    const address = shown();
    expect(await thumbnail(photo, 36)).toBe('blob:small');
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 96, 72);
    expect(image.close).toHaveBeenCalledOnce();
    expect(address.mock.calls).toEqual([[small]]);
  });

  test('is shown from the file when this device cannot open it any other way', async () => {
    vi.stubGlobal('createImageBitmap', async () => Promise.reject(new Error('no')));
    const address = shown();
    expect(await thumbnail(photo, 36)).toBe('blob:small');
    expect(address.mock.calls).toEqual([[photo]]);
  });
});
