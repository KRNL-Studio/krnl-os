/* What the shaders would otherwise work out for every pixel of every frame: the random numbers behind the noise, and the
   outlines of the hills. Looking them up makes a shader quicker to draw and much quicker for the browser to build. */

/** The noise repeats after this many steps. The first few are for points just below zero. */
export const NOISE = 128;
const BELOW = 32;

const f = Math.fround;
const fract = (n: number) => f(n - Math.floor(n));

/** A number from 0 to 1 for a point on the grid, in single precision like the graphics card. The shaders have the same sum. */
export function hash(x: number, y: number): number {
  const a = fract(f(x * f(123.34)));
  const b = fract(f(y * f(456.21)));
  const s = f(f(a * f(a + f(45.32))) + f(b * f(b + f(45.32))));
  return fract(f(f(a + s) * f(b + s)));
}

let grid: Uint8Array | undefined;

/** The grid the noise is smoothed between, one byte a point. */
export function noiseGrid(): Uint8Array {
  if (grid) return grid;
  grid = new Uint8Array(NOISE * NOISE);
  const at = (i: number) => (i < NOISE - BELOW ? i : i - NOISE);
  for (let y = 0; y < NOISE; y++)
    for (let x = 0; x < NOISE; x++) grid[y * NOISE + x] = Math.round(hash(at(x), at(y)) * 255);
  return grid;
}

/** Five hills, from the far one to the near one. Their outlines are kept for a drawing up to three times as wide as it is high. */
export const HILLS = { count: 5, across: 3, points: 1536 } as const;

let hills: Float32Array | undefined;

/** How far down the drawing each hill begins, as a share of its height: 8 numbers for each point across it, of which 5 are used. */
export function hillOutlines(): Float32Array {
  if (hills) return hills;
  const { count, across, points } = HILLS;
  hills = new Float32Array(points * 8);
  const row = new Map<number, number>();
  for (let hill = 0; hill < count; hill++) {
    const seed = hill * 7.3 + 2;
    const below = Math.floor(seed);
    let up = seed - below;
    up = up * up * (3 - 2 * up);
    row.clear();
    const on = (i: number) => {
      let value = row.get(i);
      if (value === undefined) {
        value = hash(i, below) * (1 - up) + hash(i, below + 1) * up;
        row.set(i, value);
      }
      return value;
    };
    for (let p = 0; p < points; p++) {
      let x = ((p + 0.5) / points - 0.5) * across * (1.05 + hill * 0.33) + seed;
      let share = 0.5;
      let ridge = 0;
      for (let octave = 0; octave < 5; octave++) {
        const i = Math.floor(x);
        const t = x - i;
        const noise = on(i) + (on(i + 1) - on(i)) * t * t * (3 - 2 * t);
        ridge += share * (1 - Math.abs(2 * noise - 1));
        x = x * 2.07 + 3.1;
        share *= 0.48;
      }
      hills[hill < 4 ? p * 4 + hill : points * 4 + p * 4] = 0.695 + hill * 0.088 - (0.19 - hill * 0.022) * ridge;
    }
  }
  return hills;
}
