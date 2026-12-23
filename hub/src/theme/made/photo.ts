/* Makes a picture small on this device before anything is sent, and leaves out all that is hidden in its file: where it was taken, with
   what, and by whom. */

/** What the core takes: see krnl/crates/krnl-api/src/functions/appearance/pictures.rs. */
export const MOST = { bytes: 400_000, across: 1600 } as const;

/** A JPEG with only what is needed to draw it. Null when it is not one. */
export function bare(file: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (file[0] !== 0xff || file[1] !== 0xd8) return null;
  const parts: Uint8Array[] = [file.subarray(0, 2)];
  let at = 2;
  while (at + 4 <= file.length) {
    if (file[at] !== 0xff) return null;
    const kind = file[at + 1];
    if (kind === 0xff) {
      at++;
      continue;
    }
    if (kind === 0xda) {
      // The drawing itself, up to the end of the picture. What stands after that end is not a part of it.
      let end = at + 2;
      while (end + 1 < file.length && !(file[end] === 0xff && file[end + 1] === 0xd9)) end++;
      if (end + 1 >= file.length) return null;
      parts.push(file.subarray(at, end + 2));
      const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
      let to = 0;
      for (const part of parts) {
        out.set(part, to);
        to += part.length;
      }
      return out;
    }
    const size = (file[at + 2] << 8) | file[at + 3];
    if (size < 2 || at + 2 + size > file.length) return null;
    // APP1 to APP15 and comments: the camera, the place, a small copy of the picture, a colour profile.
    if (!((kind >= 0xe1 && kind <= 0xef) || kind === 0xfe)) parts.push(file.subarray(at, at + 2 + size));
    at += 2 + size;
  }
  return null;
}

const asJpeg = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((next) => canvas.toBlob(next, 'image/jpeg', quality));

export function drawn(image: ImageBitmap | HTMLImageElement, across: number): HTMLCanvasElement {
  const k = Math.min(1, across / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * k));
  canvas.height = Math.max(1, Math.round(image.height * k));
  const g = canvas.getContext('2d')!;
  // A JPEG has no see-through parts. White is what most pictures with some stand on.
  g.fillStyle = 'white';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** The picture as a small JPEG with nothing hidden in it. */
export async function small(image: ImageBitmap | HTMLImageElement): Promise<Blob> {
  for (const [across, quality] of [[MOST.across, 0.82], [MOST.across, 0.68], [1280, 0.7], [1024, 0.65], [800, 0.55], [640, 0.4]] as const) {
    const blob = await asJpeg(drawn(image, across), quality);
    const file = blob && bare(new Uint8Array(await blob.arrayBuffer()));
    if (file && file.length <= MOST.bytes) return new Blob([file], { type: 'image/jpeg' });
  }
  throw new Error('This picture could not be made small enough');
}

/** A file someone picked, as a picture. An SVG is drawn as a picture too: a page in an img runs nothing and loads nothing. */
export async function opened(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (file.type !== 'image/svg+xml') {
    try {
      return await createImageBitmap(file);
    } catch {
      throw new Error('This is not a picture this device can open');
    }
  }
  const address = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = address;
    await image.decode();
    return image;
  } catch {
    throw new Error('This drawing could not be opened');
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** Its pixels, few enough to look for its colours in. */
export function sample(image: ImageBitmap | HTMLImageElement): Uint8ClampedArray {
  const canvas = drawn(image, 96);
  return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
}
