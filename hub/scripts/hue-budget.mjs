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
 * Next to each picture an optional `shot.png.boxes.json` ({ dpr, exclude: [{ x, y, w, h, kind, out }] }, CSS px)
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
 * The allowlist: elements whose colour the spec allows, each with its section and why. `out` says what the budget
 * leaves out inside the element's box: 'families' (its hues are not a family), 'orange' (its pixels are not counted as
 * orange) or 'print' (only the faint amber of the signature print, so any real colour drawn over it still counts).
 * Nothing else is left out, so a colour anywhere else counts. `grow` widens a box by that many CSS px, for what an
 * element draws outside itself. `own` keeps an entry to the element's own pixels: whatever the page draws over its box
 * (a panel, a legend, a control) counts as it would anywhere else. Danger red needs no entry: it is its own hue family, and a pixel nearer the danger
 * hue than the brand's is not orange (`isOrange`). tests/ui-contracts.test.ts holds this list as it is: a new entry
 * needs its spec section, there and here.
 */
export const ALLOWED = [
  { kind: 'mark', selector: '[data-krnl-mark]', out: ['families', 'orange'], spec: '2.4 (4)', why: 'The brand mark is orange.' },
  {
    kind: 'avatar',
    selector: '[data-slot="avatar"]',
    grow: 3,
    out: ['families'],
    spec: '2.5, 3.16',
    why: 'People and agents keep a muted identity hue. Presence is a green ring drawn 2.5 px outside the avatar.',
  },
  {
    kind: 'project',
    selector: '[data-slot="project-mark"]',
    out: ['families'],
    spec: '2.5',
    why: 'A project mark is the colour its project was given, kept away from orange and red by markColour.',
  },
  {
    kind: 'status',
    selector: '[data-slot="status-glyph"], [data-slot="priority-glyph"]',
    out: ['families'],
    spec: '2.5, 3.15',
    why: 'Status hues appear only inside the 14 px status and priority glyphs; urgent is a danger square.',
  },
  {
    kind: 'waiting',
    selector: '[data-slot="waiting-dot"], [data-slot="sidebar-menu-badge"][data-waiting]',
    out: ['families', 'orange'],
    spec: '2.4 (1) and (2)',
    why: 'The waiting dot and the orange Inbox count, drawn only for an item that waits on the viewer.',
  },
  {
    kind: 'texture',
    selector: '.texture-field:is([data-texture-field="band"], [data-texture-field="empty"], [data-texture-field="foot"])',
    out: ['print'],
    spec: '2.4 (5)',
    why: 'The signature print on the Inbox band, empties and the sidebar foot is amber ink at low opacity.',
  },
  {
    kind: 'chart',
    selector: '[data-chart]',
    own: true,
    out: ['families', 'orange'],
    spec: '2.4 (6), 2.5',
    why: 'A chart is user content and may use the room and chart colours: the history map draws in them. The map fills its page, so only its own pixels are left out, not the panels and controls that sit over it.',
  },
  {
    kind: 'provider',
    selector: '[data-provider-mark]',
    out: ['families', 'orange'],
    spec: '7 (Sign-in and join)',
    why: "A sign-in provider's button carries the provider's own mark, which its owner requires in its own colours.",
  },
  { kind: 'landing', selector: '.landing', out: ['families', 'orange'], spec: '8', why: 'The landing page is outside the overhaul.' },
];

const BRAND_HUE = oklch(...BRAND)[2];
/** The danger red of both themes (`--danger-fg`, index.css): within 15 degrees of the brand's hue, but its own colour. */
export const DANGER = [[0xc4, 0x30, 0x2a], [0xec, 0x6a, 0x62]];
const DANGER_HUE = DANGER.map((c) => oklch(...c)[2]).reduce((a, b) => a + b) / DANGER.length;
/** The print's amber (`--texture-ink-accent`, both themes), drawn at 0.14 to 0.22 opacity: below orange's chroma. */
export const PRINT_INK = [[0xd9, 0x66, 0x1c], [0xff, 0x7a, 0x2f]];
const PRINT_HUE = PRINT_INK.map((c) => oklch(...c)[2]).reduce((a, b) => a + b) / PRINT_INK.length;
const hueGap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/** Whether a pixel of this chroma and hue is orange: the brand's hue, nearer it than danger red, and strong enough. */
export const isOrange = (c, h) => c >= ORANGE_CHROMA && hueGap(h, BRAND_HUE) <= ORANGE_SPREAD_DEG && hueGap(h, BRAND_HUE) < hueGap(h, DANGER_HUE);
/** Whether a pixel looks like the print: faint amber. */
const isPrint = (c, h) => c < ORANGE_CHROMA && hueGap(h, PRINT_HUE) <= ORANGE_SPREAD_DEG;

const OUT = { families: 1, orange: 2, print: 4 };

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
  // What each pixel's boxes leave out (OUT bits); where boxes overlap, all of it.
  const out = new Uint8Array(n);
  for (const { x, y, w, h, out: what = ['families', 'orange'] } of boxes.exclude ?? []) {
    const x0 = Math.max(0, Math.floor(x * dpr));
    const y0 = Math.max(0, Math.floor(y * dpr));
    const x1 = Math.min(width, Math.ceil((x + w) * dpr));
    const y1 = Math.min(height, Math.ceil((y + h) * dpr));
    const bits = what.reduce((sum, k) => sum | (OUT[k] ?? 0), 0);
    for (let yy = y0; yy < y1; yy++) for (let i = yy * width + x0; i < yy * width + Math.max(x0, x1); i++) out[i] |= bits;
  }
  let orange = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (data[o + 3] < 128) continue;
    const [, c, h] = oklch(data[o], data[o + 1], data[o + 2]);
    if (c < CHROMA_FLOOR) continue;
    if (out[i] & OUT.print && isPrint(c, h)) continue;
    if (!(out[i] & OUT.families)) bucket[i] = Math.floor(h / BUCKET_DEG) % (360 / BUCKET_DEG);
    if (!(out[i] & OUT.orange) && isOrange(c, h)) orange++;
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

/**
 * The boxes `ALLOWED` names on a page, in CSS px, as the page shows them: an element that is not shown gives none, and
 * a box is cut to what its scrolling or clipping ancestors let show, so nothing outside them is left out. An `own`
 * entry is cut again by every element that draws over its box, so it leaves out only its own pixels. It runs in the
 * page, so it uses nothing from this module.
 */
export function boxesIn(allowed, doc = document) {
  const view = doc.defaultView;
  const shown = (el) => {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    for (let a = el; a; a = a.parentElement) {
      const style = view.getComputedStyle(a);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  };
  const clips = (value) => Boolean(value) && value !== 'visible';
  // What an element shows of its box, or nothing.
  const boxOf = (el, grow = 0) => {
    const r = el.getBoundingClientRect();
    let left = r.left - grow;
    let top = r.top - grow;
    let right = r.right + grow;
    let bottom = r.bottom + grow;
    for (let a = el.parentElement; a && a !== doc.documentElement; a = a.parentElement) {
      const style = view.getComputedStyle(a);
      if (!clips(style.overflowX) && !clips(style.overflowY)) continue;
      const c = a.getBoundingClientRect();
      left = Math.max(left, c.left);
      top = Math.max(top, c.top);
      right = Math.min(right, c.right);
      bottom = Math.min(bottom, c.bottom);
    }
    return right - left > 0 && bottom - top > 0 ? { left, top, right, bottom } : null;
  };
  // Whether an element draws anything of its own: a picture, a ground, an edge, a shadow or text. A bare wrapper does
  // not, so a see-through layer over a chart does not bring the chart back into the count; what it holds does.
  const clear = (colour) => !colour || colour === 'transparent' || /[,/]\s*0(\.0+)?\s*\)$/.test(colour);
  const paints = (el) => {
    if (/^(img|svg|canvas|video|input|textarea|select|iframe)$/i.test(el.localName)) return true;
    const style = view.getComputedStyle(el);
    if (!clear(style.backgroundColor)) return true;
    if (style.backgroundImage && style.backgroundImage !== 'none') return true;
    if (style.boxShadow && style.boxShadow !== 'none') return true;
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      const edge = style[`border${side}Style`];
      if (parseFloat(style[`border${side}Width`]) > 0 && edge && edge !== 'none' && edge !== 'hidden' && !clear(style[`border${side}Color`])) return true;
    }
    for (const node of el.childNodes) if (node.nodeType === 3 && node.nodeValue.trim()) return true;
    return false;
  };
  // Every element that draws, with its box widened to whole px so no edge of it falls inside a box it cuts. Read once,
  // and only when an `own` element is on the page. An `own` element cuts no other: a minimap over its map is a chart
  // too, and each keeps its own pixels (what frames the minimap still cuts the map).
  const owned = allowed.filter((a) => a.own).map((a) => a.selector).join(', ');
  let drawn = null;
  const drawing = () => {
    if (drawn) return drawn;
    drawn = [];
    for (const el of doc.body.querySelectorAll('*')) {
      const svg = el.closest('svg');
      if ((svg && svg !== el) || (owned && el.matches(owned)) || !shown(el) || !paints(el)) continue;
      const b = boxOf(el);
      if (b) drawn.push({ el, left: Math.floor(b.left), top: Math.floor(b.top), right: Math.ceil(b.right), bottom: Math.ceil(b.bottom) });
    }
    return drawn;
  };
  // A box less another: up to four boxes, none of them overlapping.
  const less = (p, k) => {
    if (k.left >= p.right || k.right <= p.left || k.top >= p.bottom || k.bottom <= p.top) return [p];
    const top = Math.max(p.top, k.top);
    const bottom = Math.min(p.bottom, k.bottom);
    return [
      { left: p.left, top: p.top, right: p.right, bottom: top },
      { left: p.left, top: bottom, right: p.right, bottom: p.bottom },
      { left: p.left, top, right: Math.min(p.right, k.left), bottom },
      { left: Math.max(p.left, k.right), top, right: p.right, bottom },
    ].filter((b) => b.right - b.left > 0 && b.bottom - b.top > 0);
  };
  const exclude = [];
  for (const { kind, selector, grow = 0, own = false, out } of allowed) {
    for (const el of doc.querySelectorAll(selector)) {
      if (!shown(el)) continue;
      const box = boxOf(el, grow);
      if (!box) continue;
      let pieces = [box];
      if (own) {
        // Not the element, nothing inside it, and nothing it sits inside: those are the element or its own ground.
        for (const over of drawing()) {
          if (over.el === el || el.contains(over.el) || over.el.contains(el)) continue;
          pieces = pieces.flatMap((p) => less(p, over));
          if (!pieces.length) break;
        }
      }
      for (const p of pieces) exclude.push({ kind, x: p.left, y: p.top, w: p.right - p.left, h: p.bottom - p.top, out });
    }
  }
  return { dpr: view.devicePixelRatio || 1, exclude };
}

/** The boxes a screenshot leaves out (`ALLOWED`), read from the page. */
export async function collectBoxes(page) {
  return page.evaluate(boxesIn, ALLOWED.map(({ kind, selector, grow, own, out }) => ({ kind, selector, grow, own, out })));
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
