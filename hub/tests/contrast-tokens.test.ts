import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { coloursOf } from '../src/boards/useBoardPresence';
import { TONE_TOKENS } from '../src/databases/presentation';
import { markColour, markFill, oklab, PROJECT_COLOURS } from '../src/shell/projectColour';

/*
 * The colour tokens in src/index.css, measured. Every text colour must reach 4.5:1 on the grounds it is
 * drawn on, every focus ring 3:1 (WCAG 2.1 AA 1.4.3 and 1.4.11). Dark mode failed this in the round 4 audit
 * (KOB-41): the unread badge was 3.84:1 and accent text 3.9 to 4.4:1. Change a token and this says whether
 * the pair still reads; it is also where to add a pair when a new surface starts using one.
 */

const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');

function block(selector: string): string {
  const open = css.match(new RegExp(`(^|\\n)${selector.replace('.', '\\.')}\\s*\\{`));
  if (!open || open.index === undefined) throw new Error(`no ${selector} block in index.css`);
  let depth = 1;
  let i = open.index + open[0].length;
  const start = i;
  while (depth > 0) {
    const c = css[i++];
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return css.slice(start, i - 1);
}

const declarations = (text: string) =>
  Object.fromEntries([...text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

type Theme = 'light' | 'dark';
const tokens: Record<Theme, Record<string, string>> = {
  light: declarations(block(':root')),
  dark: { ...declarations(block(':root')), ...declarations(block('.dark')) },
};

type Rgba = [number, number, number, number];

function parse(value: string, theme: Theme): Rgba {
  const v = value.trim();
  const ref = v.match(/^var\((--[\w-]+)\)$/);
  if (ref) {
    const next = tokens[theme][ref[1]];
    if (next === undefined) throw new Error(`${ref[1]} is not defined in ${theme}`);
    return parse(next, theme);
  }
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1) as Rgba;
  const rgb = v.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\)$/);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4]];
  throw new Error(`cannot read the colour "${v}"`);
}

const token = (theme: Theme, name: string, alpha = 1): Rgba => {
  const [r, g, b, a] = parse(`var(--${name})`, theme);
  return [r, g, b, a * alpha];
};

/** `top` painted over `ground`, as the browser composites it. */
const over = (top: Rgba, ground: Rgba): Rgba => [
  top[0] * top[3] + ground[0] * (1 - top[3]),
  top[1] * top[3] + ground[1] * (1 - top[3]),
  top[2] * top[3] + ground[2] * (1 - top[3]),
  1,
];

const channel = (c: number) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (c: Rgba) => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A ground is a token, painted over the page (`background`), optionally under one or more tints on top of it. */
function ground(theme: Theme, name: string, tints: [string, number][] = []): Rgba {
  let g = over(token(theme, name), token(theme, 'background'));
  for (const [tint, alpha] of tints) g = over(token(theme, tint, alpha), g);
  return g;
}
function ratio(theme: Theme, fg: string, bg: string, tints: [string, number][] = []) {
  const g = ground(theme, bg, tints);
  return contrast(over(token(theme, fg), g), g);
}

const SURFACES = ['background', 'card', 'popover', 'muted', 'secondary', 'sidebar'];
/** The grounds text sits on with no fill: chrome, panel, card, raised, popover and muted. */
const BASE_GROUNDS = ['sidebar', 'background', 'card', 'raised', 'popover', 'muted'];
const TEXT = 4.5;
const LINE = 3;

// [foreground, background, minimum, tints painted over the background]
type Pair = [string, string, number, ([string, number][])?];
const pairs: Pair[] = [
  ...SURFACES.map((s): Pair => ['foreground', s, TEXT]),
  ...SURFACES.map((s): Pair => ['muted-foreground', s, TEXT]),
  // Ink links, agent tags and mention chips (primary at 10% under its own text), a chat message that is the
  // active one (a further 6%), and orange text for what waits on you (accent-500), also on its own tint
  // (the releases pages' Approve).
  ...['background', 'card', 'popover', 'muted', 'sidebar'].flatMap((s): Pair[] => [
    ['primary', s, TEXT],
    ['accent-500', s, TEXT],
    ['primary', s, TEXT, [['primary', 0.1]]],
  ]),
  ['primary', 'background', TEXT, [['primary', 0.06], ['primary', 0.1]]],
  ['accent-500', 'accent-50', TEXT],
  ['accent-ink', 'accent', TEXT],
  ['accent-foreground', 'accent', TEXT],
  // Dialog and card footers sit on the raised fill.
  ['muted-foreground', 'raised', TEXT],
  ['foreground', 'raised', TEXT],
  // The main button and the unread badge: white on the orange fill.
  ['primary-foreground', 'primary-fill', TEXT],
  // A disabled select: muted text on the muted fill, never faded, on a page, on a dialog footer and in a dialog (a
  // faded select was 3.36:1 in the Hand to an agent dialog).
  ['muted-foreground', 'background', TEXT, [['muted', 1]]],
  ['muted-foreground', 'raised', TEXT, [['muted', 1]]],
  ['muted-foreground', 'popover', TEXT, [['muted', 1]]],
  // Checked boxes, radios and switches: ink fill, the tick or thumb in the page colour. BlockNote's file panel
  // button fills with --primary and index.css gives its label the page colour too (.bn-button.bg-primary).
  ['background', 'foreground', TEXT],
  ['background', 'primary', TEXT],
  ['sidebar-primary-foreground', 'sidebar-primary', TEXT],
  ['sidebar-foreground', 'sidebar', TEXT],
  ['sidebar-accent-foreground', 'sidebar', TEXT, [['sidebar-accent', 1]]],
  // Semantic and status pairs, as text and on their own tint.
  ...['danger', 'success', 'warning', 'info'].flatMap((n): Pair[] => [
    [`${n}-fg`, `${n}-bg`, TEXT],
    [`${n}-fg`, 'background', TEXT],
  ]),
  // History's search marks the matched words: page text on the warning tint.
  ['foreground', 'warning-bg', TEXT],
  // The destructive button (Delete, Disconnect, Remove, Leave) on a dialog footer or a menu, hovered.
  ['danger-fg', 'raised', TEXT, [['danger-bg', 0.8]]],
  ['danger-fg', 'popover', TEXT, [['danger-bg', 0.8]]],
  // A ghost destructive action in a row of a card (Delete forever, Remove), at rest and hovered.
  ['destructive', 'card', TEXT],
  ['destructive', 'card', TEXT, [['muted', 1]]],
  // A ticked row in a card or table (Settings members, keys, archive): its quiet facts on the selection fill, and a
  // key row's red Revoke there.
  ['muted-foreground', 'card', TEXT, [['accent', 1]]],
  ['destructive', 'card', TEXT, [['accent', 1]]],
  ...['backlog', 'todo', 'progress', 'review', 'done', 'blocked', 'info'].map((n): Pair => [`status-${n}-fg`, `status-${n}-bg`, TEXT]),
  ...['teal', 'orange', 'pink'].map((n): Pair => [`hue-${n}-fg`, `hue-${n}-bg`, TEXT]),
  // An option's colour swatch (PropertyEditor) is its tone's ink: a graphic, 3:1 on the popover it is picked in.
  ...Object.values(TONE_TOKENS).map(([, ink]): Pair => [ink.slice(2), 'popover', LINE]),
  // The four text levels (docs/design/kernel-ui-spec.md 2.2). Metadata (text-3) reads at 4.5:1 and icons,
  // placeholders and disabled text (text-4) at 3:1 on every base ground.
  ...BASE_GROUNDS.flatMap((s): Pair[] => [
    ['subtle-foreground', s, TEXT],
    ['faint-foreground', s, LINE],
  ]),
  // Inside a filled row (hover, selected, pressed) text-3 and text-4 lift to text-2, so text-1 and text-2 must
  // read on every fill over the chrome, the panel and the popover.
  ...['sidebar', 'background', 'popover'].flatMap((s) =>
    ['fill-hover', 'fill-selected', 'fill-pressed'].flatMap((f): Pair[] => [
      ['foreground', s, TEXT, [[f, 1]]],
      ['muted-foreground', s, TEXT, [[f, 1]]],
    ]),
  ),
  // The primary button is ink with the page colour on it, hovered too.
  ['background', 'ink-800', TEXT],
  // The softened status hues as words on the raised fill and in menus.
  ...['warning-fg', 'status-review-fg', 'success-fg', 'danger-fg', 'info-fg'].flatMap((n): Pair[] => [
    [n, 'raised', TEXT],
    [n, 'popover', TEXT],
  ]),
  // The focus ring, drawn against every surface it can sit on, and the red one on destructive buttons.
  ...SURFACES.map((s): Pair => ['ring', s, LINE]),
  ['ring', 'raised', LINE],
  ...SURFACES.map((s): Pair => ['destructive', s, LINE]),
];

describe.each(['light', 'dark'] as const)('colour tokens, %s mode', (theme) => {
  it.each(pairs.map((p) => [`${p[0]} on ${p[1]}${p[3] ? ` under ${p[3].map(([t, a]) => `${t}/${a * 100}%`).join(' + ')}` : ''}`, p] as const))(
    '%s reaches its minimum',
    (_name, [fg, bg, min, tints]) => {
      expect(ratio(theme, fg, bg, tints)).toBeGreaterThanOrEqual(min);
    },
  );
});

// Avatars: initials in a person's hue on a tint of it (.id-tint in src/index.css), for every hue a name can get.
type Oklch = [number, number, number];
function oklchLuminance([l, c, h]: Oklch): number {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const [lms1, lms2, lms3] = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((x) => x ** 3);
  const rgb = [
    4.0767416621 * lms1 - 3.3077115913 * lms2 + 0.2309699292 * lms3,
    -1.2684380046 * lms1 + 2.6097574011 * lms2 - 0.3413193965 * lms3,
    -0.0041960863 * lms1 - 0.7034186147 * lms2 + 1.707614701 * lms3,
  ].map((x) => Math.min(1, Math.max(0, x)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
const num = (theme: Theme, name: string) => Number(tokens[theme][`--${name}`]);

describe.each(['light', 'dark'] as const)('identity tints, %s mode', (theme) => {
  it('initials reach 4.5:1 on their own tint at every hue', () => {
    const failing: string[] = [];
    for (let h = 0; h < 360; h++) {
      const text = oklchLuminance([num(theme, 'idt-l'), num(theme, 'id-c'), h]);
      const tint = oklchLuminance([num(theme, 'tint-l'), num(theme, 'tint-c'), h]);
      const [hi, lo] = [text, tint].sort((x, y) => y - x);
      const r = (hi + 0.05) / (lo + 0.05);
      if (r < TEXT) failing.push(`${h}: ${r.toFixed(2)}`);
    }
    expect(failing).toEqual([]);
  });
});

// People's pointers on a board (src/boards/useBoardPresence.ts) carry their name in white and a white edge, the same
// in both themes, on whichever colour they get.
describe('people on a board', () => {
  it('white reaches 4.5:1 on every colour a person can get', () => {
    const colours = [...coloursOf(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']).values()];
    const failing = colours.filter((c) => {
      const [l, ch, h] = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(c)!.slice(1).map(Number);
      return 1.05 / (oklchLuminance([l, ch, h]) + 0.05) < TEXT;
    });
    expect(new Set(colours).size).toBe(8);
    expect(failing).toEqual([]);
  });
});

// Project marks (spec 2.5) and the edges of a box, a radio and a switch's track are graphics a person must see to use
// the screen, so each reaches 3:1 (WCAG 1.4.11). A mark does on every ground, a hovered or selected row included; it
// was 1.1 to 2.3:1 in dark, mixed toward the panel. An edge does on every base ground (a box's edge in --input was
// about 1.4:1, the off track 1.5:1); on a filled row in dark it can fall to 2.5:1, which is not checked here.
const hex = ([r, g, b]: Rgba) => `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
function fromOklab([L, a, b]: [number, number, number]): Rgba {
  const [l, m, s] = [L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.291485548 * b].map(
    (x) => x ** 3,
  );
  const gamma = (c: number) => 255 * Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
  return [
    gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    1,
  ];
}
/** The colour `markFill` draws, worked out from the CSS it writes. */
function markIn(theme: Theme, stored: string): Rgba {
  const [, colour, share, toward] = /^color-mix\(in oklab, (#[0-9a-f]{6}) (\d+)%, var\(--([\w-]+)\)\)$/.exec(markFill(stored))!;
  const p = Number(share) / 100;
  const a = oklab(colour)!;
  const b = oklab(hex(token(theme, toward)))!;
  return fromOklab([0, 1, 2].map((i) => a[i] * p + b[i] * (1 - p)) as [number, number, number]);
}
const ROWS = BASE_GROUNDS.flatMap((g): [string, [string, number][]][] => [
  [g, []],
  [g, [['fill-hover', 1]]],
  [g, [['fill-selected', 1]]],
]);

describe.each(['light', 'dark'] as const)('graphics a person must see, %s mode', (theme) => {
  it('every project mark reaches 3:1 on every ground, hovered and selected too', () => {
    // The picker's colours, and the legacy ones that show as another hue.
    const stored = [...PROJECT_COLOURS, '#b45309', '#be123c', '#9f1239'];
    const failing = stored.flatMap((c) =>
      ROWS.flatMap(([g, tints]) => {
        const r = contrast(markIn(theme, c), ground(theme, g, tints));
        return r < LINE ? [`${markColour(c)} on ${g}${tints.length ? ` + ${tints[0][0]}` : ''}: ${r.toFixed(2)}`] : [];
      }),
    );
    expect(failing).toEqual([]);
  });

  it("the colour picker's check, drawn on the chosen mark, reaches 3:1", () => {
    // In text-foreground it sat on a mark mixed toward that same colour: 1.6 to 3.1:1.
    const failing = PROJECT_COLOURS.flatMap((c) => {
      const r = contrast(token(theme, 'background'), markIn(theme, c));
      return r < LINE ? [`${c}: ${r.toFixed(2)}`] : [];
    });
    expect(failing).toEqual([]);
    const picker = readFileSync(new URL('../src/shell/ColourPicker.tsx', import.meta.url), 'utf8');
    expect(picker).toMatch(/<Check className="[^"]*text-background/);
  });

  it('the edge of a box or radio, and an off switch, reach 3:1 on every base ground; the off thumb on its track too', () => {
    for (const g of BASE_GROUNDS) expect(ratio(theme, 'faint-foreground', g), g).toBeGreaterThanOrEqual(LINE);
    expect(ratio(theme, 'card', 'faint-foreground')).toBeGreaterThanOrEqual(LINE);
    const read = (f: string) => readFileSync(new URL(`../src/components/ui/${f}`, import.meta.url), 'utf8');
    expect(read('checkbox.tsx')).toContain('border border-faint-foreground bg-card');
    expect(read('radio-group.tsx')).toContain('border border-faint-foreground bg-card');
    expect(read('switch.tsx')).toContain('data-unchecked:bg-faint-foreground');
    expect(read('switch.tsx')).toContain('data-unchecked:bg-card');
  });

  // Spec 2.2's lift rule, for edges: on a hover, selected or pressed fill text-4 fell to 2.36:1 (dark, muted ground)
  // and 2.77:1 (light, chrome), so a box, a radio or an off switch in a filled row lifts to text-3.
  it('inside a filled row or a highlighted item, an edge lifts to text-3 and reaches 3:1 on every fill', () => {
    const fills = ['fill-hover', 'fill-selected', 'fill-pressed'];
    const below = (fg: string) =>
      BASE_GROUNDS.flatMap((g) => fills.filter((f) => ratio(theme, fg, g, [[f, 1]]) < LINE).map((f) => `${g} + ${f}`));
    expect(below('subtle-foreground')).toEqual([]);
    expect(below('faint-foreground').length).toBeGreaterThan(0);
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
    const found = css.match(/:is\(\s*\[data-slot='list-row'\]([^{]*)\[data-highlighted\],\s*\[cmdk-item\]\[data-selected='true'\]\s*\) \{([\s\S]*?)\n\}/);
    const rule = found?.[2] ?? '';
    // A row that draws its own fill around the control (a label with hover:bg-fill-hover, as a dialog's list of
    // choices is) gets the lift too: in dark an unchecked radio on such a hovered popover row was 2.96:1.
    expect(found?.[1] ?? '').toContain('label:hover,');
    expect(rule).toContain("[data-slot='row-check']:not([data-checked], [data-indeterminate], [aria-invalid='true'])");
    expect(rule).toMatch(/\[data-slot='checkbox'\]:not\(\[data-checked\][^{]*\[data-slot='radio-group-item'\][^{]*\{\s*border-color: var\(--subtle-foreground\)/);
    expect(rule).toMatch(/\[data-slot='switch'\]\[data-unchecked\] \{\s*background-color: var\(--subtle-foreground\)/);
    // Unlayered (at the top level, not inside an @layer block), so it wins over the controls' own classes.
    const at = css.indexOf(rule);
    const before = css.slice(0, at);
    const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
    expect(depth).toBe(1);
  });
});

// The calendar's picked day (src/components/DateField.tsx) is an ink fill, and focus lands on it when the field has a
// value. A ring drawn on the fill measured 1.8:1 in light and 1.5:1 in dark, so it stands 2px off the day on the
// popover, as a selected colour swatch's does (PropertyEditor), and is measured there. Since spec 2.10 that is the one
// global ring (2px off every control), so the calendar must not draw its own or switch the outline off.
describe('the calendar focus ring', () => {
  it.each(['light', 'dark'] as const)('stands off the picked day, on the popover, at 3:1 or more (%s)', (theme) => {
    expect(ratio(theme, 'ring', 'popover')).toBeGreaterThanOrEqual(LINE);
    const day = readFileSync(new URL('../src/components/DateField.tsx', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
    expect(css).toMatch(/:focus-visible \{\s*outline: 2px solid var\(--ring\);\s*outline-offset: 2px;/);
    expect(day).not.toMatch(/focus-visible:ring|outline-none|outline-hidden/);
  });
});

// shadcn's and BlockNote's solid highlight (--accent) must stay visible on the popover it is drawn in: in dark it was
// about to equal the popover (spec 2.1).
describe.each(['light', 'dark'] as const)('the solid highlight, %s mode', (theme) => {
  it('stands at least 1.15:1 off the popover', () => {
    expect(contrast(ground(theme, 'accent'), ground(theme, 'popover'))).toBeGreaterThanOrEqual(1.15);
  });
});

describe('where the unread badge and filled controls take their colour', () => {
  it('dark mode: white under the filled badge was 3.84:1 before KOB-41', () => {
    expect(ratio('dark', 'primary-foreground', 'primary-fill')).toBeGreaterThanOrEqual(TEXT);
    expect(contrast([255, 255, 255, 1], [123, 109, 255, 1])).toBeLessThan(TEXT); // the old fill, kept as the measured failure
  });
});

// A className that fills with --primary and puts white on it cannot be right in dark mode: --primary is ink,
// near white there. Orange fills under white text use --primary-fill.
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(tsx|ts)$/.test(name) ? [path] : [];
  });
}
const files = sources(new URL('../src', import.meta.url).pathname).map((path) => ({ path, text: readFileSync(path, 'utf8') }));

describe('colour classes in the app', () => {
  it('never put text-primary-foreground on bg-primary (use bg-primary-fill)', () => {
    const found: string[] = [];
    for (const { path, text } of files) {
      for (const literal of text.match(/(["'`])(?:(?!\1)[^\n])*text-primary-foreground(?:(?!\1)[^\n])*\1/g) ?? []) {
        if (/(^|[\s"'`:])(?:[a-z-]+:)*bg-primary(?![\w/-])/.test(literal)) found.push(`${path}: ${literal.slice(0, 120)}`);
      }
    }
    expect(found).toEqual([]);
  });

  // An invalid field's ring comes after the focus ring in the CSS, so a faded one replaces it. A code
  // input's slot shows focus as data-active.
  it('never fade a focus ring: ring-ring/NN under a focus variant reaches under 3:1', () => {
    const found: string[] = [];
    for (const { path, text } of files) {
      for (const m of text.matchAll(/(?:focus|focus-visible|focus-within|keyboard-focus-within|data-\[active=true\]|(?<!has-)aria-invalid)[\w:[\]-]*:ring(?:-[\w]+)*\/\d+/g)) {
        if (/ring-(ring|primary|accent-\d+|sidebar-ring|destructive)\/\d+/.test(m[0])) found.push(`${path}: ${m[0]}`);
      }
    }
    expect(found).toEqual([]);
  });
});

// A Kbd inside a filled button (New issue C in the issues header). A translucent cap with text-2 took the button's
// colour and read 2.16:1 in dark and 2.46:1 in light, so there it draws its letters in the button's own text colour
// (src/components/ui/kbd.tsx). The ink button at rest and hovered, and the attention orange.
describe.each(['light', 'dark'] as const)('a Kbd in a filled button, %s mode', (theme) => {
  it('reads at 4.5:1 or more', () => {
    expect(ratio(theme, 'background', 'foreground')).toBeGreaterThanOrEqual(TEXT);
    expect(ratio(theme, 'background', 'ink-800')).toBeGreaterThanOrEqual(TEXT);
    expect(ratio(theme, 'primary-foreground', 'primary-fill')).toBeGreaterThanOrEqual(TEXT);
  });

  it('a translucent cap with text-2 would not', () => {
    expect(ratio(theme, 'muted-foreground', 'foreground', [['fill-selected', 1]])).toBeLessThan(TEXT);
  });
});
