import type { Spot } from '@/print/app/press';
import type { Own } from '@/theme/contract';
import { blend } from '@/theme/oklch';
import { wearing } from '@/theme/resolver';
import { isDark, opaque, ratio, type PrintColours, type World } from '@/theme/world';
import { pictureFile } from './pictures';
import type { View } from './stage';

/* A picture in place of the drawing under the app, printed in the theme's dots or as it is. It hangs twice: faint enough for words to
   lie on it anywhere, and at its full strength only where the page keeps its words away, as the drawing does. It is painted once for a
   window and then costs nothing. */

type Picture = NonNullable<Own['picture']>;
export type Hanging = {
  picture: Picture;
  world: World;
  spot: Pick<Spot, 'across' | 'down' | 'hush'>;
  /** The window, and how far a print in these colours sinks before words can lie on it. */
  where: Pick<View, 'width' | 'height' | 'hush'>;
};
/** Everything that is written on the ground. */
function wordsOn({ theme, print }: World): string[] {
  const { fg, secondary, muted } = theme.values.frame.text;
  return [fg, secondary, muted].map((ink) => opaque(ink, print.bg));
}

const CELL = 7;
/** Shades of the inks. More could not be told apart. */
const SHADES = 24;

function canvasOf(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/** How many pixels across are left of a picture with this blur. At the most it is six patches of light. */
const left = (width: number, blur: number) => (blur ? 10 * (width / 10) ** ((100 - blur) / 100) * 0.6 : width);

/** The picture over all of `g`, cut to its shape. Blurred, it is drawn small first and then drawn up again. */
export function cover(g: CanvasRenderingContext2D, image: ImageBitmap | HTMLCanvasElement, across: number) {
  const { width, height } = g.canvas;
  const paint = (to: CanvasRenderingContext2D) => {
    const k = Math.max(to.canvas.width / image.width, to.canvas.height / image.height);
    const [w, h] = [image.width * k, image.height * k];
    to.imageSmoothingQuality = 'high';
    to.drawImage(image, (to.canvas.width - w) / 2, (to.canvas.height - h) / 2, w, h);
  };
  if (across >= width) return paint(g);
  let small = canvasOf(Math.max(6, across), Math.max(6, (across * height) / width));
  paint(small.getContext('2d')!);
  g.imageSmoothingQuality = 'high';
  // Twice as large each time, so no edges of the small one are left.
  while (small.width * 2 < width) {
    const next = canvasOf(small.width * 2, small.height * 2);
    const to = next.getContext('2d')!;
    to.imageSmoothingQuality = 'high';
    to.drawImage(small, 0, 0, next.width, next.height);
    small = next;
  }
  g.drawImage(small, 0, 0, width, height);
}

type Light = { at: (x: number, y: number) => number };
/** How light each dot's part of a picture is, from 0 to 1, with its darkest and lightest parts pulled apart. The last answer is kept, as
 *  a colour that moves changes nothing in it. */
const lights = new WeakMap<ImageBitmap, { key: string; light: Light }>();
function lightOf(image: ImageBitmap, width: number, height: number, blur: number): Light {
  const key = [width, height, blur].join();
  const kept = lights.get(image);
  if (kept?.key === key) return kept.light;
  const small = canvasOf(width / CELL, height / CELL);
  const g = small.getContext('2d', { willReadFrequently: true })!;
  cover(g, image, left(small.width, blur));
  const { data } = g.getImageData(0, 0, small.width, small.height);
  const all = Float32Array.from({ length: small.width * small.height }, (_, k) => (0.3 * data[4 * k] + 0.59 * data[4 * k + 1] + 0.11 * data[4 * k + 2]) / 255);
  const sorted = Float32Array.from(all).sort();
  const [low, high] = [sorted[Math.floor(sorted.length * 0.02)], sorted[Math.floor(sorted.length * 0.98)]];
  const range = Math.max(0.12, high - low);
  const light = {
    at: (x: number, y: number) => {
      const i = Math.min(small.width - 1, Math.floor(x / CELL));
      const j = Math.min(small.height - 1, Math.floor(y / CELL));
      return Math.min(1, Math.max(0, (all[j * small.width + i] - low) / range));
    },
  };
  lights.set(image, { key, light });
  return light;
}

/** Prints it in dots, larger where it is brighter on a dark ground, and where it is darker on a light one. There are tens of thousands of
 *  them, so they are written as pixels: as many circles to fill would take ten times as long, and a slider could not keep up. */
export function dots(to: HTMLCanvasElement, image: ImageBitmap, { bg, deep, ink, hot, figure }: PrintColours, width: number, height: number, blur: number) {
  const { at } = lightOf(image, width, height, blur);
  const dark = isDark(bg);
  const inks = dark ? [deep, ink, hot, figure] : [deep, ink, ink, hot];
  const shades = Array.from({ length: SHADES }, (_, i) => {
    const t = ((i + 0.5) / SHADES) * (inks.length - 1);
    const n = Math.min(inks.length - 2, Math.floor(t));
    const rgb = parseInt(blend(inks[n], inks[n + 1], t - n).slice(1), 16);
    // A pixel has its red in the lowest byte.
    return ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16);
  });
  const [wide, high] = [to.width, to.height];
  const step = wide / width;
  const g = to.getContext('2d')!;
  const sheet = g.createImageData(wide, high);
  const pixels = new Uint32Array(sheet.data.buffer);
  const gap = CELL * Math.SQRT2;
  for (let row = 0, y = 0; y < height + gap; y = ++row * (gap / 2))
    for (let x = (row % 2) * (gap / 2); x < width + gap; x += gap) {
      const light = at(x, y);
      const t = dark ? light : 1 - light;
      if (t < 0.04) continue;
      const shade = shades[Math.min(SHADES - 1, Math.floor(t * SHADES))];
      const r = CELL * (0.1 + 0.56 * Math.sqrt(t)) * step;
      const [cx, cy] = [x * step - 0.5, y * step - 0.5];
      const [inner, outer] = [Math.max(0, r - 0.5) ** 2, (r + 0.5) ** 2];
      const [x0, x1] = [Math.max(0, Math.ceil(cx - r - 0.5)), Math.min(wide - 1, Math.floor(cx + r + 0.5))];
      const [y0, y1] = [Math.max(0, Math.ceil(cy - r - 0.5)), Math.min(high - 1, Math.floor(cy + r + 0.5))];
      for (let j = y0; j <= y1; j++)
        for (let i = x0; i <= x1; i++) {
          const far = (i - cx) ** 2 + (j - cy) ** 2;
          if (far >= outer) continue;
          const alpha = far <= inner ? 255 : Math.round(255 * (r + 0.5 - Math.sqrt(far)));
          const k = j * wide + i;
          // Where two meet, the one that covers more of the pixel is there.
          if (alpha > pixels[k] >>> 24) pixels[k] = (alpha << 24) | shade;
        }
    }
  g.putImageData(sheet, 0, 0);
}

/** The darkest and the lightest a picture gets. No window it is cut to and no blur goes past them, so they are read once. */
export type Ends = { dark: string; light: string };
export function endsOf(pixels: ArrayLike<number>): Ends {
  const [dark, light] = [
    [255, 255, 255],
    [0, 0, 0],
  ];
  for (let i = 0; i < pixels.length; i += 4)
    for (let j = 0; j < 3; j++) {
      const n = pixels[i + j];
      if (n < dark[j]) dark[j] = n;
      if (n > light[j]) light[j] = n;
    }
  const hex = (colour: number[]) => '#' + colour.map((n) => n.toString(16).padStart(2, '0')).join('');
  return { dark: hex(dark), light: hex(light) };
}
/** Every other pixel each way, as it is: an even mix of them would hide a fine pattern. */
function pixelsOf(image: ImageBitmap) {
  const { width, height } = image;
  const small = canvasOf(width / 2, height / 2);
  const g = small.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingEnabled = false;
  g.drawImage(image, 0, 0, small.width, small.height);
  return g.getImageData(0, 0, small.width, small.height).data;
}
/** How strong a picture may be where words lie on it. Its lightest part counts on a dark ground, and its darkest on a light one. */
export function strengthUnder(ends: Ends, bg: string, words: readonly string[]): number {
  const end = isDark(bg) ? ends.light : ends.dark;
  for (let part = 0.5; part > 0; part -= 0.01) {
    const there = blend(bg, end, part);
    if (words.every((word) => ratio(word, there) >= 4.55)) return part;
  }
  return 0;
}

const drawn = new Map<string, Promise<string>>();
/** What hangs under the app of a theme that is not on show, as the address of a picture. Each is drawn once a visit. */
export function inSmall(picture: Picture, colours: PrintColours, width: number, height: number): Promise<string> {
  const { file: _, ...how } = picture;
  const key = JSON.stringify([how, colours, width, height]);
  let small = drawn.get(key);
  if (!small) {
    drawn.set(key, (small = drawSmall(picture, colours, width, height)));
    small.catch(() => drawn.delete(key));
  }
  return small;
}
async function drawSmall(picture: Picture, colours: PrintColours, width: number, height: number): Promise<string> {
  const bitmap = await createImageBitmap(await pictureFile(picture));
  const canvas = canvasOf(width, height);
  const g = canvas.getContext('2d')!;
  g.fillStyle = colours.bg;
  g.fillRect(0, 0, width, height);
  g.globalAlpha = picture.strength / 100;
  if (picture.way === 'plain') cover(g, bitmap, left(width, picture.blur));
  else {
    const printed = canvasOf(width, height);
    dots(printed, bitmap, colours, width, height, picture.blur);
    g.drawImage(printed, 0, 0);
  }
  bitmap.close();
  const blob = await new Promise<Blob | null>((next) => canvas.toBlob(next, 'image/webp', 0.9));
  if (!blob) throw new Error('No picture');
  return URL.createObjectURL(blob);
}

const stops = (at: readonly number[], dir: string, shut: 'both' | 'end') => {
  const [a, b, c, d] = at;
  if (shut === 'end') return `linear-gradient(${dir}, currentColor ${a}px, transparent ${b}px)`;
  return `linear-gradient(${dir}, transparent ${a}px, currentColor ${b}px${c === undefined ? '' : `, currentColor ${c}px, transparent ${d}px`})`;
};

export class Backdrop {
  private readonly box = document.createElement('div');
  private readonly faint = canvasOf(1, 1);
  private readonly clear = canvasOf(1, 1);
  private image?: { hash: string; bitmap: ImageBitmap; ends?: Ends };
  missing?: string;
  private painted = '';
  private under = 0;
  private wanted?: Hanging;
  private busy = '';
  private later = 0;

  constructor(
    /** Where the drawing is, which hides itself when it has nothing to draw. */
    sheet: HTMLElement,
    /** Its file cannot be had, so the drawing takes its place. */
    private readonly onMissing: () => void,
  ) {
    this.box.className = 'living-picture';
    // It fades in, and changes under a slider at once.
    this.box.style.cssText = 'position:absolute;inset:0;opacity:0;transition:opacity var(--dur-long)';
    for (const canvas of [this.faint, this.clear]) canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    this.box.append(this.faint, this.clear);
    sheet.after(this.box);
  }

  private on(is: boolean) {
    this.box.toggleAttribute('data-on', is);
    this.box.style.opacity = is ? '1' : '0';
  }

  show(next?: Hanging) {
    this.wanted = next;
    this.on(false);
    if (!next) return;
    const { picture } = next;
    if (this.image?.hash === picture.hash) return this.hang(next);
    if (this.busy === picture.hash) return;
    this.busy = picture.hash;
    void pictureFile(picture)
      .then((file) => createImageBitmap(file))
      .then(
        (bitmap) => {
          this.busy = '';
          if (this.wanted?.picture.hash !== picture.hash) return bitmap.close();
          this.image?.bitmap.close();
          this.image = { hash: picture.hash, bitmap };
          this.hang(this.wanted);
        },
        () => {
          this.busy = '';
          this.missing = picture.hash;
          this.onMissing();
        },
      );
  }

  private hang(next: Hanging, now?: boolean) {
    const { picture, spot } = next;
    this.paint(next, now);
    const strength = picture.strength / 100;
    const { across, down } = spot;
    this.faint.style.opacity = String(this.under * strength);
    const beside = spot.hush === undefined && (across || down);
    this.clear.style.opacity = beside ? String(strength) : '0';
    if (beside) {
      const masks = [across && stops(across, '90deg', 'both'), down && stops(down, '180deg', 'end')].filter(Boolean).join(', ');
      this.clear.style.maskImage = masks;
      this.clear.style.maskComposite = 'intersect';
    }
    this.on(true);
  }

  /** Once for a window, a blur and, in dots, the inks. While someone drags a slider the dots are printed at one pixel each, in the same
   *  frame, and finely when they stop. */
  private paint({ picture: { hash, way, blur }, world, where: { width, height, hush } }: Hanging, now = !!wearing.tried) {
    const image = this.image!;
    const plain = way === 'plain';
    this.under = plain ? strengthUnder((image.ends ??= endsOf(pixelsOf(image.bitmap))), world.print.bg, wordsOn(world)) : 1 - hush;
    clearTimeout(this.later);
    const fine = Math.min(1.5, devicePixelRatio);
    const across = left(width, blur);
    // The page draws a blurred picture up to its size: it has no detail to lose.
    const most = plain && blur ? Math.min(fine, (4 * across) / width) : fine;
    const key = JSON.stringify([hash, way, blur, width, height, !plain && world.print]);
    if (this.painted === key + most) return;
    const step = now ? Math.min(1, most) : most;
    if (step < most) this.later = window.setTimeout(() => this.wanted && this.hang(this.wanted, false), 180);
    if (this.painted === key + step) return;
    this.painted = key + step;
    for (const canvas of [this.faint, this.clear]) {
      canvas.width = Math.round(width * step);
      canvas.height = Math.round(height * step);
    }
    if (plain) cover(this.faint.getContext('2d')!, image.bitmap, blur ? across : this.faint.width);
    else dots(this.faint, image.bitmap, world.print, width, height, blur);
    this.clear.getContext('2d')!.drawImage(this.faint, 0, 0);
  }

  dispose() {
    clearTimeout(this.later);
    this.wanted = undefined;
    this.image?.bitmap.close();
    this.box.remove();
  }
}
