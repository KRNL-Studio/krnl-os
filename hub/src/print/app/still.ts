import { blend } from '@/theme/oklch';
import { clamp, ease, mix } from '../ink';
import { NOISE, noiseGrid } from '../noise';
import { HALF, type Field } from './field';
import type { Look } from './shader';

/* The app's print on an ordinary canvas, one dot at a time. It is the same drawing as shader.ts, holding still, and it does two
   jobs: the small prints beside a project's name, and the whole print where there is no graphics card to draw it. */

export type Sheet = {
  width: number;
  height: number;
  center: readonly [number, number];
  zoom: number;
  spread: number;
  cell: number;
  heat?: number;
  /** Turned clockwise, in radians. */
  turn?: number;
  /** Where the print is whole, and how much of it is held back outside that. */
  whole?: Edges;
  knock?: number;
};
/** Across: gone at the first, whole from the second to the third, gone at the fourth. Down: whole up to the fifth, gone at the sixth. */
export type Edges = readonly [number, number, number, number, number, number];

/** The shaders' noise, from the same grid. */
function noise(x: number, y: number) {
  const grid = noiseGrid();
  const i = Math.floor(x);
  const j = Math.floor(y);
  const at = (a: number, b: number) => grid[(b & (NOISE - 1)) * NOISE + (a & (NOISE - 1))];
  const u = ease(x - i);
  return mix(mix(at(i, j), at(i + 1, j), u), mix(at(i, j + 1), at(i + 1, j + 1), u), ease(y - j)) / 255;
}
const step = (a: number, b: number, v: number) => ease(clamp((v - a) / (b - a)));

/** The colours of a print, as hex. */
export type Colours = Record<keyof Look, string>;
/** Inks between `deep` and `hot`. More could not be told apart. */
const TINTS = 10;

/** Paint it one strip at a time, so the page can do other things in between. */
export function* strips(g: Pick<CanvasRenderingContext2D, 'fillStyle' | 'fill'>, look: Colours, { data, size }: Field, sheet: Sheet, tall = sheet.height) {
  const { width, height, center, zoom, spread, cell, heat: gain = 1.05, turn = 0, whole, knock = 0 } = sheet;
  const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
  let layers: Path2D[] = [];
  const screen = (top: number, each: number, dot: (x: number, y: number) => [layer: number, cover: number] | undefined) => {
    // The dots stand on a square grid turned by 45 degrees: every other row is moved along by half a step.
    const gap = each * Math.SQRT2;
    for (let row = Math.ceil(top / (gap / 2)), y = row * (gap / 2); y < Math.min(top + tall, height + gap); y = ++row * (gap / 2))
      for (let x = (row % 2) * (gap / 2); x < width + gap; x += gap) {
        const found = dot(x, y);
        if (!found) continue;
        const r = each * (found[1] < 0.6 ? Math.sqrt(found[1] / Math.PI) : mix(0.437, 0.72, (found[1] - 0.6) / 0.4));
        layers[found[0]].moveTo(x + r, y);
        layers[found[0]].arc(x, y, r, 0, 7);
      }
  };
  const read = (x: number, y: number) => {
    const dx = x - center[0];
    const dy = y - center[1];
    const u = (dx * cos + dy * sin) / zoom;
    const v = (dy * cos - dx * sin) / zoom;
    const far = 2.5 + 26 * step(1, 2.4, Math.hypot(u, v) / 100);
    const p = u + (noise(u * 0.022 + 0.18, v * 0.022 + 0.18) - 0.5) * far;
    const q = v + (noise(u * 0.022 + 8.85, v * 0.022 + 8.85) - 0.5) * far;
    const at = (n: number) => clamp(Math.floor(((n + HALF) / (2 * HALF)) * size), 0, size - 1);
    const k = 2 * (at(q) * size + at(p));
    const seen = whole ? step(whole[0], whole[1], x) * (1 - step(whole[2], whole[3], x)) * (1 - step(whole[4], whole[5], y)) : 1;
    return { u, v, d: data[k], lit: data[k + 1], rr: Math.hypot(p, q) / 100, dc: Math.hypot(dx, dy) / spread, keep: 1 - knock * (1 - seen) };
  };
  for (let top = 0; top < height + 2 * cell; top += tall) {
    layers = Array.from({ length: TINTS + 1 }, () => new Path2D());
    screen(top, cell, (x, y) => {
      const { u, v, d, rr, dc, keep } = read(x, y);
      const ring = mix(d, (rr - 1) * 98 + 22, step(1.35, 2.1, rr));
      const line = Math.abs((((ring + 9.75) % 19.5) + 19.5) % 19.5 - 9.75);
      const n = 0.875 * noise(u * 0.018 + 0.15, v * 0.018 - 0.21);
      const heat = (1.55 * Math.exp(-dc * dc * 2.2) + 0.3 * Math.exp(-dc * 1.25)) * (0.6 + 0.66 * n) * gain * keep;
      const cover = step(3, 10.5, line) * clamp(heat);
      if (cover < 0.03) return;
      return [Math.min(TINTS - 1, Math.floor(TINTS * (step(0.04, 0.6, heat) * 0.6 + step(0.72, 1.25, heat) * 0.4))), cover];
    });
    // The drawing itself, in smaller dots.
    screen(top, cell * 0.8, (x, y) => {
      const { d, lit, keep } = read(x, y);
      const cover = lit * (1 - step(5.2, 8, d)) * 0.9 * keep;
      return cover < 0.03 ? undefined : [TINTS, cover];
    });
    layers.forEach((layer, i) => {
      const t = (i + 0.5) / TINTS;
      g.fillStyle = i === TINTS ? look.figure : t < 0.6 ? blend(look.deep, look.ink, t / 0.6) : blend(look.ink, look.hot, (t - 0.6) / 0.4);
      g.fill(layer);
    });
    yield top;
  }
}
