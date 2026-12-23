/* The distance field: for each point around the mark, how far the nearest ridge is, which ridge that is and how far
   along it the nearest point lies. Every print is drawn from it.

   Working it out takes hundreds of milliseconds, so scripts/print-field.ts does it ahead of time and field.bin holds the
   answer. tests/print.test.ts works it out again from the ridges and compares. */

/** Where the field sits, in the mark's own units, and its size in texels. It covers every point where a ridge can
 *  still be seen; past that the shader draws rings that follow the outline. */
export const FIELD = {
  width: 257,
  height: 252,
  origin: [-150 + 94 / 0.9, -130 + 97 / 0.9],
  size: [257 / 0.9, 252 / 0.9],
  /** Distances are kept in steps of 1/32 of a unit: a tenth of a pixel at the size the hero draws. */
  steps: 32,
} as const;

/** Ridges are numbered from 0, in the order of MARK.ridges with the accent ridge last. */
export type Field = {
  /** Distance to the nearest ridge, one number a texel. */
  distance: Float32Array;
  /** Two bytes a texel: how far along the ridge (0 to 255), and the ridge's number times 20. */
  along: Uint8Array;
};

export const FIELD_BYTES = FIELD.width * FIELD.height * 4;

/* Four planes, one after another: the distance's low and high bytes, then `t` and the ridge number. The distance and `t`
   are stored as the difference from what their neighbours predict, which is nearly always 0 or 1 and packs down to very
   little. */
const predict = (d: ArrayLike<number>, i: number, x: number, y: number) =>
  x && y ? d[i - 1] + d[i - FIELD.width] - d[i - FIELD.width - 1] : x ? d[i - 1] : y ? d[i - FIELD.width] : 0;

export function packField(steps: ArrayLike<number>, t: ArrayLike<number>, id: ArrayLike<number>): Uint8Array {
  const count = FIELD.width * FIELD.height;
  const out = new Uint8Array(FIELD_BYTES);
  for (let i = 0; i < count; i++) {
    const gap = steps[i] - predict(steps, i, i % FIELD.width, Math.floor(i / FIELD.width));
    const zigzag = gap < 0 ? -2 * gap - 1 : 2 * gap;
    out[i] = zigzag & 255;
    out[count + i] = zigzag >> 8;
    out[2 * count + i] = t[i] - predict(t, i, i % FIELD.width, Math.floor(i / FIELD.width));
    out[3 * count + i] = id[i];
  }
  return out;
}

export function unpackField(bytes: Uint8Array): Field {
  if (bytes.length !== FIELD_BYTES) throw new Error('The print field is the wrong size');
  const { width, height } = FIELD;
  const count = width * height;
  const steps = new Int32Array(count);
  const distance = new Float32Array(count);
  const t = new Uint8Array(count);
  const along = new Uint8Array(count * 2);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const zigzag = bytes[i] | (bytes[count + i] << 8);
      steps[i] = predict(steps, i, x, y) + (zigzag & 1 ? -(zigzag + 1) / 2 : zigzag / 2);
      distance[i] = steps[i] / FIELD.steps;
      t[i] = bytes[2 * count + i] + predict(t, i, x, y);
      along[2 * i] = t[i];
      along[2 * i + 1] = bytes[3 * count + i] * 20;
    }
  }
  return { distance, along };
}
