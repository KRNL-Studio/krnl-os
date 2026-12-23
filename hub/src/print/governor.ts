/* Keeps the drawings at the display's own rate. When frames run long it draws them at a lower resolution, and when there has
   been room for a while it tries the next step up again. Every pattern is laid out in CSS pixels, so a step only makes the dots
   a little softer: nothing moves. */

/** Resolution, as a share of the full one. Each step draws about 30% fewer pixels than the one before. */
export const STEPS = [1, 0.84, 0.7, 0.58, 0.48] as const;

/** Frames judged together. Long enough that one hiccup is outvoted. */
const WINDOW = 20;
/** Frames ignored after a start or a step, while the graphics card settles. */
const SETTLE = 6;
/** A window runs long when its middle frame takes this much more than the display needs. */
const LONG = 1.35;
/** Good time wanted before the first try at a step up, and the longest wait after tries that failed. */
const PATIENCE = 4000;
const LONGEST = 60000;
/** At the lowest step, this slow for this long means the drawing costs more than it gives. */
const HOPELESS_MS = 45;
const HOPELESS_WINDOWS = 5;

const middle = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1];

export class Governor {
  /** True once the page would be better off with a still picture. */
  hopeless = false;
  private step: number;
  /** What the display takes for one frame. 60 Hz until faster frames are seen. */
  private display = 1000 / 60;
  private window: number[] = [];
  private skip = SETTLE;
  private good = 0;
  private wait = PATIENCE;
  /** The middle frame when the steps down began, to see whether they helped. */
  private before = 0;
  private tried = false;
  private crawling = 0;

  /** `step` is where to begin: a device that needed fewer pixels last time starts with them. */
  constructor(step = 0) {
    this.step = Math.min(Math.max(step, 0), STEPS.length - 1);
  }

  /** The step it is on. */
  get at(): number {
    return this.step;
  }

  /** The display is held to about 30 frames a second, as a device does to save its battery. */
  get saving(): boolean {
    return this.display > 30;
  }

  get scale(): number {
    return STEPS[this.step];
  }

  /** Forget the frames in hand: the next one follows a pause, not a frame. */
  rest() {
    this.window = [];
    this.skip = SETTLE;
  }

  /** Take one frame's time in ms, and answer the scale to draw the next one at. */
  frame(ms: number): number {
    if (this.skip > 0) {
      this.skip--;
      return this.scale;
    }
    this.window.push(ms);
    if (this.window.length < WINDOW) return this.scale;
    const took = middle(this.window);
    this.window = [];
    this.display = Math.max(1000 / 240, Math.min(this.display, took));
    if (took > this.display * LONG) this.long(took);
    else this.short(WINDOW * took);
    return this.scale;
  }

  private long(took: number) {
    this.good = 0;
    if (this.tried) {
      // The last step up was too much. Go back and wait longer before the next try.
      this.wait = Math.min(LONGEST, this.wait * 2);
      this.tried = false;
    }
    if (this.step < STEPS.length - 1) {
      // One step may not show: a screen shows frames in whole steps too, so 28 ms and 20 ms both come out as 33.
      this.before ||= took;
      this.move(this.step + 1);
      return;
    }
    if (this.before && took > this.before * 0.92 && took < HOPELESS_MS) {
      // A quarter of the pixels made no difference, so the pixels are not what is slow. A phone saving its battery
      // draws at 30 Hz whatever it is asked to do: take that as the display's rate, at full resolution.
      this.display = took;
      this.before = 0;
      this.move(0);
      return;
    }
    if (took >= HOPELESS_MS && ++this.crawling >= HOPELESS_WINDOWS) this.hopeless = true;
  }

  private short(ms: number) {
    this.before = 0;
    this.crawling = 0;
    this.good += ms;
    if (this.good < this.wait) return;
    this.tried = false;
    if (this.step === 0) return;
    this.good = 0;
    this.tried = true;
    this.move(this.step - 1);
  }

  private move(step: number) {
    this.step = step;
    this.skip = SETTLE;
  }
}
