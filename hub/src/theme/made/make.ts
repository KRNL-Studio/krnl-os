import { depth, surface } from '../builtins';
import {
  artOf,
  spaceFor,
  type Art,
  type Density,
  type Motion,
  type Own,
  type Seeds,
  type Surface,
  type Theme,
} from '../contract';
import { workDensity } from '../density';
import { TEXT, withLook } from '../look';
import { blend, hex, lch } from '../oklch';
import { isDark, opaque, ratio, reach } from '../world';

/* A theme from five colours. Everything else is worked out from them and moves with them, except what its maker set by hand. Whatever
   comes in, the words can be read: an ink moves until they can, and the colours the maker picked stay as they are. */

/** One role of one surface, such as `page.text.fg`. */
export type Role = `${'frame' | 'page'}.${keyof Surface}.${string}`;
export type Parts = {
  id: string;
  name: string;
  /** The theme it began as. A role none of the changes touch keeps that theme's value. */
  start: Theme;
  seeds: Seeds;
  /** The roles set by hand. */
  kept: Readonly<Record<string, string>>;
  art: Art;
  density: Density;
  /** The corner of a sheet, and the size of ordinary text where 16 is what the app has. */
  corners: number;
  text: number;
  motion: Motion;
  extra: Pick<Own, 'drawing' | 'picture' | 'letters' | 'css' | 'rules'>;
};
/** A colour its maker picked that had to go lighter or darker before words could be read. */
export type Moved = { role: 'ink' | Role; to: 'darker' | 'lighter' | 'closer' };

const BLACK = '#161614';
const CHALK = '#fffefa';
const [HIGH, LOW] = ['#ffffff', '#000000'];
/** What words need, and a little more on the ground, which has grain. */
const WORDS = { frame: 4.75, page: 4.5 };
const best = (ground: string) => (ratio(HIGH, ground) >= ratio(LOW, ground) ? HIGH : LOW);
const inkOn = (fill: string) => [BLACK, CHALK, LOW, HIGH].find((ink) => ratio(ink, fill) >= 4.5) ?? best(fill);

/** The first of these colours that stands out this much, or the first of them moved until it does. */
const standsOut = (from: string[], grounds: string[], minimum: number) =>
  from.find((colour) => reach(colour, grounds, minimum) === colour) ?? reach(from[0], grounds, minimum);

function region(bg: string, words: string, { action, spark }: Seeds, frame: boolean, bare: boolean): Surface {
  const dark = isDark(bg);
  const on = reach(words, [bg], WORDS.frame);
  const end = best(bg);
  // A step up goes towards the ink. On a ground in the middle the ink only just reads, so there it goes the other way.
  const lift = (by: number) => {
    const up = blend(bg, on, by);
    return ratio(end, up) >= 5 ? up : blend(bg, end === HIGH ? LOW : HIGH, by);
  };
  const [hover, soft, pressed] = dark ? [0.08, 0.08, 0.16].map(lift) : [0.04, 0.07, 0.12].map(lift);
  const key = dark ? lift(0.07) : frame ? blend(bg, HIGH, 0.75) : undefined;
  const made = surface(
    {
      bg,
      key,
      fg: on,
      secondary: blend(on, bg, dark ? 0.16 : 0.24),
      muted: blend(on, bg, dark ? 0.32 : 0.3),
      line: lift(0.14),
      border: blend(bg, on, 0.5),
      soft,
      hover,
      pressed,
      focus: standsOut(frame ? [spark, action] : [action, spark], [bg, soft, key ?? bg], 4.5),
      danger: dark ? '#ff9d94' : '#96271f',
      positive: dark ? '#7cd8ba' : '#0f5c4e',
      action,
      bare,
    },
    dark,
  );
  return { ...made, text: { ...made.text, inverted: inkOn(action) } };
}

/** The print from the same colours: the action is its ink, and the spark is what is lit. */
function print({ ground, paper, ink, action, spark }: Seeds): NonNullable<Own['print']> {
  const lines = reach(action, [ground], 2);
  const { l, c, h } = lch(lines)!;
  if (isDark(ground)) {
    // A dark paper gives no light to draw with, and its words do.
    return { deep: hex({ l: l * 0.5, c: c * 0.55, h }), ink: lines, hot: reach(spark, [ground], 3), figure: reach(isDark(paper) ? ink : paper, [ground], 6) };
  }
  // On a light ground the lines are its ink, and the colours are for the drawing in them.
  const words = reach(ink, [ground], 4.5);
  return { deep: blend(ground, lines, 0.5), ink: lines, hot: words, figure: standsOut([spark, action], [ground], 1.6) };
}

const PAIRS = ['danger', 'positive', 'warning', 'info', 'review'] as const;
const KINDS = ['category1', 'category2', 'category3'] as const;

/** Makes every ink of a surface readable where it is used: the pairs of contrast.ts. Answers with the roles it had to move. */
export function settle(from: Surface, words: number): { surface: Surface; moved: string[] } {
  const made = structuredClone(from);
  const { surfaces: s, text: t, controls: c, actions: a, feedback: f, data: d } = made;
  const moved: string[] = [];
  const flat = (colour: string, on = s.bg) => opaque(colour, on);
  const end = best(s.bg);

  // No ink reads on both a light and a dark ground. One that no ink could share with the base comes closer to it.
  const near = <G extends object>(group: string, holder: G, names: (keyof G & string)[]) => {
    for (const name of names) {
      const was = holder[name] as string;
      let now = flat(was);
      for (let i = 0; i < 24 && ratio(end, now) < 4.55; i++) now = blend(now, s.bg, 0.2);
      if (now === flat(was)) continue;
      holder[name] = (ratio(end, now) < 4.55 ? s.bg : now) as G[typeof name];
      moved.push(`${group}.${name}`);
    }
  };
  near('surfaces', s, ['card', 'raised', 'floating', 'soft', 'highlight']);
  near('text', t, ['selection']);
  near('controls', c, ['hover', 'selected', 'pressed', 'subtle', 'divider']);
  near('actions', a, ['accentSoft', 'accentTint']);
  near('feedback', f, [...PAIRS]);
  near('data', d, [...KINDS]);

  const grounds = [s.bg, s.card, s.raised, s.floating, s.soft];
  const rows = [c.hover, c.selected, c.pressed].flatMap((row) => grounds.map((ground) => flat(row, ground)));
  const read = <G extends object>(group: string, holder: G, name: keyof G & string, on: string[], minimum = 4.5) => {
    const was = holder[name] as string;
    // An ink that lets the ground through reads differently on each. It is looked at on every one, and made solid if it falls short.
    if (on.every((ground) => ratio(flat(was, ground), ground) >= minimum)) return;
    holder[name] = reach(flat(was), on, minimum) as G[typeof name];
    moved.push(`${group}.${name}`);
  };
  const lit = [...grounds, ...rows, s.highlight];
  read('text', t, 'fg', [...lit, flat(t.selection), flat(f.warning)], words);
  read('text', t, 'secondary', [...lit, flat(c.subtle)], words);
  read('text', t, 'muted', grounds, words);
  read('text', t, 'faint', grounds, words);
  read('controls', c, 'focus', [flat(c.subtle)]);
  read('controls', c, 'focus', grounds, 3);
  read('controls', c, 'border', [s.bg], 3);
  read('controls', c, 'input', [s.bg], 3);
  read('actions', a, 'strong', [...grounds, flat(c.divider)]);
  read('actions', a, 'accent', [...grounds, flat(a.accentSoft)]);
  read('actions', a, 'accentHover', grounds);
  read('actions', a, 'accentInk', [flat(a.accentSoft), s.highlight, flat(a.accentTint)]);
  for (const name of PAIRS) read('feedback', f, `${name}Ink`, [...grounds.slice(0, 4), flat(f[name])]);
  for (const name of KINDS) read('data', d, `${name}Ink`, [...grounds, flat(d[name])]);
  if (ratio(flat(t.inverted, flat(a.attention)), flat(a.attention)) < 4.5) {
    t.inverted = inkOn(flat(a.attention));
    moved.push('text.inverted');
  }
  return { surface: made, moved };
}

export const seedsOf = ({ own, values: { frame, page } }: Theme): Seeds =>
  own?.made?.seeds ?? {
    ground: frame.surfaces.bg,
    paper: page.surfaces.bg,
    ink: opaque(page.text.fg, page.surfaces.bg),
    action: opaque(page.actions.attention, page.surfaces.bg),
    spark: opaque(frame.controls.focus, frame.surfaces.bg),
  };

const surfacesFrom = (seeds: Seeds, bare: boolean) => ({
  // The words on the ground are the ink if they can be read there, and the paper's colour if not.
  frame: region(seeds.ground, ratio(seeds.ink, seeds.ground) >= WORDS.frame ? seeds.ink : seeds.paper, seeds, true, bare),
  page: region(seeds.paper, seeds.ink, seeds, false, bare),
});

const at = (role: string) => role.split('.') as ['frame' | 'page', keyof Surface, string];
export function valueOf(theme: Theme, role: string): string {
  const [side, group, name] = at(role);
  return String((theme.values[side][group] as Record<string, string | number>)[name]);
}
const isColour = (value: unknown): value is string => typeof value === 'string';
/** Every role that is a colour, a surface at a time. */
export const ROLES: readonly string[] = (Object.entries(surfacesFrom({ ground: LOW, paper: HIGH, ink: LOW, action: LOW, spark: LOW }, false).page) as [
  string,
  object,
][]).flatMap(([group, roles]) => Object.entries(roles).flatMap(([name, value]) => (isColour(value) ? [`${group}.${name}`] : [])));

const memo = new WeakMap<Theme, { seeds: string; made: ReturnType<typeof surfacesFrom> }>();
/** What the start would have been, had it been worked out. */
function plainly(start: Theme, seeds: Seeds, bare: boolean) {
  const key = JSON.stringify([seeds, bare]);
  let known = memo.get(start);
  if (known?.seeds !== key) memo.set(start, (known = { seeds: key, made: surfacesFrom(seeds, bare) }));
  return known.made;
}

/** The whole theme, and what had to move in it. */
export function build(parts: Parts): { theme: Theme; moved: Moved[] } {
  const { start, seeds, kept, art } = parts;
  // What was taken out again is not there, rather than there and empty, which no check takes.
  const extra: Parts['extra'] = Object.fromEntries(Object.entries(parts.extra).filter(([, part]) => part !== undefined));
  const first = seedsOf(start);
  const [wasBare, bare] = [artOf(start).print === 'off', art.print === 'off'];
  const same = JSON.stringify([first, wasBare]) === JSON.stringify([seeds, bare]);
  const before = plainly(start, first, wasBare);
  const after = same ? before : surfacesFrom(seeds, bare);
  const moved: Moved[] = [];

  const side = (name: 'frame' | 'page') => {
    const mix = structuredClone(start.values[name]) as unknown as Record<string, Record<string, string | number>>;
    // Only what the new colours change is taken from them, so a theme that was drawn by hand keeps its hand.
    for (const [group, roles] of Object.entries(after[name]))
      for (const [role, value] of Object.entries(roles as Record<string, string | number>))
        if (value !== (before[name] as unknown as typeof mix)[group][role]) mix[group][role] = value;
    for (const [role, value] of Object.entries(kept)) {
      const [of, group, key] = at(role);
      if (of === name && key in (mix[group] ?? {})) mix[group][key] = value;
    }
    const settled = settle(mix as unknown as Surface, WORDS[name]);
    for (const role of settled.moved) {
      const full: Role = `${name}.${role as `${keyof Surface}.${string}`}`;
      if (kept[full]) moved.push({ role: full, to: way(kept[full], valueOfSurface(settled.surface, role), !/Ink$|^text|^controls\.(focus|border|input)|accent/.test(role)) });
    }
    return settled.surface;
  };
  const [frame, page] = [side('frame'), side('page')];
  if (!kept['page.text.fg'] && opaque(page.text.fg, page.surfaces.bg) !== seeds.ink && !same) moved.unshift({ role: 'ink', to: way(seeds.ink, page.text.fg) });

  const { values } = start;
  const dark = { frame: isDark(frame.surfaces.bg), page: isDark(page.surfaces.bg) };
  const shadows = (name: 'frame' | 'page') =>
    same && !Object.keys(kept).length ? values.depth[name] : depth({ frame, page }[name], dark[name]);
  const { type } = values;
  const sized = withLook({ ...start, values: { ...values, type: { ...workDensity.type, sans: type.sans, mono: type.mono } } }, parts).values;
  const theme: Theme = {
    version: 2,
    id: parts.id,
    name: parts.name.trim() || 'My theme',
    appearance: dark.page ? 'dark' : 'light',
    art,
    values: {
      frame,
      page,
      depth: { frame: shadows('frame'), page: shadows('page') },
      motion: parts.motion,
      space: spaceFor(parts.density),
      shape: parts.corners === values.shape.panel ? values.shape : sized.shape,
      type: parts.text === textOf(start) ? type : sized.type,
    },
    own: { made: { seeds, kept: Object.keys(kept) }, ...(same && !start.own?.print ? {} : { print: same ? start.own!.print! : print(seeds) }), ...extra },
  };
  return { theme, moved };
}

function way(from: string, to: string, ground = false): Moved['to'] {
  if (ground) return 'closer';
  return lch(opaque(to, LOW))!.l < lch(opaque(from, LOW))!.l ? 'darker' : 'lighter';
}
function valueOfSurface(from: Surface, role: string): string {
  const [group, name] = role.split('.') as [keyof Surface, string];
  return (from[group] as unknown as Record<string, string>)[name];
}

const textOf = ({ values }: Theme) => Math.round((values.type.body / workDensity.type.body) * TEXT.own);

/** A theme taken apart again, to be changed. One that was not made here starts as it is. */
export function takeApart(theme: Theme, id: string, name: string): Parts {
  const { made, print: _print, ...extra } = theme.own ?? {};
  const kept = Object.fromEntries((made?.kept ?? []).filter((role) => ROLES.includes(role.replace(/^\w+\./, ''))).map((role) => [role, valueOf(theme, role)]));
  return {
    id,
    name,
    start: theme,
    seeds: seedsOf(theme),
    kept,
    art: artOf(theme),
    density: theme.values.space.density,
    corners: theme.values.shape.panel,
    text: textOf(theme),
    motion: theme.values.motion,
    extra,
  };
}

/** An id nobody else's theme has. */
export const newId = () => 'made-' + [...crypto.getRandomValues(new Uint8Array(8))].map((n) => n.toString(16).padStart(2, '0')).join('');
