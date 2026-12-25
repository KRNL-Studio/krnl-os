import { makeField, readyToDraw, TEXELS } from '@/print/app/field';
import { openPainter } from '@/print/app/painter';
import { strips, type Colours, type Sheet } from '@/print/app/still';
import { whenIdle } from '@/lib/idle';

/* Paints the pictures stills.ts asks for. It comes once the page has its words, so no page starts with it. */

/** `small` is a picture that is kept for the next visit, as text. */
export type Job = { shape: string; colours: Colours; sheet: Sheet; small: boolean };

/** Rows of pixels painted before the page gets its turn again. */
const STRIP = 40;

/** Nothing is drawn while the page moves, so a frame of a scroll has only the scroll in it. */
const STILL = 150;
let moved = -STILL;
globalThis.addEventListener?.('scroll', () => (moved = performance.now()), { capture: true, passive: true });
const rest = () =>
  new Promise<void>((next) => {
    const look = () => (performance.now() - moved < STILL ? setTimeout(look, STILL) : next());
    whenIdle(look, 200);
  });

/** Prints in hand at once: one is painted while the next is made ready. */
const HANDS = 2;

/** Paints all that is `wanted`, and what is added on the way, and takes each off the list as it is `done`. */
export async function paintStills(wanted: Map<string, Job>, done: (key: string, print: string | Blob) => void) {
  const painter = openPainter();
  let canvas: HTMLCanvasElement | undefined;
  /** Painted here, a strip at a time between other things, where the browser has nobody else to paint it. */
  const here = async ({ shape, colours, sheet, small }: Job) => {
    canvas ??= document.createElement('canvas');
    // Kept off the graphics card. A canvas puts drawing off until its pixels are read, so one is read after each strip.
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('No canvas');
    canvas.width = sheet.width;
    canvas.height = sheet.height;
    g.fillStyle = colours.bg;
    g.fillRect(0, 0, sheet.width, sheet.height);
    const field = makeField(shape, TEXELS / 2);
    await rest();
    const painting = strips(g, colours, field, sheet, STRIP);
    while (!painting.next().done) {
      g.getImageData(0, 0, 1, 1);
      await rest();
    }
    return small ? canvas.toDataURL('image/webp', 0.9) : fileOf(canvas);
  };
  const taken = new Set<string>();
  const hand = async () => {
    for (;;) {
      const next = [...wanted].find(([key]) => !taken.has(key));
      if (!next) return;
      const [key, job] = next;
      taken.add(key);
      await Promise.all([rest(), readyToDraw(job.shape)]);
      const picture = painter && (await painter.paint(job.colours, makeField(job.shape, TEXELS / 2), job.sheet));
      const print = picture ? (job.small ? await asData(picture) : picture) : await here(job);
      wanted.delete(key);
      done(key, print);
    }
  };
  try {
    await Promise.all(Array.from({ length: painter ? HANDS : 1 }, hand));
  } finally {
    painter?.close();
  }
}

/** A picture as text, to be kept for the next visit. */
const asData = (picture: Blob) =>
  new Promise<string>((done, failed) => {
    const reader = new FileReader();
    reader.onloadend = () => (typeof reader.result === 'string' ? done(reader.result) : failed(new Error('No picture')));
    reader.readAsDataURL(picture);
  });

/** Made off the main thread, where a poster would take it a frame. */
const fileOf = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((done, failed) => canvas.toBlob((blob) => (blob ? done(blob) : failed(new Error('No picture'))), 'image/webp', 0.9));
