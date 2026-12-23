/* The colours a print is made with, and the sums on them. */

/** Red, green and blue, each from 0 to 1. */
export type Ink = readonly [number, number, number];

export type Palette = {
  /** The night behind the print. */
  bg: Ink;
  /** The ink where the light is weakest. */
  deep: Ink;
  ink: Ink;
  /** The ink where the light is strongest. */
  hot: Ink;
  /** The lit ridge. */
  chalk: Ink;
  /** The sheet, for the drawings that sit on paper. */
  paper: Ink;
};

export const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** Slow at both ends. */
export const ease = (t: number) => t * t * (3 - 2 * t);
/** Quick, then settling. */
export const settle = (t: number) => 1 - (1 - t) ** 3;
/** How far `v` is from `a` to `b`, from 0 to 1. */
export const part = (v: number, a: number, b: number) => clamp((v - a) / (b - a));
/** The share of the way to cover in `dt` ms for a value that closes in on its target with time constant `tau`. The same
 *  motion comes out whatever the frame rate. */
export const approach = (dt: number, tau: number) => 1 - Math.exp(-dt / tau);

/** `#ea4711` as an ink. */
export function ink(hex: string): Ink {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const mixInk = (a: Ink, b: Ink, t: number): Ink => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

/** Every ink of one set, part of the way to the same ink of another. */
function mixInks<T extends Record<keyof T, Ink>>(a: T, b: T, t: number): T {
  const mixed = { ...b };
  for (const name in b) mixed[name] = mixInk(a[name], b[name], t) as T[typeof name];
  return mixed;
}

export type Turn<T> = {
  /** Start turning to another set of inks, from whatever is showing now. */
  to(inks: T, now: number): void;
  /** What to print with at `now` (ms), and whether it is still changing. */
  at(now: number): { inks: T; turning: boolean };
};

/** One set of inks that turns into the next over `ms`, shared by every print on a page so they change together. */
export function turnInks<T extends Record<keyof T, Ink>>(first: T, ms = 700): Turn<T> {
  let from = first;
  let target = first;
  let began = -Infinity;
  const at = (now: number) => {
    const t = clamp((now - began) / ms);
    return t < 1 ? { inks: mixInks(from, target, ease(t)), turning: true } : { inks: target, turning: false };
  };
  return {
    to(inks, now) {
      from = at(now).inks;
      target = inks;
      began = now;
    },
    at,
  };
}
