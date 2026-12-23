import type { Lines } from '../contract';
import { contours } from '@/print/app/contour';
import { LIMITS } from './own';

/* Turns a picture into a few outlines the print can draw: what stands out from its background, simplified until it is within what a
   theme may hold. An SVG comes here as a picture too, so nothing written in it is ever read. */

/** Pixels across the sheet it is looked at on. */
export const SHEET = 220;
/** As wide and as tall as a drawing may be, in units of the print. The mark is about as large. */
const WIDE = 192;
const TALL = 172;

/** How much each pixel belongs to the drawing, from 0 to 1. A picture that has see-through parts is its own shape. In any other it is
 *  what differs from the colour round the edge. */
export function standsOut(pixels: ArrayLike<number>, size: number): Float32Array {
  const count = size * size;
  const ink = new Float32Array(count);
  let through = 0;
  for (let k = 0; k < count; k++) if (pixels[4 * k + 3] < 128) through++;
  if (through > count * 0.02 && through < count) for (let k = 0; k < count; k++) ink[k] = pixels[4 * k + 3] / 255;
  else {
    const edge = [0, 0, 0];
    let n = 0;
    for (let i = 0; i < size; i++)
      for (const k of [i, (size - 1) * size + i, i * size, i * size + size - 1]) {
        for (let j = 0; j < 3; j++) edge[j] += pixels[4 * k + j];
        n++;
      }
    for (let k = 0; k < count; k++) ink[k] = Math.hypot(...edge.map((sum, j) => pixels[4 * k + j] - sum / n)) / 441;
    const most = Float32Array.from(ink).sort()[Math.floor(count * 0.97)] || 1;
    for (let k = 0; k < count; k++) ink[k] = Math.min(1, ink[k] / most);
  }
  // Smoothed a little, so the grain of a photo does not become specks.
  const smooth = new Float32Array(count);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let sum = 0;
      let n = 0;
      for (let j = Math.max(0, y - 1); j <= Math.min(size - 1, y + 1); j++)
        for (let i = Math.max(0, x - 1); i <= Math.min(size - 1, x + 1); i++) {
          sum += ink[j * size + i];
          n++;
        }
      smooth[y * size + x] = sum / n;
    }
  return smooth;
}

/** Where to cut between the drawing and what is behind it (Otsu's method), from 0.05 to 0.95. */
export function cutOf(ink: Float32Array): number {
  const bins = new Array<number>(64).fill(0);
  for (const v of ink) bins[Math.min(63, Math.floor(v * 64))]++;
  const total = ink.length;
  const all = bins.reduce((sum, n, i) => sum + n * i, 0);
  let [below, sum, best, at] = [0, 0, -1, 32];
  for (let i = 0; i < 63; i++) {
    below += bins[i];
    sum += bins[i] * i;
    if (!below || below === total) continue;
    const apart = (sum / below - (all - sum) / (total - below)) ** 2 * below * (total - below);
    // Where nothing lies between the two, the cut goes in the middle.
    if (apart > best * 1.000001) [best, at] = [apart, i + 1];
    else if (apart >= best * 0.999999) at += 0.5;
  }
  return Math.min(0.95, Math.max(0.05, at / 64));
}

/** The same outline with fewer points: none is further than this from where it was (Ramer, Douglas and Peucker). */
export function simplify(line: readonly number[], far: number): number[] {
  const n = line.length / 2;
  const at = (i: number): [number, number] => [line[2 * (i % n)], line[2 * (i % n) + 1]];
  let across = 0;
  for (let i = 1; i < n; i++) if (Math.hypot(at(i)[0] - at(0)[0], at(i)[1] - at(0)[1]) > Math.hypot(at(across)[0] - at(0)[0], at(across)[1] - at(0)[1])) across = i;
  const kept = new Set([0, across]);
  const todo = [[0, across], [across, n]];
  while (todo.length) {
    const [from, to] = todo.pop()!;
    const [[x0, y0], [x1, y1]] = [at(from), at(to)];
    const long = Math.hypot(x1 - x0, y1 - y0);
    let [most, found] = [far, -1];
    for (let i = from + 1; i < to; i++) {
      const [x, y] = at(i);
      const off = long ? Math.abs((x1 - x0) * (y0 - y) - (x0 - x) * (y1 - y0)) / long : Math.hypot(x - x0, y - y0);
      if (off > most) [most, found] = [off, i];
    }
    if (found < 0) continue;
    kept.add(found);
    todo.push([from, found], [found, to]);
  }
  return [...kept].sort((a, b) => a - b).flatMap(at);
}

const lengthOf = (line: readonly number[]) => {
  let sum = 0;
  for (let i = 0; i < line.length; i += 2) sum += Math.hypot(line[(i + 2) % line.length] - line[i], line[(i + 3) % line.length] - line[i + 1]);
  return sum;
};
const whole = (line: readonly number[]) => {
  const out: number[] = [];
  for (let i = 0; i < line.length; i += 2) {
    // Adding nothing makes a minus zero a plain one, which is the only one the core takes.
    const [x, y] = [Math.round(line[i]) + 0, Math.round(line[i + 1]) + 0];
    if (x !== out[out.length - 2] || y !== out[out.length - 1]) out.push(x, y);
  }
  while (out.length > 2 && out[0] === out[out.length - 2] && out[1] === out[out.length - 1]) out.length -= 2;
  return out;
};

/** The outlines of everything above the cut, as large as a drawing may be. Null when there is nothing to draw. */
export function trace(ink: Float32Array, size: number, cut: number): Lines['lines'] | null {
  const found = contours((x, y) => -ink[y * size + x], size, -cut).filter((line) => line.length >= 6 && lengthOf(line) > size * 0.03);
  if (!found.length) return null;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const line of found)
    for (let i = 0; i < line.length; i += 2) {
      [x0, x1] = [Math.min(x0, line[i]), Math.max(x1, line[i])];
      [y0, y1] = [Math.min(y0, line[i + 1]), Math.max(y1, line[i + 1])];
    }
  const k = Math.min(WIDE / Math.max(1, x1 - x0), TALL / Math.max(1, y1 - y0));
  const [mx, my] = [(x0 + x1) / 2, (y0 + y1) / 2];
  const placed = found.map((line) => line.map((n, i) => (n - (i % 2 ? my : mx)) * k));
  for (let far = 0.5; far < 20; far *= 1.4) {
    const lines = placed.map((line) => whole(simplify(line, far))).filter((line) => line.length >= 6);
    // The longest come first, so what is left out is the smallest of it.
    lines.length = Math.min(lines.length, LIMITS.lines);
    let length = lines.reduce((sum, line) => sum + lengthOf(line), 0);
    while (lines.length > 1 && length > LIMITS.length) length -= lengthOf(lines.pop()!);
    if (!lines.length) return null;
    if (length <= LIMITS.length && lines.reduce((sum, line) => sum + line.length / 2, 0) <= LIMITS.points) return lines;
  }
  return null;
}

/** A picture on the sheet it is traced from, all of it and in the middle. */
export function onSheet(image: ImageBitmap | HTMLImageElement): Float32Array {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SHEET;
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const [w, h] = 'naturalWidth' in image ? [image.naturalWidth || 300, image.naturalHeight || 300] : [image.width, image.height];
  const k = (SHEET - 12) / Math.max(w, h);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, (SHEET - w * k) / 2, (SHEET - h * k) / 2, w * k, h * k);
  // A picture without see-through parts goes on to the edge of the sheet, in the colour it has there.
  const full = g.getImageData(0, 0, SHEET, SHEET);
  const inside = g.getImageData(Math.round((SHEET - w * k) / 2) + 2, Math.round((SHEET - h * k) / 2) + 2, Math.max(1, Math.floor(w * k) - 4), Math.max(1, Math.floor(h * k) - 4)).data;
  let through = false;
  for (let i = 3; i < inside.length && !through; i += 4) through = inside[i] < 128;
  if (!through) {
    const corner = inside.slice(0, 4);
    for (let i = 0; i < full.data.length; i += 4) if (full.data[i + 3] < 250) full.data.set(corner, i);
  }
  return standsOut(full.data, SHEET);
}
