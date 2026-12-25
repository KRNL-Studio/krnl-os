/* The dots every drawing is made of, as one path, so a drawing of a thousand dots is one thing for the browser to fill. */
import type { DRAWINGS } from '../grammar';

export type Dot = readonly [x: number, y: number, r: number];

export const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v));

export const dots = (list: Dot[]) =>
  list
    .map(([x, y, r]) => `M${(x - r).toFixed(1)} ${y.toFixed(1)}a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(2 * r).toFixed(2)} 0a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(-2 * r).toFixed(2)} 0`)
    .join('');

/** How large a dot of a pitch is when it is `full`, from 0 to 1. */
export const size = (cell: number, full: number) => cell * 0.44 * Math.sqrt(clamp(full));

export type Outlines = (typeof DRAWINGS)[string];
/** Outlines as one flat path, for a theme with no print. */
export const outline = (lines: Outlines) => lines.map((l) => `M${l.map((n, i) => (i && i % 2 === 0 ? 'L' : '') + n).join(' ')}Z`).join('');

const HOURS = [0, 360, 720, 1080];
/** The hours written on a clock. "Now" takes the place of one it would stand on. */
export const hoursOn = (now?: number) => HOURS.filter((m) => now === undefined || Math.min(Math.abs(now - m), 1440 - Math.abs(now - m)) > 60);
