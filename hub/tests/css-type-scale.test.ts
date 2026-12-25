// The app's stylesheets keep to the tokens, as class names do (atlas/type-scale and atlas/class-discipline).
// Font sizes: KOB-166 found the database and editor stylesheets setting 12.5, 14, 22, 24, 26 and 32 px by hand, so a
// table cell, a row title and a page heading each had a size no other screen used. Weights (spec 2.8): 400, 500 and
// 600 only; 650 and 700 had crept in. Radii (spec 2.6): the radius tokens, a pill or a circle; the canvas had 1, 2, 3,
// 9, 10 and 13 px corners beside the 4, 6 and 8 of the tokens.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const hub = new URL('../', import.meta.url).pathname;
const src = join(hub, 'src');
const canvas = join(hub, 'public/canvas');

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  );
}

type Found = { line: number; selector: string; property: string; value: string };

/** Every declaration of the given properties in a stylesheet, with its line and selector. Comments are skipped. */
function declarations(css: string, property: RegExp): Found[] {
  const out: Found[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const re = new RegExp(`(?:^|[;{\\s])(${property.source})\\s*:\\s*([^;}]+)`, 'g');
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    const open = text.lastIndexOf('{', at);
    const close = text.lastIndexOf('}', open);
    const selector = text.slice(close + 1, open).trim().replace(/\s+/g, ' ');
    out.push({ line: text.slice(0, at).split('\n').length, selector, property: m[1], value: m[2].replace(/!important/, '').trim() });
  }
  return out;
}

/** A size that is a step of the scale, or follows its parent. */
const SCALED = /^(?:var\(--text-[\w-]+\)|\d*\.?\d+(?:em|%)|inherit)$/;
/** A length in a font shorthand: `600 11px/16px`. */
const LENGTH = /\d(?:px|rem|pt)\b/;

/** Font sizes off the scale: a font-size that is not a step, or a shorthand with a length in its size. The line height
 * after the size's slash (`var(--text-sm)/22px`) is not a font size. */
function fontSizes(css: string) {
  return declarations(css, /font-size|font/).filter((d) =>
    d.property === 'font-size' ? !SCALED.test(d.value) : LENGTH.test(d.value.replace(/\/\s*\S+/, '')),
  );
}

/** A weight of the three, a weight token, or the parent's. */
const WEIGHT = /^(?:400|500|600|normal|inherit|var\(--font-weight-(?:normal|medium|semibold)\))$/;

/** Weights off the three: a font-weight, or the weight that leads a font shorthand (`700 13px/18px …`). */
function fontWeights(css: string) {
  return declarations(css, /font-weight|font/).filter((d) => {
    if (d.property === 'font-weight') return !WEIGHT.test(d.value);
    const lead = /^(\d{3}|bold|bolder|lighter)\b/.exec(d.value);
    return !!lead && !WEIGHT.test(lead[1]);
  });
}

/** One corner of a radius: a radius token, a pill, a circle, none, or the parent's. */
const CORNER = /^(?:var\(--radius-[\w-]+\)|9999px|50%|0|inherit)$/;

/** Radii off the tokens. A shorthand's corners (`var(--radius-2xl) var(--radius-2xl) 0 0`) are checked one by one. */
function radii(css: string) {
  return declarations(css, /border(?:-[a-z]+)*-radius/).filter((d) => {
    const corners = d.value.split('/').flatMap((half) => half.trim().split(/\s+(?![^(]*\))/));
    return !corners.every((c) => CORNER.test(c));
  });
}

type Allowed = { file: string; selector?: RegExp; value?: string; why: string };

function check(name: string, found: Found[], allowed: Allowed[]) {
  return found
    .filter((f) => !allowed.some((a) => a.file === name && (!a.selector || a.selector.test(f.selector)) && (!a.value || a.value === f.value)))
    .map((f) => `${name}:${f.line} ${f.selector} { ${f.property}: ${f.value} }`);
}

/**
 * Sizes allowed off the scale, each with its reason. The landing page is its own look with its own display sizes.
 * iOS zooms into any field set under 16 px when it takes focus, so on a phone every field is 16 px.
 */
const sizesAllowed: Allowed[] = [
  { file: 'pages/landing/landing.css', why: 'the public landing page keeps its own look' },
  { file: 'mobile.css', selector: /input:not\(\[type='checkbox'\], \[type='radio'\]\), textarea/, value: 'max(16px, var(--text-base))', why: 'iOS zooms into a field under 16 px' },
  { file: 'canvas/chrome.css', selector: /(?:^|\s)input, textarea, select, \[contenteditable\]$/, value: '16px', why: 'iOS zooms into a field under 16 px' },
  // What people write on a board card has its own three sizes (small, medium, large) for each kind of text. They are
  // content, not chrome (U39), so only the board's controls and labels keep to the scale.
  { file: 'canvas/style.css', selector: /^\.cmp(?:\.(?:sz-[sl]|title|headline|quote|code))*$/, why: 'the text people write on a card' },
  // An app's drawings and the words on its pictures. A letter is part of a drawing, in the units of its sheet, and words
  // on a poster, over a column or beside a clock are as large as there is room for (`cqi`), up to a step of the scale.
  { file: 'components/intelligent-ui/intelligent-ui.css', selector: /^\.ui-poster > svg text$/, value: '600 190px / var(--leading-none) var(--font-heading)', why: 'a letter drawn on a sheet' },
  { file: 'appPages/app-pic.css', selector: /^(?:& > svg|&) text$/, why: 'a letter drawn on a sheet' },
  { file: 'components/intelligent-ui/intelligent-ui.css', selector: /^\.ui-(?:figure > output|clock-words b|lane-head > b)$/, why: 'a number as large as there is room for' },
  { file: 'components/intelligent-ui/intelligent-ui.css', selector: /^\.ui-poster-words > (?:b|small)$/, why: 'the words on a poster, in its proportions' },
  { file: 'appPages/app-pic.css', selector: /^& > b$/, why: 'the words on a poster, in its proportions' },
  { file: 'canvas/style.css', selector: /^html$/, value: '16px', why: 'a rem is 16 px on a board, so every browser measures a card alike' },
];

/** Weights and radii allowed off the tokens. The landing page is out of the overhaul (spec 8). */
const weightsAllowed: Allowed[] = [{ file: 'pages/landing/landing.css', why: 'the public landing page keeps its own look' }];

const radiiAllowed: Allowed[] = [
  { file: 'pages/landing/landing.css', why: 'the public landing page keeps its own look' },
  // On a phone a header button keeps its 6 px face inside a 4 px transparent border that widens the hit to 44 px
  // (mobile.css, face versus hit), so the outer corner is the face's plus the border.
  { file: 'mobile.css', selector: /\.touch-face/, value: 'calc(var(--radius-md) + 4px)', why: 'a 6 px face inside a 4 px hit border' },
  // The board canvas draws shapes, not controls (spec 2.6): a rectangle has 2 px corners.
  { file: 'canvas/style.css', selector: /^\.card\.shape-rectangle$/, value: '2px', why: 'the rectangle shape on a board' },
  // A comment bubble is a pill with one sharp corner where it points. Its round corners are half its height (26 px, 32
  // on touch): 9999px would scale the sharp corner away with them.
  { file: 'canvas/style.css', selector: /(?:^|\s)\.talk$/, value: '13px 13px 13px var(--radius-xs)', why: 'a comment bubble, 26 px high' },
  { file: 'canvas/style.css', selector: /(?:^|\s)\.talk$/, value: '16px 16px 16px var(--radius-xs)', why: 'a comment bubble on touch, 32 px high' },
];

const files = [...cssFiles(src).map((f) => ({ file: f, name: relative(src, f) })), ...cssFiles(canvas).map((f) => ({ file: f, name: `canvas/${relative(canvas, f)}` }))];

describe('the stylesheet checks find what they are meant to refuse', () => {
  it('sizes', () => {
    const found = fontSizes(`.a { font-size: 12.5px; } .b { font-size: var(--text-sm); } .c { font: 600 11px/16px var(--font-sans); }
      .d { font-size: 0.875rem !important; } .e { font-size: 0.9em; } /* font-size: 40px */ .f { font: inherit; }
      .g { font: 600 var(--text-sm)/22px var(--font-sans); }`);
    expect(found.map((f) => f.value)).toEqual(['12.5px', '600 11px/16px var(--font-sans)', '0.875rem']);
    expect(found[0].selector).toBe('.a');
  });

  it('weights', () => {
    const found = fontWeights(`.a { font-weight: 700; } .b { font-weight: 500; } .c { font: 650 13px/18px var(--font-sans); }
      .d { font-weight: bold !important; } .e { font-weight: var(--font-weight-semibold); } .f { font: 600 13px/22px x; }
      .g { font: inherit; } /* font-weight: 800 */ .h { font-weight: normal; }`);
    expect(found.map((f) => f.value)).toEqual(['700', '650 13px/18px var(--font-sans)', 'bold']);
  });

  it('radii', () => {
    const found = radii(`.a { border-radius: 8px; } .b { border-radius: var(--radius-lg); } .c { border-radius: 0 0 9px 9px; }
      .d { border-radius: var(--radius-2xl) var(--radius-2xl) 0 0 !important; } .e { border-top-left-radius: 3px; }
      .f { border-radius: 50%; } .g { border-radius: 9999px; } .h { --radius: 0.5rem; } .i { border-radius: inherit; }
      .j { border-radius: calc(var(--radius-md) + 4px); }`);
    expect(found.map((f) => `${f.selector} ${f.value}`)).toEqual(['.a 8px', '.c 0 0 9px 9px', '.e 3px', '.j calc(var(--radius-md) + 4px)']);
  });
});

describe('CSS font sizes are on the type scale', () => {
  for (const { file, name } of files) {
    it(name, () => {
      expect(check(name, fontSizes(readFileSync(file, 'utf8')), sizesAllowed), 'use var(--text-2xs) to var(--text-2xl), em, % or inherit').toEqual([]);
    });
  }
});

describe('CSS font weights are 400, 500 or 600', () => {
  for (const { file, name } of files) {
    it(name, () => {
      expect(check(name, fontWeights(readFileSync(file, 'utf8')), weightsAllowed), 'use 400, 500 or 600 (spec 2.8)').toEqual([]);
    });
  }
});

describe('CSS radii are the tokens, a pill or a circle', () => {
  for (const { file, name } of files) {
    it(name, () => {
      expect(check(name, radii(readFileSync(file, 'utf8')), radiiAllowed), 'use var(--radius-xs) to var(--radius-2xl), 9999px, 50% or 0 (spec 2.6)').toEqual([]);
    });
  }
});

/**
 * A control or row height is on the grid (spec 2.7): 16 to 60 in steps of 4, or `var(--h-*)`. Only a plain px height
 * or min-height from 17 to 80 is read; under that are icons, dots and hairlines, over it are boxes of content, and a
 * calc() is layout. The board canvas has its own sizes (P25).
 */
const GRID = new Set([16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60]);
function heights(css: string) {
  return declarations(css, /min-height|height/).filter((d) => {
    const px = /^(\d+(?:\.\d+)?)px$/.exec(d.value);
    if (!px) return false;
    const n = Number(px[1]);
    return n >= 17 && n <= 80 && !GRID.has(n);
  });
}

const heightsAllowed: Allowed[] = [
  { file: 'pages/landing/landing.css', why: 'the public landing page keeps its own look' },
  // Not a control: the room a page keeps under its list for the floating 40 px bar, 16 above it and 16 below.
  { file: 'components/selection-bar.css', selector: /^\.selection-dock$/, value: '72px', why: 'the 40 px bar and 16 px each side' },
];

describe('the height check finds what it is meant to refuse', () => {
  it('heights', () => {
    const found = heights(`.a { height: 30px; } .b { height: var(--h-32); } .c { min-height: 44px; } .d { height: 104px !important; }
      .e { height: 14px; } .f { min-height: 50px !important; } .g { height: calc(52px + env(safe-area-inset-top)); } .h { max-height: 70px; }`);
    expect(found.map((f) => `${f.selector} ${f.value}`)).toEqual(['.a 30px', '.f 50px']);
  });
});

describe('CSS heights of controls and rows are on the grid', () => {
  for (const { file, name } of files.filter((f) => !f.name.startsWith('canvas/'))) {
    it(name, () => {
      expect(check(name, heights(readFileSync(file, 'utf8')), heightsAllowed), 'use var(--h-16) to var(--h-56) or a step of the grid (spec 2.7)').toEqual([]);
    });
  }
});

/** A focus state that changes the border or draws a shadow ring: the one ring is the outline (spec 2.10). */
const FOCUS = /:focus(?:-visible|-within)?\b/;
/** A focus state that draws a border or a shadow ring, or hides the outline. */
function focusFrames(css: string) {
  const frames = declarations(css, /border(?:-[a-z]+)*|box-shadow/).filter((d) => FOCUS.test(d.selector) && !/^(?:none|0|transparent)$/.test(d.value));
  const hidden = declarations(css, /outline/).filter((d) => FOCUS.test(d.selector) && /^(?:none|0)\b/.test(d.value));
  return [...frames, ...hidden].filter((d) => !HIDDEN_OK.some((ok) => d.selector.includes(ok)));
}
/** Where a focus state may hide the outline, and why. */
const HIDDEN_OK = [
  // A framed field: the frame round it draws the ring (index.css, spec 2.10).
  '[data-field-frame] :is(input, textarea):focus-visible:not([data-pointed])',
  // A pointer user sees no ring at all; the keyboard brings it back (index.css).
  ':focus-visible[data-pointed]',
  // An issue's link covers its whole row or card, and draws the ring there (issues.css).
  '& > a:focus-visible',
  // The board's shape and More menus are menus: the highlighted item is the fill, as Menu's are (spec 3.10).
  '#shapeMenu button:focus-visible',
  '#moreMenu button:focus-visible',
  // The one large answer on a page of first run: the caret, as tall as its letters, is the sign (start.css).
  '.front-words .front-big',
  // Not a focus state: a filled row (hovered, chosen or focused) lifts the edge of an unchecked box inside it to
  // text-3, so it still shows on the fill. The row keeps its own outline (index.css).
  "& :is([data-slot='checkbox']:not([data-checked], [data-indeterminate], [aria-invalid='true'])",
];

describe('CSS focus states use the one outline', () => {
  it('finds what it is meant to refuse', () => {
    const found = focusFrames(`.a:focus-within { border-color: var(--ring); } .b:focus-visible { outline: 2px solid var(--ring); }
      .c:focus-visible { box-shadow: 0 0 0 2px red; } .d:focus { box-shadow: none; } .e:hover { border-color: red; }
      .f:focus-visible { border-bottom-color: var(--ring); } .g:focus { outline: none; } .h:hover { outline: none; }`);
    expect(found.map((f) => f.selector)).toEqual(['.a:focus-within', '.c:focus-visible', '.f:focus-visible', '.g:focus']);
  });
  for (const { file, name } of files) {
    it(name, () => {
      expect(focusFrames(readFileSync(file, 'utf8')).map((f) => `${name}:${f.line} ${f.selector}`), 'draw the focus ring with outline: 2px solid var(--ring)').toEqual([]);
    });
  }
});
