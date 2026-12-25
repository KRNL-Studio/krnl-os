import { loadField } from './field';
import type { Build, Loop } from './loop';
import { Surface, type Plate } from './surface';

/* A print in a host element. It decides whether to draw at all, makes the surface shortly before the host scrolls into view,
   and puts the canvas in the host with its first finished frame. Until then, and wherever it cannot or should not draw, the host
   keeps what it already shows: a still picture (print.css). */

/** `waiting`: nothing drawn yet. `held`: the still picture stands in until there is a quiet moment to get ready. `live`: drawing.
 *  `still`: the still picture is all there will be. It is also on the host, as `data-print`. */
export type PrintState = 'waiting' | 'held' | 'live' | 'still';

export type Print<V extends object> = {
  readonly state: PrintState;
  /** The host's size in CSS pixels, kept by an observer so a frame never has to measure. */
  readonly width: number;
  readonly height: number;
  /** Draw one frame, and answer whether there is one to see. It is `false` while the shader compiles and when a still stands in. A value
   *  that is left out stays as it was in the last one. */
  draw(values: Partial<V>): boolean;
  /** Stop drawing for good: the still picture takes over. */
  stop(): void;
  dispose(): void;
};

export type PrintOptions = {
  loop: Loop;
  /** Something changed that needs a frame: the print is ready, was resized or came back. */
  onChange: () => void;
  onState?: (state: PrintState) => void;
  /** The frames hold still by themselves for someone who asked for less motion, so the print is drawn for them too. */
  calm?: boolean;
  /** This device cannot keep up even at the lowest resolution. Without this the still picture takes over. */
  onSlow?: () => void;
  /** Draw even where the processor has to do it. */
  insist?: boolean;
  /** Told of every frame, and when the canvas is gone, for a print that hands its canvas back between them (app/rest.ts). */
  rest?: { drew(canvas: HTMLCanvasElement): void; drop(): void };
};

/** Device pixels drawn for each CSS pixel, at most. The dots are several pixels wide, so more than this cannot be seen. */
const SHARPEST = 1.5;

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)');

/** Whether this visitor asked for a page that holds still or saves data. */
export function wantsStill(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return reducedMotion().matches || connection?.saveData === true;
}

export function createPlatePrint<V extends object>(
  host: HTMLElement,
  plate: Plate,
  { loop, onChange, onState, onSlow, calm = false, insist = false, rest }: PrintOptions,
): Print<V> {
  let state: PrintState = 'waiting';
  let surface: Surface<V> | null = null;
  let width = 0;
  let height = 0;
  let near = false;
  let over = false;
  /** Goes up whenever the surface is made, lost or dropped, so whatever was waiting for the one before stops. */
  let turn = 0;
  let build: Build | undefined;
  /** Set once drawing has failed for good, or the device cannot keep up. */
  let gaveUp = false;

  const set = (next: PrintState) => {
    if (state === next) return;
    state = next;
    host.dataset.print = next;
    onState?.(next);
  };
  /** A still picture is only downloaded when it is shown, so one far down the page waits until someone is near. */
  const stand = () => set(near ? 'still' : 'waiting');

  const drop = () => {
    turn++;
    build?.cancel();
    build = undefined;
    rest?.drop();
    if (!surface) return;
    surface.canvas.removeEventListener('webglcontextlost', lost);
    surface.canvas.removeEventListener('webglcontextrestored', restored);
    surface.dispose();
    surface = null;
  };
  const giveUp = () => {
    gaveUp = true;
    drop();
    stand();
    onChange();
  };

  /** Answers how long the graphics card was held up, in ms. Some browsers build a shader on the thread that also puts frames on the
   *  screen, so nothing on the page moves until it is done. Others build it out of the way. */
  const prepare = async (): Promise<number> => {
    const mine = ++turn;
    const later = (ms: number) => new Promise((next) => setTimeout(next, ms));
    try {
      const field = plate.picture === 'field' ? await loadField() : null;
      if (turn !== mine) return 0;
      surface!.prepare(field);
    } catch {
      if (turn === mine) giveUp();
      return 0;
    }
    let held = 0;
    let from = performance.now();
    surface!.mark();
    // Always a turn later: the browser compiles meanwhile, and without the extension this is where it would wait.
    for (let pause = 0, ready: boolean | null = null; ready === null; pause = 8) {
      await later(pause);
      if (turn !== mine) return 0;
      if (!held && surface!.passed()) held = performance.now() - from;
      ready = surface!.check();
      if (ready === false) {
        giveUp();
        return 0;
      }
    }
    held ||= performance.now() - from;
    from = performance.now();
    surface!.warm();
    surface!.mark();
    onChange();
    do {
      await later(8);
      if (turn !== mine) return held;
    } while (!surface!.passed());
    return Math.max(held, performance.now() - from);
  };

  /* The graphics card can take the canvas away: the still picture stands in until it is given back. */
  const lost = (e: Event) => {
    e.preventDefault();
    turn++;
    rest?.drop();
    surface?.forget();
    surface?.canvas.remove();
    stand();
    onChange();
  };
  const restored = () => {
    set('waiting');
    void prepare();
  };

  const make = async () => {
    build = undefined;
    if (state === 'still') set('waiting');
    surface = Surface.create<V>(host.ownerDocument, plate, insist);
    if (!surface) {
      // What this one cannot do, the others cannot either, so they need not each find out.
      loop.giveUp();
      return 0;
    }
    surface.canvas.addEventListener('webglcontextlost', lost);
    surface.canvas.addEventListener('webglcontextrestored', restored);
    return prepare();
  };
  const start = () => {
    if (over || surface) return;
    if (gaveUp || (!calm && wantsStill()) || (plate.picture === 'field' && !('DecompressionStream' in window))) return stand();
    build ??= loop.build(make);
    if (near && !build.hurry()) set('held');
  };

  const sizes = new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    onChange();
  });
  sizes.observe(host);
  // A screen's height ahead, so the shader is compiled and the field unpacked before anyone gets there.
  const approach = new IntersectionObserver(
    (list) => {
      if (!list.some((entry) => entry.isIntersecting)) return;
      near = true;
      approach.disconnect();
      start();
    },
    { rootMargin: '100% 0px' },
  );
  approach.observe(host);
  // Better still, while the page is quiet.
  start();
  const motion = reducedMotion();
  const motionChanged = () => {
    if (motion.matches) {
      drop();
      set('still');
      onChange();
    } else start();
  };
  if (!calm) motion.addEventListener('change', motionChanged);
  const stopGiving = loop.onHopeless(() => (surface && onSlow ? onSlow() : giveUp()));

  return {
    get state() {
      return state;
    },
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    draw(values) {
      if (!surface || !width || !height || surface.check() !== true) return false;
      surface.draw(width, height, Math.min(SHARPEST, devicePixelRatio) * loop.scale, values);
      if (state !== 'live') {
        const { canvas } = surface;
        if (state === 'held') {
          // It fades in over the still picture (print.css).
          host.dataset.over = '';
          canvas.addEventListener('animationend', () => delete host.dataset.over, { once: true });
        }
        host.append(canvas);
        set('live');
      }
      rest?.drew(surface.canvas);
      return true;
    },
    stop: giveUp,
    dispose() {
      over = true;
      drop();
      sizes.disconnect();
      approach.disconnect();
      motion.removeEventListener('change', motionChanged);
      stopGiving();
      delete host.dataset.print;
      delete host.dataset.over;
    },
  };
}
