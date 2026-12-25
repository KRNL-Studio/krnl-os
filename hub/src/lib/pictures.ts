/* Stored pictures at the size they are shown. A browser holds a picture at its own size however small it is on the
   page: a photo of 2,400 by 1,700 takes 16 MB in a chat. So what an <img> shows asks the core for a copy of that
   size (krnl-api pictures.rs), and an older core, which does not know the words, sends the file whole.

   Only an <img> asks. A link that is opened, saved, exported or stored is the file itself. */

import { opened } from '@/theme/made/photo';

const STORED = /\/api\/storage\/[^?#]+\?[^#]*\btoken=[^#]*$/;

/** `url` for a place `width` wide on the page, and `height` tall where the picture is shown whole inside it. Any
 *  address but a stored file's is left as it is. */
export function pictureAt(url: string, width: number, height?: number): string {
  if (!STORED.test(url)) return url;
  const pixels = (n: number) => Math.ceil(n * (window.devicePixelRatio || 1));
  return `${wholePicture(url)}&w=${pixels(width)}${height ? `&h=${pixels(height)}` : ''}`;
}

/** The link to the file itself. */
export const wholePicture = (url: string): string => (STORED.test(url) ? url.replace(/&[wh]=\d+/g, '') : url);

/** The address of a small copy of a picture on this device, for a place `side` each way. Shown from the file, a phone's
 *  photo is held whole behind it, 48 MB for a thumbnail. Revoke it when it goes. */
export async function thumbnail(file: Blob, side: number): Promise<string> {
  try {
    const image = await opened(file);
    const scale = Math.min(1, (side * (window.devicePixelRatio || 1)) / Math.min(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const g = canvas.getContext('2d')!;
    g.imageSmoothingQuality = 'high';
    g.drawImage(image, 0, 0, canvas.width, canvas.height);
    if ('close' in image) image.close();
    const small = await new Promise<Blob | null>((done) => canvas.toBlob(done));
    if (small) return URL.createObjectURL(small);
  } catch {
    // One this device cannot open is shown as the browser shows it.
  }
  return URL.createObjectURL(file);
}
