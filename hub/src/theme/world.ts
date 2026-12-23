import { dark, light, mixed } from './builtins';
import { artOf, rgba, type Art, type Surface, type Theme } from './contract';
import { contrast, type Rgba } from './contrast';
import { blend, hex, lch, type Lch } from './oklch';

/* A project's world: its own colour as the ground of the window, and as the colour of the controls on the sheet. It is worked out
   from the colour the project already has, for the theme in use, so there is nothing to store and nothing to pick twice.
   Every ink is moved until it can be read, whatever colour comes in. */

/** The five colours of the print. */
export type PrintColours = { bg: string; deep: string; ink: string; hot: string; figure: string };
export type World = {
  theme: Theme;
  print: PrintColours;
  /** The same print with every tone from the colour itself, with no black and no white in it. */
  tints: PrintColours;
};

const INK = mixed.values.page.text.fg;
const CHALK = mixed.values.frame.text.fg;
const solid = (colour: string) => rgba(colour) as Rgba;
export const ratio = (a: string, b: string) => contrast(solid(a), solid(b));
const least = (ink: string, grounds: readonly string[]) => Math.min(...grounds.map((g) => ratio(ink, g)));
export const isDark = (ground: string) => ratio(ground, CHALK) > ratio(ground, INK);

/** The nearest colour to `from` that has `minimum` contrast on every ground: the same hue, lighter or darker. */
export function reach(from: string, grounds: readonly string[], minimum: number): string {
  if (least(from, grounds) >= minimum) return from;
  const start = lch(from)!;
  const [white, black] = [hex({ l: 1, c: 0, h: 0 }), hex({ l: 0, c: 0, h: 0 })];
  const up = least(white, grounds) >= least(black, grounds);
  for (let l = start.l; l > 0 && l < 1; l += up ? 0.01 : -0.01) {
    const next = hex({ ...start, l });
    if (least(next, grounds) >= minimum) return next;
  }
  return up ? white : black;
}

/** Grey, for this purpose: too little colour to build a world from. */
const GREY = 0.045;

type Plan = {
  dark: boolean;
  ground: string;
  /** A step up from the ground, for hovered and selected things. */
  lift: (by: number) => string;
  print: Omit<PrintColours, 'bg'>;
  /** The ring round what has focus, and the full stop after a title. */
  pop: string;
};

function night(ground: string, { l, c, h }: Lch): Plan {
  const ink = lch(reach(hex({ l: Math.max(l, c < GREY ? 0.72 : 0.6), c: c < GREY ? c : Math.max(c, 0.14), h }), [ground], 5))!;
  const hot = hex({ l: Math.min(0.92, ink.l + 0.14), c: ink.c * 0.68, h });
  return {
    dark: true,
    ground,
    lift: (by) => blend(ground, CHALK, by),
    print: { deep: hex({ l: 0.37, c: ink.c * 0.68, h }), ink: hex(ink), hot, figure: CHALK },
    pop: reach(hot, [ground], 5),
  };
}

function loud(colour: Lch, accent: string): Plan {
  const { l, c, h } = colour;
  const grey = c < GREY;
  if (grey ? l > 0.42 : l > 0.84 && c < 0.11) {
    // Paper: a grey or a pastel. The drawing on it is lit in the pastel's full colour, or in the theme's.
    const tint = c < 0.01 ? { c: 0.021, h: 95 } : { c: Math.min(c, 0.035), h };
    const paper = { l: Math.min(0.93, Math.max(0.885, l)), ...tint };
    const ground = hex(paper);
    return {
      dark: false,
      ground,
      lift: (by) => blend(ground, INK, by * 0.6),
      print: { deep: hex({ ...paper, l: paper.l - 0.17 }), ink: INK, hot: INK, figure: grey ? accent : vivid(colour, 0.24) },
      pop: INK,
    };
  }
  if (!grey && (h < 140 || h > 320)) {
    // Bright: reds, oranges, yellows, limes and pinks carry black ink, like a poster.
    const sheet = { l: Math.max(l, 0.6), c: Math.min(0.24, Math.max(c, 0.13)), h };
    while (ratio(hex(sheet), INK) < 4.6) sheet.l += 0.005;
    const ground = hex(sheet);
    const grounds = [ground, blend(ground, CHALK, 0.24)];
    return {
      dark: false,
      ground,
      // Lighter, not darker: the ink on it only just reads as it is.
      lift: (by) => blend(ground, CHALK, by * 1.3),
      print: {
        deep: hex({ ...sheet, l: sheet.l - 0.08 }),
        ink: INK,
        hot: INK,
        figure: ratio(CHALK, ground) >= 2 ? CHALK : accent,
      },
      pop: least(CHALK, grounds) >= 3 ? CHALK : INK,
    };
  }
  return night(hex({ l: 0.205, c: Math.min(0.075, c * 0.32), h }), colour);
}

function quiet(colour: Lch, theme: Theme): Plan {
  const own = lch(theme.values.frame.surfaces.bg)!;
  const { c, h } = colour;
  if (isDark(theme.values.frame.surfaces.bg))
    return night(hex({ l: Math.min(0.24, own.l), c: Math.min(0.035, c * 0.2), h }), colour);
  const ground = hex({ l: own.l, c: Math.min(0.03, c * 0.18), h });
  return {
    dark: false,
    ground,
    lift: (by) => blend(ground, INK, by * 0.6),
    print: { deep: hex({ l: own.l - 0.17, c: c * 0.3, h }), ink: INK, hot: INK, figure: vivid(colour, 0.24) },
    pop: INK,
  };
}

function tinted({ dark, ground, print }: Plan, { c, h }: Lch): PrintColours {
  const own = lch(ground)!;
  if (dark) return { ...print, bg: ground, figure: hex({ l: 0.86, c: c < GREY ? c : 0.085, h }) };
  // On its own bright colour a step darker and a step lighter. On paper its full strength is the lit part.
  const bright = own.c > 0.1;
  const deep = bright ? { ...own, l: own.l - 0.12 } : { l: 0.68, c: Math.min(c, 0.1), h };
  // A light ground takes more white than a deep one before the lit part stands out.
  let white = 0.42;
  while (bright && white < 0.8 && ratio(blend(ground, CHALK, white), ground) < 1.5) white += 0.04;
  const ink = { l: bright ? own.l - 0.21 : 0.44, c: bright ? own.c * 0.72 : Math.min(c, 0.14), h };
  return {
    bg: ground,
    deep: hex(deep),
    ink: hex(ink),
    hot: hex({ ...ink, l: ink.l - 0.05 }),
    figure: bright ? blend(ground, CHALK, white) : print.figure,
  };
}

function luminance(colour: string) {
  // From the contrast with black, which is (luminance + 0.05) / 0.05.
  return contrast(solid(colour), [0, 0, 0, 1]) * 0.05 - 0.05;
}

/** The hue at full strength, as light as asked. */
function vivid({ c, h }: Lch, light: number): string {
  let [low, high] = [0, 1];
  let found = '';
  for (let i = 0; i < 14; i++) {
    const l = (low + high) / 2;
    found = hex({ l, c: Math.max(c, 0.15), h });
    if (luminance(found) < light) low = l;
    else high = l;
  }
  return found;
}

/** A colour for a filled button on `ground`, and the ink that reads on it. */
function button(colour: Lch, ground: string): { fill: string; ink: string } {
  // Light enough for black ink and dark enough to stand out on paper is a narrow band, so it is tried first.
  for (const light of [0.24, 0.225, 0.3, 0.38, 0.5, 0.14, 0.1, 0.06, 0.03]) {
    const fill = vivid(colour, light);
    const ink = ratio(INK, fill) >= ratio(CHALK, fill) ? INK : CHALK;
    if (ratio(fill, ground) >= 3 && ratio(ink, fill) >= 4.5) return { fill, ink };
  }
  return isDark(ground) ? { fill: CHALK, ink: INK } : { fill: INK, ink: CHALK };
}

/** A project without its print: its own colour with its letter on it, on this ground. */
export function tile(colour: string, ground: string): { fill: string; ink: string } {
  const own = lch(colour) ?? { l: 0.6, c: 0, h: 0 };
  if (own.c >= GREY) return button(own, ground);
  // A middle grey carries neither ink, so it moves further from the ground until it does.
  for (let apart = 3; ; apart += 0.5) {
    const fill = reach(hex(own), [ground], apart);
    const ink = ratio(INK, fill) >= ratio(CHALK, fill) ? INK : CHALK;
    if (ratio(ink, fill) >= 4.5 || apart > 6) return { fill, ink };
  }
}

/** What words on the ground need: 4.5, and a little for the grain it is printed with. */
const WORDS = 4.75;

function frame(plan: Plan, theme: Theme, colour: Lch): Surface {
  const { ground, lift, pop } = plan;
  const own = theme.values.frame;
  const base = isDark(own.surfaces.bg) === plan.dark ? own : (plan.dark ? dark : light).values.frame;
  const on = plan.dark ? CHALK : INK;
  const [hover, soft, high] = [lift(0.07), lift(0.1), lift(0.18)];
  const grounds = [ground, hover, soft, high];
  const read = (ink: string, ...more: string[]) => reach(ink, [...grounds, ...more], WORDS);
  const secondary = read(blend(on, ground, 0.2));
  const muted = read(blend(on, ground, 0.3));
  const line = blend(ground, on, 0.2);
  const edge = reach(blend(ground, on, 0.4), [ground], 3);
  const action = plan.dark ? button(colour, ground) : { fill: on, ink: ground };
  const { feedback: f, data: d } = base;
  return {
    ...base,
    surfaces: { ...base.surfaces, bg: ground, card: ground, raised: ground, floating: hover, soft, highlight: high, texture: muted, textureAccent: secondary },
    text: { fg: read(on), secondary, muted, faint: muted, inverted: action.ink, selection: high },
    controls: {
      line,
      border: edge,
      input: edge,
      focus: pop === on ? read(on) : reach(pop, grounds, 3),
      hover,
      selected: soft,
      pressed: high,
      outline: edge,
      divider: hover,
      subtle: soft,
      wash: hover,
    },
    actions: { ...base.actions, strong: on, brand: action.fill, accent: on, accentHover: secondary, accentInk: on, accentSoft: soft, accentTint: high, attention: action.fill },
    feedback: {
      ...f,
      dangerInk: read(f.dangerInk, f.danger),
      positiveInk: read(f.positiveInk, f.positive),
      warning: soft,
      warningInk: on,
      infoInk: read(f.infoInk, f.info),
      reviewInk: read(f.reviewInk, f.review),
    },
    data: {
      ...d,
      category1Ink: read(d.category1Ink, d.category1),
      category2Ink: read(d.category2Ink, d.category2),
      category3Ink: read(d.category3Ink, d.category3),
    },
  };
}

/** The print's colours at home, from the theme itself. A dark ground is lit in the accent. On paper it is black ink with one lit line. */
function home({ own, values: { frame } }: Theme): PrintColours {
  const { bg } = frame.surfaces;
  if (own?.print) return { bg, ...own.print };
  const { fg } = frame.text;
  const accent = opaque(frame.actions.attention, bg);
  const ink = lch(reach(accent, [bg], 2))!;
  return isDark(bg)
    ? { bg, deep: hex({ ...ink, l: ink.l * 0.48, c: ink.c * 0.52 }), ink: hex(ink), hot: opaque(frame.controls.focus, bg), figure: opaque(fg, bg) }
    : { bg, deep: blend(bg, opaque(fg, bg), 0.28), ink: opaque(fg, bg), hot: opaque(fg, bg), figure: accent };
}

/** A theme may give a colour with some of the ground showing through. A print needs what that comes to. */
export function opaque(colour: string, ground: string): string {
  const [r, g, b, a] = solid(colour);
  const plain = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return a === 1 ? plain : blend(ground, plain, a);
}

/** How far a print has to sink into the ground (0 to 1) before words can lie on it anywhere. `most` is as much as shows. */
export function hushUnderWords({ theme, print, tints }: World, most = 0.7): number {
  const { fg, secondary, muted } = theme.values.frame.text;
  const words = [fg, secondary, muted].map((w) => opaque(w, print.bg));
  for (let hush = most; hush < 1; hush += 0.02) {
    const inks = [print, tints].flatMap(({ deep, ink, hot, figure }) => [deep, ink, hot, figure].map((tone) => blend(tone, print.bg, hush)));
    if (words.every((word) => least(word, inks) >= 4.5)) return Math.round(hush * 100) / 100;
  }
  return 1;
}

function plain(theme: Theme): World {
  const print = home(theme);
  return { theme, print, tints: print };
}

/** The tones of a colour that words can lie on: sunk far enough, or lighter than the ground where even a trace of a darker one is too
 *  much for the ink on it. */
export function underWords(made: World): PrintColours {
  const { bg, deep, ink, hot, figure } = made.tints;
  const hush = hushUnderWords(made);
  const sunk = [deep, ink, hot, figure].map((tone) => blend(tone, bg, hush));
  const white = ratio(CHALK, bg) < 2 ? 0.8 : 0.5;
  const paler = [0.24, 0.52, 0.64, 1].map((part) => blend(bg, CHALK, part * white));
  const [a, b, c, d] = isDark(bg) || ratio(sunk[1], bg) >= ratio(paler[1], bg) ? sunk : paler;
  return { bg, deep: a, ink: b, hot: c, figure: d };
}

const made = new WeakMap<Theme, Map<string, World>>();

/** The theme as it is inside a project of this colour, or at home without one. The theme's art says how strong the colour is. Loud: it is
 *  the ground. Quiet: the ground stays close to the theme's own, and the print has the colour. Off: the project looks like home. */
export function world(theme: Theme, colour?: string | null): World {
  const { colours } = artOf(theme);
  const own = colour && colours !== 'off' ? lch(colour) : null;
  let known = made.get(theme);
  if (!known) made.set(theme, (known = new Map()));
  const key = own ? colour! : '';
  let found = known.get(key);
  if (!found) known.set(key, (found = own ? project(theme, own, colours) : plain(theme)));
  return found;
}

function project(theme: Theme, colour: Lch, colours: Art['colours']): World {
  const { values } = theme;
  const { page } = values;
  const plan = colours === 'loud' ? loud(colour, opaque(page.actions.attention, page.surfaces.bg)) : quiet(colour, theme);
  const sheet = page.surfaces;
  // A grey has no colour to give, so the sheet keeps the theme's.
  const act = colour.c < GREY ? null : button(colour, sheet.bg);
  const own = isDark(values.frame.surfaces.bg) === plan.dark;
  return {
    theme: {
      ...theme,
      values: {
        ...values,
        frame: frame(plan, theme, colour),
        page: act
          ? {
              ...page,
              text: { ...page.text, inverted: act.ink },
              actions: { ...page.actions, attention: act.fill, brand: act.fill },
              controls: {
                ...page.controls,
                focus: reach(act.fill, [sheet.bg, sheet.card, sheet.raised, sheet.floating, sheet.soft], 4.5),
              },
            }
          : page,
        depth: own ? values.depth : { ...values.depth, frame: (plan.dark ? dark : light).values.depth.frame },
      },
    },
    print: { bg: plan.ground, ...plan.print },
    tints: tinted(plan, colour),
  };
}
