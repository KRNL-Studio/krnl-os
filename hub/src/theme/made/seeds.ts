import type { Seeds } from '../contract';
import { hex, lch, oklab, type Lch } from '../oklch';

/* Five colours to begin with: from one colour, or from a picture. Nothing leaves the device. */

/** How much of the window the colour takes. */
export type Amount = 'little' | 'some' | 'all';

const wrap = (h: number) => ((h % 360) + 360) % 360;
/** A colour that lights the other up: a warm one for the cold half of the wheel, and a step towards yellow for the warm half. */
const across = (h: number) => (h > 130 && h < 330 ? 75 : wrap(h + (h > 330 || h < 60 ? 55 : -60)));

export function fromColour(colour: string, amount: Amount): Seeds {
  const own = lch(colour) ?? { l: 0.6, c: 0, h: 0 };
  const grey = own.c < 0.03;
  const { h } = own;
  // A grey is lit by its own light. A colour keeps itself, but never so dark or pale that a button of it is lost.
  const c = (n: number) => (grey ? Math.min(own.c, n) : n);
  const spark = hex({ l: 0.86, c: c(0.14), h: across(h) });
  const ink = hex({ l: 0.2, c: c(0.03), h });
  if (amount === 'little') {
    return { ground: hex({ l: 0.915, c: c(0.012), h }), paper: hex({ l: 0.985, c: c(0.004), h }), ink, action: colour, spark: colour };
  }
  if (amount === 'some') {
    return { ground: hex({ l: 0.19, c: c(0.035), h }), paper: hex({ l: 0.965, c: c(0.011), h }), ink, action: colour, spark };
  }
  const light = own.l > 0.58;
  return {
    ground: colour,
    paper: hex({ l: 0.975, c: c(0.018), h }),
    ink,
    action: hex(light ? { l: 0.3, c: c(0.09), h } : { l: 0.82, c: c(0.15), h: across(h) }),
    spark: hex({ l: light ? 0.98 : 0.9, c: c(light ? 0.03 : 0.12), h: across(h) }),
  };
}

type Lab = [number, number, number];
type Group = { at: Lab; share: number };

/** The colours a picture is made of, the most of it first. `pixels` is red, green, blue and alpha, as a canvas gives them. */
export function coloursIn(pixels: ArrayLike<number>, groups = 10): (Lch & { share: number })[] {
  const step = Math.max(1, Math.floor(pixels.length / 4 / 6000)) * 4;
  const points: Lab[] = [];
  for (let i = 0; i < pixels.length; i += step) {
    if (pixels[i + 3] < 128) continue;
    points.push(oklab('#' + [0, 1, 2].map((n) => pixels[i + n].toString(16).padStart(2, '0')).join(''))!);
  }
  if (!points.length) return [];
  // The first is the darkest, and each one after it is the furthest from those there are, so a small bright thing is not missed.
  const gap = (a: Lab, b: Lab) => (a[0] - b[0]) ** 2 + 2.5 * ((a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
  const centres: Lab[] = [points.reduce((a, b) => (b[0] < a[0] ? b : a))];
  const far = points.map((p) => gap(p, centres[0]));
  while (centres.length < groups) {
    const next = far.indexOf(Math.max(...far));
    if (far[next] < 0.0004) break;
    centres.push(points[next]);
    points.forEach((p, i) => (far[i] = Math.min(far[i], gap(p, points[next]))));
  }
  let found: Group[] = [];
  for (let round = 0; round < 8; round++) {
    const sums = centres.map(() => [0, 0, 0, 0]);
    for (const p of points) {
      let near = 0;
      for (let i = 1; i < centres.length; i++) if (gap(p, centres[i]) < gap(p, centres[near])) near = i;
      const sum = sums[near];
      for (let j = 0; j < 3; j++) sum[j] += p[j];
      sum[3]++;
    }
    found = sums.flatMap((sum) => (sum[3] ? [{ at: [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]] as Lab, share: sum[3] / points.length }] : []));
    centres.splice(0, centres.length, ...found.map((g) => g.at));
  }
  return found
    .sort((a, b) => b.share - a.share)
    .map(({ at: [l, a, b], share }) => ({ l, c: Math.hypot(a, b), h: wrap((Math.atan2(b, a) * 180) / Math.PI), share }));
}

const turn = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

export function fromPicture(pixels: ArrayLike<number>): Seeds | null {
  const all = coloursIn(pixels);
  if (!all.length) return null;
  const mean = all.reduce((sum, g) => sum + g.l * g.share, 0);
  // The strongest colour, where a little of a bright one counts for as much as a lot of a dull one.
  const strong = (g: (typeof all)[number]) => g.c * (0.25 + Math.sqrt(g.share)) * (g.l > 0.35 && g.l < 0.9 ? 1 : 0.5);
  const action = all.reduce((a, b) => (strong(b) > strong(a) ? b : a));
  const others = all.filter((g) => turn(g.h, action.h) > 35 && g.c > 0.05);
  const spark = others.length ? others.reduce((a, b) => (strong(b) > strong(a) ? b : a)) : null;
  // The ground is what there is most of on the darker side of a dark picture, or the lighter side of a light one.
  const dark = mean < 0.62;
  const side = all.filter((g) => (dark ? g.l < 0.5 : g.l > 0.7));
  const ground = side.length ? side.reduce((a, b) => (b.share * (0.3 + b.c) > a.share * (0.3 + a.c) ? b : a)) : action;
  const pale = all.reduce((a, b) => (b.l > a.l ? b : a));
  const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
  return {
    ground: hex(dark ? { l: clamp(ground.l, 0.17, 0.3), c: Math.min(ground.c, 0.06), h: ground.h } : { l: clamp(ground.l, 0.84, 0.93), c: Math.min(ground.c, 0.07), h: ground.h }),
    paper: hex({ l: 0.965, c: Math.min(pale.c, 0.018), h: pale.h }),
    ink: hex({ l: 0.2, c: Math.min(ground.c, 0.03), h: ground.h }),
    action: hex({ l: clamp(action.l, 0.52, 0.8), c: Math.max(action.c, action.c < 0.03 ? 0 : 0.09), h: action.h }),
    spark: hex(spark ? { l: clamp(spark.l, 0.72, 0.9), c: Math.max(spark.c, 0.09), h: spark.h } : { l: 0.86, c: action.c < 0.03 ? 0.02 : 0.13, h: across(action.h) }),
  };
}
