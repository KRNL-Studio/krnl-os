/**
 * The KRNL ridge field (docs/design/kernel-ui-spec.md 5.3): pure maths, no DOM. A line screen laid on our own
 * fingerprint ridges. Concentric bands about 26 px apart bend round a point beyond the top right of the surface,
 * warped by our own value noise, and each 3 px cell is either ink or nothing. There is no threshold matrix, so the
 * pattern has no 4 or 8 cell repeat.
 *
 * `layoutField` does the work that only changes on resize (distance, density and jitter per cell). `drawField`
 * does the work of one drift step (coarse noise and the line test) into a buffer it is given, so a redraw
 * allocates nothing.
 */

/**
 * band: the Inbox greeting. empty: a full-panel empty. chrome and cold: sign-in and cold start. foot: the foot of the
 * sidebar, under the projects and above the account row (spec 5.2).
 */
export type TextureSurface = 'band' | 'empty' | 'chrome' | 'cold' | 'foot';

/** Ridge spacing in CSS px. */
export const SPACING = 26;
/** Cell size in CSS px before rounding to device pixels. */
export const CELL = 3;
/** How far the noise bends a ridge, in CSS px. */
export const WARP = 18;
/** The noise's spatial scale, per CSS px. */
export const NOISE_SCALE = 1 / 220;
/** The noise is sampled every this many cells and interpolated between. */
export const COARSE = 4;
/** One drift step lasts this long, in ms. */
export const STEP_MS = 1600;

/** Cell size in device px for a device pixel ratio: never under 2, so a cell is always a square of pixels. */
export function cellSize(k: number): number {
  return Math.max(2, Math.round(CELL * k));
}

/* ---------------------------------------------------------------- hashing and noise */

/** A 32-bit integer hash of up to three lattice coordinates and a seed, mapped to [0, 1). */
export function hash3(x: number, y: number, z: number, seed = 0): number {
  let h = (seed ^ 0x9e3779b9) | 0;
  h = Math.imul(h ^ (x | 0), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ (y | 0), 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16) ^ (z | 0), 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Our own 3D value noise: hashed integer lattice, smoothstep between corners. Range [-0.5, 0.5). */
export function valueNoise(x: number, y: number, z: number, seed = 0): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const u = smooth(x - xi);
  const v = smooth(y - yi);
  const w = smooth(z - zi);
  const c000 = hash3(xi, yi, zi, seed);
  const c100 = hash3(xi + 1, yi, zi, seed);
  const c010 = hash3(xi, yi + 1, zi, seed);
  const c110 = hash3(xi + 1, yi + 1, zi, seed);
  const c001 = hash3(xi, yi, zi + 1, seed);
  const c101 = hash3(xi + 1, yi, zi + 1, seed);
  const c011 = hash3(xi, yi + 1, zi + 1, seed);
  const c111 = hash3(xi + 1, yi + 1, zi + 1, seed);
  const x00 = c000 + (c100 - c000) * u;
  const x10 = c010 + (c110 - c010) * u;
  const x01 = c001 + (c101 - c001) * u;
  const x11 = c011 + (c111 - c011) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return y0 + (y1 - y0) * w - 0.5;
}

/* ---------------------------------------------------------------- masks */

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export type MaskInput = {
  surface: TextureSurface;
  /** The field's size in CSS px. */
  width: number;
  height: number;
  /** For 'empty': the y in CSS px where the field must be gone (160 px above the Empty line). */
  clearTo?: number;
};

/** The band and empty corner: opaque within 280 px of the top-right corner, clear beyond 640 px. */
const CORNER_NEAR = 280;
const CORNER_FAR = 640;
/** The fade at the foot of a band or above an Empty line. */
const FOOT_FADE = 64;
/**
 * A short fade at the top of a band or empty field, so the field does not draw a ruled line under the page header.
 * Not in the spec's table: the header has no border, and a hard edge there read as a box.
 */
const HEAD_FADE = 24;
/** How far down the sidebar's foot field it takes to become opaque, as a share of its height. */
const FOOT_RISE = 0.66;
/** The clear ellipse round a form on chrome surfaces (full axes in CSS px), then opaque beyond the outer one. */
const FORM_INNER = [480, 360] as const;
const FORM_OUTER = [760, 560] as const;

/** The mask at a point in CSS px, from 0 (clear) to 1 (opaque) (spec 5.2). */
export function maskAt(m: MaskInput, x: number, y: number): number {
  // The sidebar's foot: clear at its top edge, rising to opaque over its lower third.
  if (m.surface === 'foot') return clamp01(y / (m.height * FOOT_RISE));
  if (m.surface === 'band' || m.surface === 'empty') {
    const corner = clamp01((CORNER_FAR - Math.hypot(m.width - x, y)) / (CORNER_FAR - CORNER_NEAR));
    if (corner === 0) return 0;
    const end = m.surface === 'empty' && m.clearTo !== undefined ? Math.min(m.clearTo, m.height) : m.height;
    return corner * clamp01((end - y) / FOOT_FADE) * clamp01(y / HEAD_FADE);
  }
  // Chrome and cold start: clear round the form at the centre, opaque towards the edges, linear along each ray.
  const dx = x - m.width / 2;
  const dy = y - m.height / 2;
  const eIn = Math.hypot(dx / (FORM_INNER[0] / 2), dy / (FORM_INNER[1] / 2));
  if (eIn <= 1) return 0;
  const eOut = Math.hypot(dx / (FORM_OUTER[0] / 2), dy / (FORM_OUTER[1] / 2));
  if (eOut >= 1) return 1;
  return clamp01((1 - 1 / eIn) / (1 / eOut - 1 / eIn));
}

/* ---------------------------------------------------------------- the field */

export type FieldInput = MaskInput & {
  /** devicePixelRatio. */
  k: number;
  /** The composition's width in CSS px, which places the origin. Defaults to the field's width. */
  compositionWidth?: number;
  seed?: number;
};

export type Field = {
  cols: number;
  rows: number;
  /** Cell size in device px. */
  cd: number;
  k: number;
  seed: number;
  /** Per cell: distance to the origin in CSS px (NaN where the mask is 0, so the cell is skipped). */
  r: Float32Array;
  /** Per cell: band half-width, already scaled by density and mask. */
  b: Float32Array;
  /** Per cell: the fixed jitter. */
  jitter: Float32Array;
  /** Coarse noise grid, refilled each step. */
  coarse: Float32Array;
  coarseCols: number;
  coarseRows: number;
  /** Indices of cells that can ever be ink, so a step skips the clear ones. */
  live: Uint32Array;
};

/** The origin O = (W + 120, -80), beyond the top right. */
export function origin(compositionWidth: number): [number, number] {
  return [compositionWidth + 120, -80];
}

/**
 * The sidebar's foot rings round a point beyond its bottom right instead, so the print rises from the corner the
 * account row sits in, and reaches further, as the field is narrow.
 */
export function footOrigin(width: number, height: number): [number, number] {
  return [width + 40, height + 60];
}

export function layoutField(input: FieldInput): Field {
  const k = input.k > 0 ? input.k : 1;
  const cd = cellSize(k);
  const cols = Math.max(0, Math.ceil((input.width * k) / cd));
  const rows = Math.max(0, Math.ceil((input.height * k) / cd));
  const seed = input.seed ?? 7;
  const W = input.compositionWidth ?? input.width;
  const foot = input.surface === 'foot';
  const [ox, oy] = foot ? footOrigin(W, input.height) : origin(W);
  const reach = (foot ? 1.5 : 0.9) * Math.max(W, input.height);
  const n = cols * rows;
  const r = new Float32Array(n);
  const b = new Float32Array(n);
  const jitter = new Float32Array(n);
  const live: number[] = [];
  const step = cd / k;
  for (let j = 0; j < rows; j++) {
    const y = (j + 0.5) * step;
    for (let i = 0; i < cols; i++) {
      const x = (i + 0.5) * step;
      const idx = j * cols + i;
      const mask = maskAt(input, x, y);
      const dist = Math.hypot(x - ox, y - oy);
      const density = Math.pow(clamp01(1 - dist / reach), 1.5) * mask;
      if (density <= 0) {
        r[idx] = NaN;
        continue;
      }
      r[idx] = dist;
      b[idx] = 0.5 * density * 0.35;
      jitter[idx] = (hash3(i, j, 0, seed ^ 0x51) - 0.5) * 0.16;
      live.push(idx);
    }
  }
  const coarseCols = Math.ceil(cols / COARSE) + 2;
  const coarseRows = Math.ceil(rows / COARSE) + 2;
  return {
    cols,
    rows,
    cd,
    k,
    seed,
    r,
    b,
    jitter,
    coarse: new Float32Array(coarseCols * coarseRows),
    coarseCols,
    coarseRows,
    live: Uint32Array.from(live),
  };
}

/** Drift and noise time for a step number (spec 5.3.7): one cell outwards per step. */
export function stepState(field: Pick<Field, 'cd' | 'k'>, step: number): { s: number; t: number } {
  const s = ((step * field.cd) / field.k / SPACING) % 1;
  return { s, t: (step * STEP_MS) / 1000 };
}

/**
 * One redraw: fills `lit` (one byte per cell, 1 for ink) and returns how many cells are ink. `lit` must be
 * `cols * rows` long; it is cleared here.
 */
export function drawField(field: Field, s: number, t: number, lit: Uint8Array): number {
  const { cols, rows, cd, k, coarse, coarseCols, coarseRows, r, b, jitter, live, seed } = field;
  lit.fill(0);
  if (live.length === 0) return 0;
  // Noise on the coarse grid, every COARSE cells.
  const step = (cd / k) * COARSE;
  const z = t * 0.05;
  for (let cj = 0; cj < coarseRows; cj++) {
    for (let ci = 0; ci < coarseCols; ci++) {
      coarse[cj * coarseCols + ci] = valueNoise(ci * step * NOISE_SCALE, cj * step * NOISE_SCALE, z, seed);
    }
  }
  let count = 0;
  const inv = 1 / COARSE;
  for (let n = 0; n < live.length; n++) {
    const idx = live[n];
    const i = idx % cols;
    const j = (idx - i) / cols;
    // Bilinear from the coarse grid.
    const gx = i * inv;
    const gy = j * inv;
    const ci = gx | 0;
    const cj = gy | 0;
    const fx = gx - ci;
    const fy = gy - cj;
    const o = cj * coarseCols + ci;
    const top = coarse[o] + (coarse[o + 1] - coarse[o]) * fx;
    const bottom = coarse[o + coarseCols] + (coarse[o + coarseCols + 1] - coarse[o + coarseCols]) * fx;
    const noise = top + (bottom - top) * fy;
    const warped = r[idx] + WARP * noise;
    let p = warped / SPACING - s;
    p -= Math.floor(p);
    if (Math.abs(p - 0.5 + jitter[idx]) < b[idx]) {
      lit[idx] = 1;
      count++;
    }
  }
  void rows;
  return count;
}

/* ---------------------------------------------------------------- grain */

/** The grain tile's side in device px. */
export const GRAIN_TILE = 128;

/**
 * The grain film (spec 5.3.9): a 128 x 128 tile of alphas from our own hash. Each pixel is ink with probability
 * 0.5, at an alpha from 0 to 255 set by a second hash.
 */
export function grainTile(seed = 11): Uint8ClampedArray {
  const out = new Uint8ClampedArray(GRAIN_TILE * GRAIN_TILE);
  for (let y = 0; y < GRAIN_TILE; y++) {
    for (let x = 0; x < GRAIN_TILE; x++) {
      const on = hash3(x, y, 1, seed) < 0.5;
      out[y * GRAIN_TILE + x] = on ? Math.floor(hash3(x, y, 2, seed) * 256) : 0;
    }
  }
  return out;
}

/* ---------------------------------------------------------------- the agent glyph */

/** Ring index q = round(|(i, j) - (4, -1)|) for glyph cell (i, j): the field's origin, beyond the top right (5.7 a). */
export function ringIndex(i: number, j: number): number {
  return Math.round(Math.hypot(i - 4, j + 1));
}

/** The glyph cells lit at a phase (0, 1 or 2): those with (q + phase) mod 3 == 0. */
export function litCells(phase: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) if ((ringIndex(i, j) + phase) % 3 === 0) out.push([i, j]);
  return out;
}

/* ---------------------------------------------------------------- the cold start */

/**
 * When each cell of an n x n mark lights, as a fraction of the reveal: by distance from a point beyond the top
 * right, with a small fixed jitter so the front reads as cells, not a wipe. Pure, for the test.
 */
export function revealOrder(n: number, seed = 3): Float32Array {
  const out = new Float32Array(n * n);
  const ox = n + 1;
  const oy = -1;
  let near = Infinity;
  let far = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(i + 0.5 - ox, j + 0.5 - oy) + (hash3(i, j, 5, seed) - 0.5) * 0.9;
      out[j * n + i] = d;
      near = Math.min(near, d);
      far = Math.max(far, d);
    }
  }
  for (let n2 = 0; n2 < out.length; n2++) out[n2] = far > near ? (out[n2] - near) / (far - near) : 0;
  return out;
}

/* ---------------------------------------------------------------- colour */

/** Reads `--texture-ink` as RGB. Accepts #rgb, #rrggbb and rgb(). */
export function parseInk(value: string): [number, number, number] {
  const v = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(v);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return [128, 128, 128];
}
