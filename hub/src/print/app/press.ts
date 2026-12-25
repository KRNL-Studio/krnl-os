import { ink as inkOf, mix, type Ink } from '../ink';
import { along, ridge, type Ridge } from '../path';
import type { Again, Loop, Tick } from '../loop';
import { createPlatePrint, type Print, type PrintState } from '../print';
import type { Vec2 } from '../shaders';
import { contours } from './contour';
import { DRAWINGS } from './drawings';
import { HALF, TEXELS, makeField, readyToDraw, type Field } from './field';
import { Rest, type Part } from './rest';
import { PRESS, type Look, type PressValues } from './shader';
import { strips, type Colours, type Edges } from './still';

/* The one print under the app. It is told where to be and eases there; it never asks why. When it has arrived and the page is a
   working one it stops drawing altogether, and only something new wakes it. */

/** Where a page wants the print, in CSS pixels from the top left of the window. */
export type Spot = {
  x: number;
  y: number;
  /** Pixels for one unit of the drawing, which is about 200 units across. */
  zoom: number;
  heat?: number;
  /** How far the print sinks into the ground, from 0 to 1. A working page wants most of it gone. */
  hush?: number;
  /** Turned clockwise, in radians. */
  turn?: number;
  /** The part of the window where the print is whole, clear of the words. Across it is gone at the first number and whole from the
   *  second, whole up to the third and gone at the fourth. Down it is whole up to the first and gone at the second. */
  across?: readonly [number, number] | readonly [number, number, number, number];
  down?: Vec2;
  /** How much of it is held back outside that part. */
  knock?: number;
  /** The part where it is whole does not sink. */
  bright?: boolean;
  /** The light's reach. The longer side of the window times this. */
  reach?: number;
  /** It keeps moving while it is looked at, and answers the pointer. Everywhere else it settles and stops. */
  living?: boolean;
};

export type Goal = { shape: string; look: Colours; spot: Spot };

/** A point of light that rides a ridge of the drawing, for an AI that is at work. `ridge` is one of the mark's. */
export type Lamp = { id: string; ridge: number; speed: number; start: number };
export type LampPlace = { id: string; x: number; y: number; lit: number };

/** Layers of the field kept on the graphics card. Two are in use while a shape changes. */
const LAYERS = 6;
const LOOKS = ['bg', 'deep', 'ink', 'hot', 'figure'] as const;
/** Seconds for one shape to become another, and for the first print to appear. */
const MORPH = 0.85;
const APPEAR = 1.1;
/** A living print that has settled is drawn about 30 times a second. Its drift is too slow for more to show. The next picture is asked
 *  for just before two frames have passed: some browsers show it on the next beat of the display, and others there and then. */
const REST = 30;
/** Until a device has shown this many frames in a row, none longer than this, the loop times every one of them: it may have to draw
 *  smaller, or save its battery. After that the frames left out are not asked for, as each has the browser go over the whole page. */
const PROVEN = 30;
const KEEPS = 25;
/** How long it drifts for somebody who has just come to it, or whose pointer has just moved over it. After that they are at work on
 *  the page beside it, and it settles and costs nothing. */
const LOOKED = 10_000;
/** A panel that scrolls has the graphics card to itself until this long after it last moved. */
const SCROLLING = 150;
const NOWHERE = -900;
/** Frames someone gets to see move before a device that saves its battery holds still again. */
const GRACE = 40;
/** A picture is painted this many pixels at a time, and this many pictures are kept. */
const STRIP = 60;
const PICTURES = 8;

const fields = new Map<string, Field>();
function field(shape: string): Field {
  let made = fields.get(shape);
  fields.delete(shape);
  made ??= makeField(shape, TEXELS);
  fields.set(shape, made);
  if (fields.size > 16) fields.delete(fields.keys().next().value!);
  return made;
}

/** Which layer holds which shape. The one unused for longest makes room, never one that is on show. */
export class Shelf {
  readonly shapes: string[] = [];
  readonly stale = new Set<number>();
  private used: number[] = [];
  private clock = 0;

  constructor(private readonly size = LAYERS) {}

  layer(shape: string, keep: readonly string[] = []): number {
    let at = this.shapes.indexOf(shape);
    if (at < 0) {
      at = this.shapes.length;
      if (at === this.size) {
        at = -1;
        for (let i = 0; i < this.size; i++)
          if (!keep.includes(this.shapes[i]) && (at < 0 || this.used[i] < this.used[at])) at = i;
      }
      this.shapes[at] = shape;
      this.stale.add(at);
    }
    this.used[at] = ++this.clock;
    return at;
  }
}

function plate(shelf: Shelf) {
  const fill = (gl: WebGL2RenderingContext) => {
    for (const at of shelf.stale)
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, at, TEXELS, TEXELS, 1, gl.RG, gl.FLOAT, field(shelf.shapes[at]).data);
    shelf.stale.clear();
  };
  return {
    fragment: PRESS,
    load(gl: WebGL2RenderingContext, uniform: (name: string) => WebGLUniformLocation | null) {
      // Unit 0 has the noise.
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RG16F, TEXELS, TEXELS, LAYERS);
      for (const [name, value] of [
        [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
        [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
        [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      ])
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, name, value);
      gl.uniform1i(uniform('field'), 1);
      // The card forgets everything with the canvas, so every shape goes up again.
      shelf.shapes.forEach((_, at) => shelf.stale.add(at));
      fill(gl);
    },
    refresh: fill,
  };
}

const [ORIGIN_X, ORIGIN_Y] = DRAWINGS.mark.move;
const RIDES = [...DRAWINGS.mark.strokes].map(ridge);
/** How far outside any other drawing the lights go round it. */
const ROUND = 9.75;
const rides = new Map<string, Ridge[]>();
/** Where lights can ride: the mark's own strokes, or once round the longest edges of another drawing. */
function ridesOf(shape: string): Ridge[] {
  let found = rides.get(shape);
  if (found) return found;
  const { data, size } = field(shape);
  const unit = (2 * HALF) / size;
  found = contours((x, y) => data[2 * (y * size + x)], size, ROUND)
    .slice(0, 3)
    .map((line) => along(Array.from({ length: line.length / 2 }, (_, i) => ({ x: (line[2 * i] + 0.5) * unit - HALF, y: (line[2 * i + 1] + 0.5) * unit - HALF }))));
  if (rides.size > 8) rides.clear();
  rides.set(shape, found);
  return found;
}

export type PressOptions = {
  loop: Loop;
  /** The loop belongs to this print, so it goes with it. */
  onDispose?: () => void;
  /** Told where the lamps are, in the frame that draws them. */
  onLamps?: (places: LampPlace[]) => void;
  onState?: (state: PrintState) => void;
  /** This device cannot keep up, so the print holds still from now on. */
  onSlow?: () => void;
  /** Someone wants it to move whatever it costs. */
  insist?: boolean;
};

export class Press {
  /** Hold still: no easing, no drift, one frame for each change. */
  calm = false;
  /** Whether a living print keeps moving by itself. If not, it moves when it is told something or touched, then settles and stops. */
  drifts = true;
  private readonly shelf = new Shelf();
  private readonly resting: Rest;
  private readonly print: Print<PressValues>;
  private readonly wake: () => void;
  private readonly stop: () => void;
  private goal: (Goal & { inks: Look }) | null = null;
  private from = '';
  private to = '';
  private change = 1;
  private reveal = 0;
  private slow = false;
  private saving = false;
  private grace = GRACE;
  private readonly pictures = new Map<string, HTMLImageElement>();
  /** The picture that belongs here now, and the one that hangs. */
  private wanted = '';
  private hung: HTMLImageElement | null = null;
  private lens = 0;
  private flow = 0;
  private clock = 3;
  private drawn = 0;
  /** What there was to do after the last picture, and whether it was told something new since. */
  private last: Again | 'rest' = true;
  private told = true;
  /** All that the picture on the screen was drawn from, once it has arrived. */
  private shown = '';
  /** The pointer has moved over it since. */
  private pointed = false;
  private looked = -Infinity;
  /** All that is new in a picture of a print at rest. Nothing is made for it: what is thrown away thirty times a second has the
   *  browser tidy up the whole app again and again, and that cost as much as the drawing. */
  private readonly rest = { time: 0 };
  /** Frames in a row that came in time. */
  private kept = 0;
  /** The next picture of a print at rest, or the end of the scrolling that holds it back. */
  private timer = 0;
  private held = false;
  /** Somebody is at work in another window. */
  private away = false;
  private pointer: { x: number; y: number } | null = null;
  private readonly light = { x: NOWHERE, y: NOWHERE };
  private now = {
    x: 0,
    y: 0,
    zoom: 1,
    heat: 1,
    hush: 0,
    knock: 0,
    bright: 0,
    turn: 0,
    reach: 0.42,
  };
  /** Four numbers across and two down: see `edges`. */
  private readonly whole: number[] = [];
  /** The size of the window they were measured in. */
  private size = '';
  private inks: number[][] = [];
  private lamps: (Lamp & { lit: number; at: number; on: boolean })[] = [];

  constructor(
    private readonly host: HTMLElement,
    private readonly options: PressOptions,
  ) {
    const task = options.loop.run(host, (tick) => this.frame(tick));
    this.wake = task.wake;
    this.resting = new Rest(host, options.loop, () => this.part());
    this.stop = () => task.stop();
    this.print = createPlatePrint<PressValues>(host, plate(this.shelf), {
      loop: options.loop,
      calm: true,
      insist: options.insist,
      rest: this.resting,
      onChange: () => {
        // The canvas is new, or was emptied.
        this.shown = '';
        this.told = true;
        this.wake();
      },
      onSlow: () => {
        if (options.insist) return;
        this.slow = true;
        options.onSlow?.();
      },
      onState: (state) => {
        if (state === 'live') this.hang(null);
        options.onState?.(state);
      },
    });
    host.ownerDocument.addEventListener('visibilitychange', this.back);
    window.addEventListener('scroll', this.scrolled, { passive: true, capture: true });
    window.addEventListener('blur', this.left);
    window.addEventListener('focus', this.left);
  }

  private later(ms: number) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(this.due, ms);
  }

  private readonly due = () => {
    if (this.held) {
      // The time it was held back is not made up for, and what a page has covered in the meantime does not start again to stop.
      this.last = 'drift';
      if (!this.drifts) this.flow = 0;
    }
    this.held = false;
    this.wake();
  };

  private readonly scrolled = ({ target }: Event) => {
    if (!(target instanceof Element)) return;
    this.held = true;
    this.later(SCROLLING);
  };

  private readonly left = ({ type }: Event) => {
    this.away = type === 'blur';
    this.looked = performance.now();
    this.wake();
  };

  /** A device that was saving its battery may not be any more. */
  private readonly back = () => {
    this.saving = false;
    this.grace = GRACE;
  };

  /** The resolution this device got to. */
  get step() {
    return this.options.loop.step;
  }

  /** Whether it goes straight to where it is told. */
  private get holds() {
    return this.calm || this.saving || this.slow;
  }

  set({ shape, look, spot }: Goal) {
    const [bg, deep, ink, hot, figure] = LOOKS.map((name) => inkOf(look[name]));
    this.goal = { shape, spot, look, inks: { bg, deep, ink, hot, figure } };
    this.told = true;
    this.looked = performance.now();
    this.wake();
    // A letter is drawn once its font is here. Until then the last shape stays.
    if (spot.hush !== 1 && !(shape in DRAWINGS) && !fields.has(shape)) void readyToDraw(shape).then(() => (field(shape), this.wake()));
  }

  /** Make a shape ahead of time, so the first visit to its page does not spend a frame on it. */
  prepare(shape: string) {
    this.options.loop.build(async () => {
      await readyToDraw(shape);
      field(shape);
      return 0;
    });
  }

  /** Scatter the print and let it gather again. */
  again() {
    if (!this.holds) this.reveal = 0.25;
    this.told = true;
    this.wake();
  }

  /** The pointer is over the print, or has left it. */
  touch(at: { x: number; y: number } | null) {
    // What scrolls under a pointer that stands still has the browser say again where it is.
    if (at?.x === this.pointer?.x && at?.y === this.pointer?.y) return;
    if (at && this.light.x === NOWHERE) Object.assign(this.light, at);
    this.pointer = at;
    this.looked = performance.now();
    this.pointed = true;
    this.wake();
  }

  /** One lamp for each AI at work. A lamp that is taken away fades out where it is. */
  shine(lamps: readonly Lamp[]) {
    for (const lamp of this.lamps) lamp.on = lamps.some((l) => l.id === lamp.id);
    for (const lamp of lamps)
      if (!this.lamps.some((l) => l.id === lamp.id)) this.lamps.push({ ...lamp, lit: 0, at: lamp.start, on: true });
    this.told = true;
    this.wake();
  }

  dispose() {
    this.stop();
    this.print.dispose();
    this.resting.dispose();
    this.host.ownerDocument.removeEventListener('visibilitychange', this.back);
    window.clearTimeout(this.timer);
    window.removeEventListener('scroll', this.scrolled, { capture: true });
    window.removeEventListener('blur', this.left);
    window.removeEventListener('focus', this.left);
    this.wanted = '';
    this.hang(null);
    this.options.onDispose?.();
  }

  /** Move `now` towards `goal`, and answer whether it is still on its way. If only the light under the pointer and the drift have
   *  something to do there, that can wait for a panel that scrolls. */
  private ease(tick: Tick): Again | 'rest' {
    const goal = this.goal!;
    const { spot, inks: look } = goal;
    const { holds: calm, now, print } = this;
    const dt = Math.min(tick.dt, 50) / 1000;
    // A print that had sunk out of sight starts again where it is wanted. Nobody sees where it was.
    if (now.hush === 1 && spot.hush !== 1) {
      this.to = '';
      this.reveal = 0;
    }
    const first = !this.to;
    const at = (k: number) => (calm || first ? 1 : 1 - Math.exp(-dt * k));

    // One on its way out keeps its shape. Making another takes a frame, and it would be gone before anyone saw it.
    const shape = spot.hush === 1 && !first ? this.to : goal.shape;
    if (first || (shape !== this.to && (shape in DRAWINGS || fields.has(shape)))) {
      // One change at a time. A new one waits for the last, which then hurries.
      if (first || calm || this.change === 1) {
        this.from = first ? shape : this.to;
        this.to = shape;
        this.change = first || calm ? 1 : 0;
      }
    }
    const waiting = shape !== this.to;
    this.change = Math.min(1, this.change + (dt / MORPH) * (waiting ? 3 : 1));
    // Only a print that is the point of its page makes an entrance.
    this.reveal = calm || (first && !spot.living) ? 1 : Math.min(1, this.reveal + dt / APPEAR);

    let moving = this.change < 1 || this.reveal < 1 || (waiting && fields.has(shape));
    const go = <K extends string>(o: Record<K, number>, key: K, to: number, k: number, near: number) => {
      const next = mix(o[key], to, k);
      if (Math.abs(next - to) < near) o[key] = to;
      else {
        o[key] = next;
        moving = true;
      }
    };
    if (first) this.inks = LOOKS.map((name) => [...look[name]]);
    const k = at(6);
    LOOKS.forEach((name, i) => {
      for (let j = 0; j < 3; j++) go(this.inks[i] as unknown as Record<string, number>, String(j), look[name][j], at(6.5), 0.002);
    });
    go(now, 'x', spot.x, k, 0.3);
    go(now, 'y', spot.y, k, 0.3);
    go(now, 'zoom', spot.zoom, k, 0.003);
    go(now, 'heat', spot.heat ?? 1, k, 0.004);
    go(now, 'hush', spot.hush ?? 0, k, 0.004);
    go(now, 'knock', spot.knock ?? 0, k, 0.004);
    go(now, 'reach', spot.reach ?? 0.42, k, 0.002);
    go(now, 'bright', spot.bright ? 1 : 0, k, 0.004);
    go(now, 'turn', spot.turn ?? 0, k, 0.0004);
    // The words of a window that changes size move at once, so the edges that keep the print off them do too.
    const size = `${print.width} ${print.height}`;
    const sized = size !== this.size;
    this.size = size;
    edges(spot, print.width, print.height).forEach((edge, i) => {
      if (first || sized) this.whole[i] = edge;
      go(this.whole as unknown as Record<string, number>, String(i), edge, k, 0.5);
    });

    const arriving = moving;
    moving = false;
    const over = this.pointer && spot.living && !calm;
    go(this as unknown as Record<'lens', number>, 'lens', over ? 1 : 0, at(7), 0.01);
    if (over) {
      go(this.light, 'x', this.pointer!.x, at(12), 0.5);
      go(this.light, 'y', this.pointer!.y, at(12), 0.5);
    }
    const plays = moving;
    const flows = this.flows(tick);
    const drifting = this.run(dt, flows);
    moving = arriving;

    const on = Boolean(spot.living) && print.width > 0;
    this.lamps = this.lamps.filter((lamp) => lamp.on || lamp.lit > 0);
    for (const lamp of this.lamps) {
      if (flows) lamp.at += dt * lamp.speed;
      go(lamp, 'lit', lamp.on && on ? 1 : 0, at(6), 0.01);
    }
    return moving || (plays ? 'drift' : drifting && 'rest');
  }

  /** Whether it drifts by itself now. An AI at work is worth watching for longer: then the loop says when nobody has. */
  private flows({ now }: Tick) {
    return Boolean(this.goal!.spot.living) && this.drifts && !this.holds && !this.away && (this.lamps.length > 0 || now - this.looked < LOOKED);
  }

  /** The drift has a clock of its own. It runs down rather than stopping dead, and picks up from where it was. Answers whether it runs. */
  private run(dt: number, flows: boolean): boolean {
    const to = flows ? 1 : 0;
    const next = this.holds ? to : mix(this.flow, to, 1 - Math.exp(-dt * 4));
    this.flow = Math.abs(next - to) < 0.02 ? to : next;
    this.clock += dt * this.flow;
    return this.flow > 0;
  }

  private places(): LampPlace[] {
    const { x, y, zoom } = this.now;
    const mark = this.to === 'mark';
    const paths = mark || !this.lamps.length || !fields.has(this.to) ? RIDES : ridesOf(this.to);
    const [left, up] = mark ? [ORIGIN_X, ORIGIN_Y] : [0, 0];
    return this.lamps.map((lamp, i) => {
      const path = paths[(mark ? lamp.ridge : i) % paths.length];
      const part = 0.5 - 0.5 * Math.cos(lamp.at * Math.PI);
      const p = path.at(path.length * (0.08 + 0.84 * part));
      return { id: lamp.id, x: x + (p.x + left) * zoom, y: y + (p.y + up) * zoom, lit: lamp.lit };
    });
  }

  private frame(tick: Tick): Again {
    const { goal, print, now } = this;
    const { width, height } = print;
    if (!goal || !width || !height) return false;
    // Gone: the ground is the page's own, so there is nothing to draw or to keep on the screen. A letter waits for its font.
    const sunk = goal.spot.hush === 1 && (now.hush === 1 || !this.to || this.holds);
    if (sunk || !(goal.shape in DRAWINGS || fields.has(goal.shape) || this.to)) {
      now.hush = sunk ? 1 : now.hush;
      this.show(false);
      return false;
    }
    this.show(true);
    if (print.state === 'still') return this.stand(goal, width, height);
    if (this.options.loop.saving && !this.options.insist && --this.grace < 0) this.saving = true;
    if (this.held && !this.told && this.last !== true) return false;
    const since = tick.now - this.drawn;
    const rested = this.last === 'rest';
    this.kept = tick.dt > KEEPS || (rested && since > 2 * REST) ? 0 : this.kept + 1;
    if (rested && !this.told && since < REST) return 'drift';
    this.drawn = tick.now;
    if (rested && !this.told && !this.pointed && !this.lamps.length) {
      if (!this.run(Math.min(since, 50) / 1000, this.flows(tick))) {
        this.last = false;
        return false;
      }
      this.rest.time = this.clock;
      print.draw(this.rest);
      return this.nap(tick);
    }
    this.pointed = false;

    const next = this.ease({ ...tick, dt: rested ? Math.min(64, since) : tick.dt });
    this.last = next;
    this.told = false;
    const places = this.places();
    const keep = [this.from, this.to];
    const lamp = (i: number) => (places[i] ? ([places[i].x, places[i].y, places[i].lit] as const) : NONE);
    const [bg, deep, ink, hot, figure] = this.inks as unknown as Ink[];
    const [x0, x1, x2, x3, y0, y1] = this.whole;
    const values: PressValues = {
      bg,
      deep,
      ink,
      hot,
      figure,
      time: this.clock,
      cell: cellFor(width),
      a: this.shelf.layer(this.from, keep),
      b: this.shelf.layer(this.to, keep),
      mix: this.change,
      center: [now.x, now.y],
      zoom: now.zoom,
      spread: Math.max(width, height) * now.reach,
      reveal: this.reveal,
      light: [this.light.x, this.light.y],
      lens: this.lens,
      heat: now.heat,
      turn: [Math.cos(now.turn), Math.sin(now.turn)],
      across: [x0, Math.max(x1, x0 + 1), Math.min(x2, x3 - 1), x3],
      down: [Math.min(y0, y1 - 1), y1],
      knock: now.knock,
      hush: now.hush,
      bright: now.bright,
      lamp0: lamp(0),
      lamp1: lamp(1),
      lamp2: lamp(2),
    };
    // Often it is told what it knows, or that a panel has stopped scrolling. Then the picture that is there is the right one.
    const key = next === true ? '' : JSON.stringify([values, keep, width, height, this.options.loop.scale, devicePixelRatio]);
    const seen = (key !== '' && key === this.shown && print.state === 'live') || print.draw(values);
    this.shown = seen ? key : '';
    this.options.onLamps?.(seen ? places : []);
    // Nothing is on the screen yet: start over when the shader is ready, so the entrance is seen.
    if (!seen) {
      this.to = '';
      this.reveal = 0;
      return false;
    }
    if (next === true) return true;
    if (this.held) return false;
    return next === 'rest' ? this.nap(tick) : next;
  }

  private nap(tick: Tick): Again {
    // A page left alone is the loop's to bring to rest, and to start again.
    if (this.kept < PROVEN || tick.idle) return 'drift';
    this.later(REST);
    return false;
  }

  /** Where the print is held back all the way there is only the ground, and a dark one is too dark to show its grain. */
  private part(): Part {
    const { width, height } = this.print;
    const [left, , , right, , bottom] = this.now.knock < 1 ? edges({} as Spot, width, height) : this.whole;
    return {
      left: Math.max(0, left),
      right: Math.min(width, right),
      bottom: Math.min(height, bottom),
      grain: Math.max(...this.inks[0]) * 255 * GRAIN >= 0.5,
    };
  }

  private show(on: boolean) {
    this.host.style.visibility = on ? '' : 'hidden';
    if (on) return;
    this.shown = '';
    this.resting.clear();
  }

  /** No graphics card: a picture of the same print stands in. A picture and not a canvas, which would have the browser's own
   *  drawing done twice where the processor does all of it. */
  private stand(goal: Goal, width: number, height: number): false {
    this.options.onLamps?.([]);
    const { shape, look, spot } = goal;
    const key = JSON.stringify([shape, look, { ...spot, hush: 0 }, width, height]);
    const there = this.pictures.get(key);
    if (there) this.hang(there, spot.bright ? 0 : spot.hush);
    if (key === this.wanted) return false;
    // While the window changes size the last one stays, cut to where a print is clear of the words now. In another place, or
    // other colours, it would be wrong.
    const place = JSON.stringify([shape, look]);
    if (!there && this.hung?.dataset.of !== place) this.hang(null);
    else if (!there) this.hung?.style.setProperty('clip-path', cut(edges(spot, width, height), width, height));
    this.wanted = key;
    if (!there)
      void this.paint(goal, width, height, () => this.wanted === key).then((picture) => {
        if (!picture) return;
        picture.dataset.of = place;
        this.pictures.set(key, picture);
        if (this.pictures.size > PICTURES) this.pictures.delete(this.pictures.keys().next().value!);
        this.wake();
      });
    return false;
  }

  /** Paint it in strips, so the page never waits, and give up as soon as something else is wanted. */
  private async paint({ look, shape, spot }: Goal, width: number, height: number, wanted: () => boolean) {
    const page = this.host.ownerDocument;
    const pause = () => new Promise<void>((next) => void setTimeout(next));
    await readyToDraw(shape);
    await pause();
    const ratio = Math.min(1.5, devicePixelRatio);
    const canvas = page.createElement('canvas');
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const g = canvas.getContext('2d');
    if (!g || !wanted()) return;
    g.scale(ratio, ratio);
    const work = strips(g, look, field(shape), {
      width,
      height,
      center: [spot.x, spot.y],
      zoom: spot.zoom,
      spread: Math.max(width, height) * (spot.reach ?? 0.42),
      cell: cellFor(width),
      heat: spot.heat,
      turn: spot.turn,
      whole: edges(spot, width, height),
      // What has sunk beside a bright part is left out: the picture sinks as one.
      knock: spot.bright ? 1 : spot.knock,
    }, STRIP);
    do {
      await pause();
      if (!wanted()) return;
    } while (!work.next().done);
    const file = await new Promise<Blob | null>((next) => canvas.toBlob(next));
    if (!file) return;
    const picture = page.createElement('img');
    picture.alt = '';
    picture.src = URL.createObjectURL(file);
    await picture.decode().catch(() => {});
    URL.revokeObjectURL(picture.src);
    return picture;
  }

  /** The ground is the page's own, so a print that sinks into it only gets fainter. */
  private hang(picture: HTMLImageElement | null, hush = 0) {
    if (this.hung !== picture) this.hung?.remove();
    this.hung = picture;
    if (!picture) return;
    picture.style.setProperty('opacity', String(1 - hush));
    picture.style.removeProperty('clip-path');
    if (!picture.isConnected) this.host.append(picture);
  }
}

/** The part of the window where a print is whole: four numbers across and two down. Without one, it ends just out of sight. */
function edges({ across, down }: Spot, width: number, height: number): Edges {
  const [a, b, c = width + 100, d = width + 200] = across ?? [-200, -100];
  const [e, f] = down ?? [height + 100, height + 200];
  return [a, b, c, d, e, f];
}

/** The same part, as what is cut off a picture that fills the window. */
const cut = ([left, , , right, , foot]: Edges, width: number, height: number) =>
  `inset(0 ${Math.max(0, width - right)}px ${Math.max(0, height - foot)}px ${Math.max(0, left)}px)`;

const NONE = [0, 0, 0] as const;
/** How much lighter or darker than the ground its grain is, at most (shader.ts). */
const GRAIN = 0.015;
/** Dots are a little finer on a phone. */
const cellFor = (width: number) => (width < 768 ? 5.5 : 7);
