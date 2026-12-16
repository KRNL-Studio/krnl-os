#!/usr/bin/env node
/**
 * The colour budget of a screen (docs/design/kernel-ui-spec.md 2.4, 2.5 and 9). Reads verify screenshots and counts
 * (1) hue families: 30 degree OKLCH hue buckets, counting only pixels with chroma of at least 0.04 in a connected
 * area of at least 24 CSS px², and (2) orange pixels. A screen shows at most three families and, with nothing
 * waiting, no orange outside the mark and user content.
 *
 * Usage: node scripts/hue-budget.mjs [--check] [--max-families 3] [--waiting NAME …] [--json] shot.png|DIR …
 * `npm run hue-budget -- DIR` is the check: every picture in DIR, failing on a fourth family or on orange. Give it the
 * 1440 pictures: the spec sets the family limit at 1440. A folder stands for every .png in it. Only pictures with a
 * boxes sidecar leave the mark out, so take them with `e2e/capture.mjs` (it writes one) or call `writeBoxes`; without
 * one the mark's orange counts. Orange is for what waits on you, so a picture of a screen seeded with something waiting
 * may show it: name it with `--waiting` (any part of its file name, such as `inbox`), and its orange is reported but
 * allowed.
 *
 * Next to each picture an optional `shot.png.boxes.json` ({ dpr, exclude: [{ x, y, w, h, kind, orange? }] }, CSS px)
 * names what is left out: the elements `ALLOWED` lists, each with the spec section that allows its colour. A journey
 * writes it with `writeBoxes(page, path)` right after its screenshot.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const CHROMA_FLOOR = 0.04;
export const MIN_AREA_CSS = 24;
export const BUCKET_DEG = 30;
/** Orange is the brand's hue, give or take this, at a chroma a status hue on a tinted ground does not reach. */
export const ORANGE_SPREAD_DEG = 15;
export const ORANGE_CHROMA = 0.08;
export const BRAND = [0xea, 0x47, 0x11];

const linear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const LINEAR = Float64Array.from({ length: 256 }, (_, i) => linear(i));

/** sRGB bytes to OKLCH: [L, C, h in degrees]. */
export function oklch(r, g, b) {
  const lr = LINEAR[r];
  const lg = LINEAR[g];
  const lb = LINEAR[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const h = (Math.atan2(B, A) * 180) / Math.PI;
  return [L, Math.hypot(A, B), h < 0 ? h + 360 : h];
}

/**
 * The allowlist: elements whose colour the spec allows, so the budget leaves them out, each with its section and why.
 * Nothing else is left out, so a colour anywhere else counts. An entry with `orange: false` still counts as a hue
 * family and only stops its pixels counting as orange: the danger red sits within 15 degrees of the brand's hue but is
 * its own colour. `grow` widens an element's box by that many CSS px, for what it draws outside itself.
 * tests/ui-contracts.test.ts holds this list as it is: a new entry needs its spec section, there and here.
 */
export const ALLOWED = [
  { kind: 'mark', selector: '[data-krnl-mark]', spec: '2.4 (4)', why: 'The brand mark is orange.' },
  {
    kind: 'avatar',
    selector: '[data-slot="avatar"]',
    grow: 4,
    spec: '2.5, 3.16',
    why: 'People and agents keep a muted identity hue. Presence is a green ring drawn 3.5 px outside the avatar.',
  },
  {
    kind: 'project',
    selector: '[data-slot="project-mark"]',
    spec: '2.4, 2.5',
    why: 'A project mark is the colour its project was given, kept away from orange and red by markColour.',
  },
  {
    kind: 'status',
    selector: '[data-slot="status-glyph"], [data-slot="priority-glyph"]',
    spec: '2.5, 3.15',
    why: 'Status hues appear only inside the 14 px status and priority glyphs; urgent is a danger square.',
  },
  {
    kind: 'waiting',
    selector: '[data-slot="waiting-dot"], [data-slot="sidebar-menu-badge"][data-waiting]',
    spec: '2.4 (1) and (2)',
    why: 'The waiting dot and the orange Inbox count show only while something waits on the viewer.',
  },
  { kind: 'texture', selector: '.texture-field', spec: '2.4 (5), decision 14', why: 'The signature print is amber.' },
  {
    kind: 'content',
    selector: '[data-user-content]',
    spec: '2.4 (6), 2.5',
    why: 'User content: doc text, board cards, database options, charts and the history map.',
  },
  {
    kind: 'provider',
    selector: '[data-provider-mark]',
    spec: '7 (Sign-in and join)',
    why: "A sign-in provider's mark keeps the provider's own colours.",
  },
  { kind: 'landing', selector: '.landing', spec: '2.8, 8', why: 'The landing page is outside the overhaul.' },
  {
    kind: 'danger',
    selector: '.text-danger-fg, [data-variant="danger"]',
    orange: false,
    spec: '2.5, 3.8, 3.9, 3.10, 7 (Settings)',
    why: 'The danger red of a delete, an error and the Danger group is its own colour, not orange.',
  },
];

const BRAND_HUE = oklch(...BRAND)[2];
const hueGap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Count one picture. `image` is { width, height, data } with RGBA bytes; `boxes` is the sidecar (CSS px and the
 * device pixel ratio the picture was taken at).
 */
export function analyse(image, boxes = { dpr: 1, exclude: [] }) {
  const { width, height, data } = image;
  const dpr = boxes.dpr || 1;
  const n = width * height;
  // -1: not counted (grey, or left out); otherwise the hue bucket.
  const bucket = new Int8Array(n).fill(-1);
  // 1: left out altogether; 2: a hue family, but not orange.
  const out = new Uint8Array(n);
  for (const { x, y, w, h, orange: isOrange } of boxes.exclude ?? []) {
    const x0 = Math.max(0, Math.floor(x * dpr));
    const y0 = Math.max(0, Math.floor(y * dpr));
    const x1 = Math.min(width, Math.ceil((x + w) * dpr));
    const y1 = Math.min(height, Math.ceil((y + h) * dpr));
    const mark = isOrange === false ? 2 : 1;
    for (let yy = y0; yy < y1; yy++)
      for (let i = yy * width + x0; i < yy * width + Math.max(x0, x1); i++) if (out[i] !== 1) out[i] = mark;
  }
  let orange = 0;
  for (let i = 0; i < n; i++) {
    if (out[i] === 1) continue;
    const o = i * 4;
    if (data[o + 3] < 128) continue;
    const [, c, h] = oklch(data[o], data[o + 1], data[o + 2]);
    if (c < CHROMA_FLOOR) continue;
    bucket[i] = Math.floor(h / BUCKET_DEG) % (360 / BUCKET_DEG);
    if (!out[i] && c >= ORANGE_CHROMA && hueGap(h, BRAND_HUE) <= ORANGE_SPREAD_DEG) orange++;
  }
  // Connected areas of one bucket, 4-connected, kept when they reach the minimum area.
  const minArea = MIN_AREA_CSS * dpr * dpr;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const families = new Map();
  for (let i = 0; i < n; i++) {
    if (seen[i] || bucket[i] < 0) continue;
    const b = bucket[i];
    let top = 0;
    let area = 0;
    stack[top++] = i;
    seen[i] = 1;
    while (top) {
      const p = stack[--top];
      area++;
      const x = p % width;
      const neighbours = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width];
      for (const q of neighbours) {
        if (q < 0 || q >= n || seen[q] || bucket[q] !== b) continue;
        seen[q] = 1;
        stack[top++] = q;
      }
    }
    if (area >= minArea) families.set(b, (families.get(b) ?? 0) + area);
  }
  return {
    families: [...families.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([b, pixels]) => ({ from: b * BUCKET_DEG, to: (b + 1) * BUCKET_DEG, pixels })),
    orange,
  };
}

/** The boxes a screenshot leaves out (`ALLOWED`), read from the page in CSS px. */
export async function collectBoxes(page) {
  return page.evaluate((allowed) => {
    const exclude = [];
    for (const { kind, selector, grow = 0, orange } of allowed) {
      for (const el of document.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const box = { kind, x: r.x - grow, y: r.y - grow, w: r.width + 2 * grow, h: r.height + 2 * grow };
        exclude.push(orange === false ? { ...box, orange } : box);
      }
    }
    return { dpr: window.devicePixelRatio, exclude };
  }, ALLOWED.map(({ kind, selector, grow, orange }) => ({ kind, selector, grow, orange })));
}

/** Write the sidecar for a screenshot just taken at `pngPath`. */
export async function writeBoxes(page, pngPath) {
  writeFileSync(`${pngPath}.boxes.json`, JSON.stringify(await collectBoxes(page), null, 2));
}

/** The pictures named: a file as it is, a folder as every .png in it, in name order. */
export function pictures(paths, { isDir = (p) => statSync(p).isDirectory(), list = (p) => readdirSync(p) } = {}) {
  return paths.flatMap((p) =>
    isDir(p)
      ? list(p)
          .filter((name) => name.endsWith('.png'))
          .sort()
          .map((name) => join(p, name))
      : [p],
  );
}

/** Why a counted picture is over the budget, or an empty list. */
export function overBudget({ file, families, orange }, { max = 3, waiting = [] } = {}) {
  const why = [];
  if (families.length > max) why.push(`${families.length} hue families, more than ${max}`);
  if (orange > 0 && !waiting.some((name) => name && basename(file).includes(name))) why.push(`${orange} orange px with nothing waiting`);
  return why;
}

function readPng(file) {
  const require = createRequire(import.meta.url);
  const { PNG } = require('playwright-core/lib/utilsBundle');
  return PNG.sync.read(readFileSync(file));
}

function readBoxes(file) {
  try {
    return JSON.parse(readFileSync(`${file}.boxes.json`, 'utf8'));
  } catch {
    return { dpr: 1, exclude: [] };
  }
}

export function main(argv) {
  const paths = [];
  const waiting = [];
  let check = false;
  let json = false;
  let max = 3;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') check = true;
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--max-families') max = Number(argv[++i]) || 3;
    else if (argv[i] === '--waiting') waiting.push(argv[++i]);
    else paths.push(argv[i]);
  }
  const missing = paths.find((p) => { try { statSync(p); return false; } catch { return true; } });
  if (missing) {
    console.error(`No such file or folder: ${missing}`);
    return 2;
  }
  const files = pictures(paths);
  if (!files.length) {
    console.error('Usage: node scripts/hue-budget.mjs [--check] [--max-families 3] [--waiting NAME …] [--json] shot.png|DIR …');
    return 2;
  }
  const results = files.map((file) => ({ file, ...analyse(readPng(file), readBoxes(file)) }));
  let failed = false;
  for (const r of results) {
    const why = overBudget(r, { max, waiting });
    failed ||= why.length > 0;
    if (json) continue;
    const list = r.families.map((f) => `h${f.from}-${f.to} (${f.pixels} px)`).join(', ') || 'none';
    console.log(`${why.length ? 'OVER' : 'ok  '} ${r.file}: ${r.families.length} hue families [${list}], ${r.orange} orange px${why.length ? ` (${why.join('; ')})` : ''}`);
  }
  if (json) console.log(JSON.stringify(results, null, 2));
  return check && failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
