import type { Lines } from '@/theme/contract';
import { ridge } from '../path';
import { DRAWINGS, type Drawing } from './drawings';

/* The field a shape is drawn from: for each point of a square sheet, how far the shape is, and whether the nearest part of it is
   lit. The ridges of a print are the rings of equal distance, so one field gives the shape and everything that echoes from it, and
   two of them mixed give the change from one shape to the next. */

/** The sheet covers this many units each way from its centre. */
export const HALF = 240;
/** Texels across for the full print. A distance is smooth, so this is plenty at any zoom. */
export const TEXELS = 256;

export type Field = {
  size: number;
  /** Two numbers a texel: the distance in units, and 1 where the nearest stroke is lit. */
  data: Float32Array<ArrayBuffer>;
};

/** Strokes are measured to their middle, so they are drawn as wide as this from it. A letter's edge sits at the same distance. */
const EDGE = 6;

export function strokeField({ strokes, turn = 0, move = [0, 0], lit, point }: Drawing, size = TEXELS): Field {
  const angle = (turn * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const xs: number[] = [];
  const ys: number[] = [];
  const lights: number[] = [];
  const put = (x: number, y: number, light: number) => {
    const u = x + move[0];
    const v = y + move[1];
    xs.push(u * cos - v * sin);
    ys.push(u * sin + v * cos);
    lights.push(light);
  };
  strokes.forEach((stroke, i) => {
    const path = ridge(stroke);
    const light = lit === undefined || lit === i ? 1 : 0;
    for (let s = 0; s <= path.length; s += 1) {
      const p = path.at(s);
      put(p.x, p.y, light);
    }
  });
  if (point) for (let k = 0; k < 12; k++) put(point[0] + 3.4 * Math.cos(k), point[1] + 3.4 * Math.sin(k), 1);

  // Each texel keeps the nearest point it has heard of, and passes it on to its neighbours: once down the sheet and once back up.
  const count = size * size;
  const nearest = new Int32Array(count).fill(-1);
  const gap = new Float32Array(count).fill(Infinity);
  const step = (2 * HALF) / size;
  const hear = (x: number, y: number, n: number) => {
    if (n < 0) return;
    const dx = (x + 0.5) * step - HALF - xs[n];
    const dy = (y + 0.5) * step - HALF - ys[n];
    const d = dx * dx + dy * dy;
    const k = y * size + x;
    if (d < gap[k]) {
      gap[k] = d;
      nearest[k] = n;
    }
  };
  for (let n = 0; n < xs.length; n++) hear(Math.floor((xs[n] + HALF) / step), Math.floor((ys[n] + HALF) / step), n);
  for (const [from, to, by] of [
    [0, size, 1],
    [size - 1, -1, -1],
  ])
    for (let y = from; y !== to; y += by)
      for (let x = from; x !== to; x += by) {
        const before = y - by;
        const inside = before >= 0 && before < size;
        if (x !== from) hear(x, y, nearest[y * size + x - by]);
        if (!inside) continue;
        hear(x, y, nearest[before * size + x]);
        if (x !== from) hear(x, y, nearest[before * size + x - by]);
        if (x + by !== to) hear(x, y, nearest[before * size + x + by]);
      }
  const data = new Float32Array(count * 2);
  for (let k = 0; k < count; k++) {
    data[2 * k] = Math.sqrt(gap[k]);
    data[2 * k + 1] = lights[nearest[k]];
  }
  return { size, data };
}

/** Squared distances along one line of a grid, from the lowest of the parabolas standing on it (Felzenszwalb and Huttenlocher). */
function lower(grid: Float64Array, start: number, stride: number, n: number, f: Float64Array, v: Int32Array, z: Float64Array) {
  for (let q = 0; q < n; q++) f[q] = grid[start + q * stride];
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s: number;
    do {
      const r = v[k];
      s = (f[q] - f[r] + q * q - r * r) / (q - r) / 2;
    } while (s <= z[k] && --k > -1);
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  for (let q = 0, i = 0; q < n; q++) {
    while (z[i + 1] < q) i++;
    grid[start + q * stride] = f[v[i]] + (q - v[i]) ** 2;
  }
}

/** The field of a filled shape, from how much of each texel it covers (0 to 1). */
export function coverageField(cover: ArrayLike<number>, size: number): Field {
  const count = size * size;
  const far = size * size * 4;
  const out = new Float64Array(count);
  const inside = new Float64Array(count);
  for (let k = 0; k < count; k++) {
    // A texel the edge runs through counts for the part of it that is covered, so the edge falls between texels.
    const d = 0.5 - cover[k];
    out[k] = cover[k] >= 1 ? 0 : cover[k] <= 0 ? far : Math.max(0, d) ** 2;
    inside[k] = cover[k] >= 1 ? far : cover[k] <= 0 ? 0 : Math.max(0, -d) ** 2;
  }
  const f = new Float64Array(size);
  const v = new Int32Array(size);
  const z = new Float64Array(size + 1);
  for (const grid of [out, inside]) {
    for (let x = 0; x < size; x++) lower(grid, x, size, size, f, v, z);
    for (let y = 0; y < size; y++) lower(grid, y * size, 1, size, f, v, z);
  }
  const step = (2 * HALF) / size;
  const data = new Float32Array(count * 2);
  for (let k = 0; k < count; k++) {
    data[2 * k] = Math.max(0, EDGE + (Math.sqrt(out[k]) - Math.sqrt(inside[k])) * step);
    data[2 * k + 1] = 1;
  }
  return { size, data };
}

/** A picture character is a coloured blob. Its dark parts (eyes, wheels, windows) are cut out so it can still be read. In one that
 *  is mostly dark, such as white figures on a tile, the light parts are the drawing. */
export function cutDark(pixels: ArrayLike<number>, count: number): Float32Array {
  const cover = new Float32Array(count);
  const light = new Float32Array(count);
  let sum = 0;
  let solid = 0;
  let coloured = false;
  for (let k = 0; k < count; k++) {
    const [r, g, b, a] = [pixels[4 * k], pixels[4 * k + 1], pixels[4 * k + 2], pixels[4 * k + 3]];
    cover[k] = a / 255;
    if (a < 128) continue;
    light[k] = 0.3 * r + 0.59 * g + 0.11 * b;
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) coloured = true;
    sum += light[k];
    solid++;
  }
  if (!coloured) return cover;
  const cut = (0.6 * sum) / solid;
  let holes = 0;
  for (let k = 0; k < count; k++) if (cover[k] > 0.5 && light[k] < cut) holes++;
  if (holes > solid * 0.92) return cover;
  for (let k = 0; k < count; k++) if (cover[k] > 0.5 && light[k] < cut) cover[k] = 0;
  return cover;
}

/** Someone's own drawing goes by its outlines, as JSON. Every other shape is one character or a name. */
const isOwn = (shape: string) => shape.startsWith('{"');

const FONT = "'Geist Variable', ui-sans-serif, system-ui, sans-serif";
/** How tall and how wide a character may be, in units. */
const TALL = 156;
const WIDE = 196;

/** Wait for the font a character is drawn in. A name in another script is drawn in the system's own. */
export async function readyToDraw(character: string) {
  if (isOwn(character)) return;
  await document.fonts?.load(`600 100px ${FONT}`, character).catch(() => {});
}

function characterField(character: string, size: number): Field {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) return strokeField(DRAWINGS.mark, size);
  const unit = size / (2 * HALF);
  const set = (px: number) => {
    g.font = `600 ${px}px ${FONT}`;
    return g.measureText(character);
  };
  const probe = set(100);
  const tall = probe.actualBoundingBoxAscent + probe.actualBoundingBoxDescent;
  const wide = probe.actualBoundingBoxLeft + probe.actualBoundingBoxRight;
  // Up to half as big again as a capital: a full stop stays a full stop.
  const px = 100 * Math.min((TALL * unit) / Math.max(tall, 48), (WIDE * unit) / Math.max(wide, 48));
  const box = set(px);
  g.fillText(
    character,
    size / 2 + (box.actualBoundingBoxLeft - box.actualBoundingBoxRight) / 2,
    size / 2 + (box.actualBoundingBoxAscent - box.actualBoundingBoxDescent) / 2,
  );
  return coverageField(cutDark(g.getImageData(0, 0, size, size).data, size * size), size);
}

/** Someone's own drawing: filled, as a letter is, or its outlines, as the mark is. */
function ownField({ lines, solid }: Lines, size: number): Field {
  const round = (line: number[]) => 'M' + [...line, line[0], line[1]].map((n, i) => (i && i % 2 === 0 ? 'L' : ' ') + n).join('');
  if (!solid) return strokeField({ strokes: lines.map(round) }, size);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) return strokeField(DRAWINGS.mark, size);
  const unit = size / (2 * HALF);
  g.setTransform(unit, 0, 0, unit, size / 2, size / 2);
  g.beginPath();
  for (const line of lines) {
    for (let i = 0; i < line.length; i += 2) g[i ? 'lineTo' : 'moveTo'](line[i], line[i + 1]);
    g.closePath();
  }
  g.fill('evenodd');
  const { data } = g.getImageData(0, 0, size, size);
  return coverageField(Float32Array.from({ length: size * size }, (_, k) => data[4 * k + 3] / 255), size);
}

const isDrawing = (shape: string): shape is keyof typeof DRAWINGS => Object.prototype.hasOwnProperty.call(DRAWINGS, shape);

/** The field of a drawing by name, of someone's own, or of a character. */
export function makeField(shape: string, size = TEXELS): Field {
  if (isOwn(shape)) return ownField(JSON.parse(shape) as Lines, size);
  return isDrawing(shape) ? strokeField(DRAWINGS[shape], size) : characterField(shape, size);
}
