import type { Build, Loop } from '../loop';
import { REPEATS } from './shader';

/* What a print costs while nothing is drawn. A canvas that can draw takes three pictures as large as itself, and has the browser keep
   every word that stands over it in one more. So the last picture of a print at rest is left in its place as a plain one, which the
   page paints with everything else, and all the rest is handed back. The shader and the shapes stay on the graphics card: the next
   frame is drawn there and then, as it always was. */

/** The part of the window with ink on it, in CSS pixels. */
export type Part = {
  left: number;
  right: number;
  bottom: number;
  /** Whether the ground around it shows its grain. */
  grain: boolean;
};

/** How long nothing has been drawn. Someone whose pointer comes and goes wakes it once, not each time. */
const SETTLED = 2000;

export class Rest {
  /** The canvas that draws, from the first frame on. */
  private canvas: HTMLCanvasElement | null = null;
  /** The last picture, while it stands in for that. */
  private still: HTMLElement | null = null;
  private sunk = false;
  private last = 0;
  private timer = 0;
  private job: Build | undefined;
  /** Goes up with everything that makes a picture still being taken an old one. */
  private turn = 0;
  private readonly sizes = new ResizeObserver(() => this.fit());

  constructor(
    private readonly host: HTMLElement,
    private readonly loop: Loop,
    private readonly part: () => Part,
  ) {
    host.ownerDocument.addEventListener('visibilitychange', this.left);
    this.sizes.observe(host);
  }

  /** A frame was drawn, so the canvas is what there is to see. Both change places in one step. */
  drew(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.sunk = false;
    this.last = performance.now();
    this.timer ||= window.setTimeout(this.look, SETTLED);
    this.stop();
    canvas.style.display = '';
    this.bare();
  }

  /** Nothing of the print shows, so nothing is kept of it. Not at once: the next page may have it again, and then it needs its canvas. */
  clear() {
    this.stop();
    this.bare();
    if (!this.canvas) return;
    this.sunk = true;
    this.last = performance.now();
    this.timer ||= window.setTimeout(this.look, SETTLED);
  }

  /** The canvas is gone, or no longer what it was. */
  drop() {
    this.stop();
    this.bare();
    this.canvas = null;
  }

  dispose() {
    this.drop();
    window.clearTimeout(this.timer);
    this.host.ownerDocument.removeEventListener('visibilitychange', this.left);
    this.sizes.disconnect();
  }

  private readonly look = () => {
    this.timer = 0;
    const left = this.last + SETTLED - performance.now();
    if (left > 0) this.timer = window.setTimeout(this.look, left);
    // The window is painted anew without the canvas, so this waits until nothing on the page is touched or moves.
    else this.job ??= this.loop.build(this.settle);
  };

  /** Nobody can see the window, so nothing is in the way. */
  private readonly left = () => void (this.host.ownerDocument.hidden && this.settle());

  private readonly settle = async (): Promise<number> => {
    this.stop();
    const { canvas, turn, host } = this;
    if (!canvas || canvas.style.display) return 0;
    if (this.sunk) {
      this.fold();
      return 0;
    }
    const still = await this.take(canvas).catch(() => null);
    if (!still) return 0;
    if (turn !== this.turn) {
      discard(still);
      return 0;
    }
    this.still = still;
    this.fit();
    host.append(still);
    this.fold();
    return 0;
  };

  /** The last picture: the part with ink on it, and the ground around that as one small piece that repeats. */
  private async take(canvas: HTMLCanvasElement): Promise<HTMLElement> {
    const { width, height } = canvas;
    const [across, down] = [width / this.host.clientWidth, height / this.host.clientHeight];
    const part = this.part();
    // From here on in the canvas's own pixels. Edges go out to every second one of the page's, which is a whole one of the
    // screen's: from a fraction of one the browser stretches the dots a little otherwise than it stretched them on the canvas.
    const [stepX, stepY] = [2 * across, 2 * down];
    let [left, right, bottom] = [
      Math.floor(Math.floor(part.left / 2) * stepX),
      Math.min(width, Math.ceil(Math.ceil(part.right / 2) * stepX)),
      Math.min(height, Math.ceil(Math.ceil(part.bottom / 2) * stepY)),
    ];
    let ground: number[] | undefined;
    // A window of an odd width has its canvas rounded to a whole pixel, which is no reason not to find the piece.
    const side = Math.round(REPEATS * across);
    const whole = Math.abs(REPEATS * across - side) < 0.1;
    if (part.grain) {
      const next = (n: number) => Math.ceil(n / side) * side;
      const free = [
        [0, 0, left],
        [next(right), 0, width],
        [0, next(bottom), width],
      ];
      ground = whole ? free.find(([x, y, end]) => x + side <= end && y + side <= height) : undefined;
      if (!ground) [left, right, bottom] = [0, width, height];
    }
    // A canvas is empty again once it has been shown. The graphics card still has every number of the last frame.
    const gl = canvas.getContext('webgl2')!;
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const [ink, grain] = await Promise.all([
      createImageBitmap(canvas, left, 0, right - left, bottom),
      ground && createImageBitmap(canvas, ground[0], ground[1], side, side),
    ]);
    const page = this.host.ownerDocument;
    const still = page.createElement('div');
    still.className = 'living-still';
    // Laid out in those pixels too, and stretched as the canvas was (`fit`). An edge set in the page's would be moved to the nearest one
    // of the screen's, and the dots with it.
    still.style.cssText = `width:${width}px;height:${height}px`;
    if (grain) still.style.backgroundImage = `url(${await fileOf(plain(page, grain))})`;
    const print = plain(page, ink);
    print.style.left = `${left}px`;
    still.append(print);
    return still;
  }

  /** Over the whole window, also over one that has changed size and has no frame yet. */
  private fit() {
    const { still, host } = this;
    if (still) still.style.transform = `scale(${host.clientWidth / Number.parseFloat(still.style.width)},${host.clientHeight / Number.parseFloat(still.style.height)})`;
  }

  private stop() {
    this.turn++;
    this.job?.cancel();
    this.job = undefined;
  }

  private bare() {
    if (this.still) discard(this.still);
    this.still = null;
  }

  /** Out of sight, and one pixel large. Safari holds on to the last picture it was handed, so it is handed that pixel: for that the
   *  canvas has to be on the page. */
  private fold() {
    const { canvas } = this;
    if (!canvas || canvas.style.display) return;
    canvas.style.display = 'none';
    canvas.width = canvas.height = 1;
    const gl = canvas.getContext('webgl2');
    gl?.clear(gl.COLOR_BUFFER_BIT);
  }
}

/** A picture on a canvas that only shows it. */
function plain(page: Document, picture: ImageBitmap): HTMLCanvasElement {
  const canvas = page.createElement('canvas');
  canvas.width = picture.width;
  canvas.height = picture.height;
  canvas.getContext('bitmaprenderer', { alpha: false })!.transferFromImageBitmap(picture);
  return canvas;
}

/** A small canvas as a file, ready to be shown. */
async function fileOf(canvas: HTMLCanvasElement): Promise<string> {
  const image = new Image();
  image.src = canvas.toDataURL();
  await image.decode();
  return image.src;
}

/** What a canvas holds goes with its size, and not only once the browser tidies up. */
function discard(still: HTMLElement) {
  still.remove();
  for (const canvas of still.querySelectorAll('canvas')) canvas.width = canvas.height = 1;
}
