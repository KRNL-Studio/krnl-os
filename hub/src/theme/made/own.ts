import { rgba, type Own, type Rule } from '../contract';

/* The part of a theme its maker adds. Someone may wear a theme a stranger made, so nothing in it is taken as it comes: a drawing is
   only numbers, a picture only a file the core stored, and styling a list of plain rules, each a property from the table below with a
   value of that property's own kind, within its limits. The core checks the same in krnl/crates/krnl-api/src/functions/appearance/own.rs,
   and tests/fixtures/theme-own.json holds both to it. */

type Test = (value: unknown) => boolean;
export const LIMITS = { css: 20_000, bytes: 64 * 1024, lines: 60, points: 1500, length: 9000, half: 240, rules: 80, sets: 24, kept: 200 } as const;

const matches =
  (pattern: RegExp): Test =>
  (v) =>
    typeof v === 'string' && pattern.test(v);
/** A whole number. A minus zero is not sent as one, so the core would refuse it. */
const whole =
  (min: number, max: number): Test =>
  (v) =>
    Number.isInteger(v) && !Object.is(v, -0) && (v as number) >= min && (v as number) <= max;
const oneOf =
  (...names: unknown[]): Test =>
  (v) =>
    names.includes(v);
const list =
  (most: number, one: Test, least = 0): Test =>
  (v) =>
    Array.isArray(v) && v.length >= least && v.length <= most && v.every(one);
/** An object with these fields and no others. The optional ones may be missing. */
const fields =
  (needed: Record<string, Test>, optional: Record<string, Test> = {}): Test =>
  (v) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
    const has = (key: string) => Object.prototype.hasOwnProperty.call(v, key);
    const known = new Map(Object.entries({ ...optional, ...needed }));
    return Object.keys(needed).every(has) && Object.entries(v).every(([key, field]) => known.get(key)?.(field) === true);
  };

const hex = matches(/^#[0-9a-f]{6}$/);
export const SEEDS = ['ground', 'paper', 'ink', 'action', 'spark'] as const;
const each = (names: readonly string[], test: Test) => fields(Object.fromEntries(names.map((name) => [name, test])));

function lines(v: unknown): boolean {
  if (!Array.isArray(v) || !v.length || v.length > LIMITS.lines) return false;
  let [points, length] = [0, 0];
  for (const line of v as unknown[]) {
    if (!Array.isArray(line) || line.length < 6 || line.length % 2 || !line.every(whole(-LIMITS.half, LIMITS.half))) return false;
    const at = line as number[];
    points += at.length / 2;
    if (points > LIMITS.points) return false;
    for (let i = 0; i < at.length; i += 2) length += Math.hypot(at[(i + 2) % at.length] - at[i], at[(i + 3) % at.length] - at[i + 1]);
  }
  return length <= LIMITS.length;
}

// eslint-disable-next-line no-control-regex -- a control character is what it refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** One thing a rule is about: a tag, classes, attributes and a few states. No `:has()`, which could look at what is on the page, no
 *  `::before`, and no escapes. */
const ONE =
  /^(?:\*|[a-zA-Z][a-zA-Z0-9-]{0,31})?(?:[.][a-zA-Z][a-zA-Z0-9_-]{0,63}|\[[a-z][a-z-]{0,31}(?:="[A-Za-z0-9_/-]{0,64}")?\]|:(?:root|hover|active|focus-visible|checked|disabled|empty|first-child|last-child|only-child|nth-child\((?:odd|even|[0-9]{1,2}n?(?:[+][0-9]{1,2})?)\))){0,8}$/;
const JOINS = ['>', '+', '~'];

export function isSelector(v: unknown): boolean {
  if (typeof v !== 'string' || v.length > 300) return false;
  const paths = v.split(', ');
  return (
    paths.length <= 13 &&
    paths.every((path) => {
      const steps = path.split(' ');
      return (
        steps.length <= 9 &&
        steps.every((step, i) => (JOINS.includes(step) ? i > 0 && i < steps.length - 1 && !JOINS.includes(steps[i - 1]) : step !== '' && ONE.test(step)))
      );
    })
  );
}

type Value = (value: string) => boolean;
/** A length in pixels, the only unit a size has: a rem or an em could grow with another rule. */
const between =
  (min: number, max: number): Value =>
  (s) => {
    if (s !== '0' && !/^-?[0-9]{1,3}(?:\.[0-9]{1,4})?px$/.test(s)) return false;
    const n = Number.parseFloat(s);
    return n >= min && n <= max;
  };
const number =
  (min: number, max: number): Value =>
  (s) =>
    /^[0-9]{1,3}(?:\.[0-9]{1,4})?$/.test(s) && Number(s) >= min && Number(s) <= max;
const word =
  (...names: string[]): Value =>
  (s) =>
    names.includes(s);
const colour: Value = (s) => s === 'currentcolor' || /^var\(--[a-z][a-z0-9-]{0,39}\)$/.test(s) || rgba(s) !== null;
/** One to four of them, as `padding` and `border-radius` take. */
const sides =
  (one: Value): Value =>
  (s) => {
    const parts = s.split(' ');
    return parts.length <= 4 && parts.every(one);
  };
const corner: Value = (s) => between(0, 64)(s) || /^(?:[0-9]|[1-4][0-9]|50)%$/.test(s);
/** Shadows stay near what casts them, so none can lie over something else. None is inside, where it would be a new ground under words. */
const SHADOW: Value[] = [between(-12, 12), between(-12, 12), between(0, 32), between(-8, 4)];
const shadow: Value = (s) => {
  const all = s.split(/, (?=[^)]*(?:\(|$))/);
  return (
    s === 'none' ||
    (all.length <= 4 &&
      all.every((one) => {
        const parts = one.split(' ');
        return parts.length >= 5 && SHADOW.every((test, i) => test(parts[i])) && colour(parts.slice(4).join(' '));
      }))
  );
};
const spacing: Value = (s) => {
  if (!s.endsWith('em')) return between(-0.5, 6)(s);
  const n = s.slice(0, -2);
  return /^-?[0-9]{1,3}(?:\.[0-9]{1,4})?$/.test(n) && Number(n) >= -0.03 && Number(n) <= 0.4;
};
const FACES = ['var(--font-sans)', 'var(--font-mono)', 'ui-serif', 'ui-rounded', 'ui-monospace', 'ui-sans-serif', 'system-ui', 'serif', 'sans-serif', 'monospace'];
const faces: Value = (s) => s.split(', ').length <= 4 && s.split(', ').every((face) => FACES.includes(face));

const SIDES = ['', '-top', '-right', '-bottom', '-left'];
const sided = (start: string, end: string, test: Value) => SIDES.map((side) => [start + side + end, test] as const);

/** The whole list of what a shared theme's own rules may set. No colour of words or grounds is in it: those are the theme's roles, which
 *  are checked for contrast. Nor are variables, which the roles are written in. Nothing here moves, hides, covers or loads anything. */
export const PROPERTIES: ReadonlyMap<string, Value> = new Map<string, Value>([
  ...sided('border', '-width', sides(between(0, 12))),
  ...sided('border', '-style', sides(word('none', 'solid', 'dashed', 'dotted', 'double'))),
  ...sided('border', '-color', colour),
  ...sided('padding', '', sides(between(0, 32))),
  ['border-radius', sides(corner)],
  ...['top-left', 'top-right', 'bottom-left', 'bottom-right'].map((at) => [`border-${at}-radius`, corner] as const),
  ['box-shadow', shadow],
  ...['gap', 'row-gap', 'column-gap'].map((name) => [name, between(0, 32)] as const),
  ['letter-spacing', spacing],
  ['line-height', number(1, 2.4)],
  ['font-size', between(10, 64)],
  ['font-weight', number(100, 900)],
  ['font-style', word('normal', 'italic')],
  ['font-family', faces],
  ['font-variant-caps', word('normal', 'small-caps', 'all-small-caps')],
  ['text-transform', word('none', 'uppercase', 'lowercase', 'capitalize')],
  ['text-align', word('start', 'center', 'end')],
  ['text-decoration-line', word('none', 'underline', 'overline')],
  ['text-decoration-style', word('solid', 'wavy', 'dotted', 'dashed', 'double')],
  ['text-decoration-color', colour],
  ['accent-color', colour],
  ['text-decoration-thickness', between(0, 6)],
  ['text-underline-offset', between(0, 12)],
]);

export const mayTravel = (name: string, value: string) => value.length <= 300 && PROPERTIES.get(name)?.(value) === true;

export const isRule = (v: unknown): v is Rule =>
  fields({
    on: isSelector,
    set: (set) => {
      if (typeof set !== 'object' || set === null || Array.isArray(set)) return false;
      const all = Object.entries(set);
      return all.length > 0 && all.length <= LIMITS.sets && all.every(([name, value]) => typeof value === 'string' && mayTravel(name, value));
    },
  })(v);

/** Outlines, or a letter of the app's own alphabet. */
const outlines = fields({ lines, solid: oneOf(true, false) });
const letter = fields({ letter: (v) => typeof v === 'string' && v.length > 0 && v.length <= 16 && !CONTROL.test(v) });
const face = oneOf('geist', 'system', 'serif', 'rounded', 'mono');
const parts: Record<string, Test> = {
  made: fields({
    seeds: each(SEEDS, hex),
    kept: list(LIMITS.kept, matches(/^(frame|page)\.(surfaces|text|controls|actions|feedback|data)\.[A-Za-z0-9]{1,24}$/)),
  }),
  print: each(['deep', 'ink', 'hot', 'figure'], hex),
  drawing: (v) => outlines(v) || letter(v),
  picture: fields({
    file: matches(/^[0-9a-z]{32}$/),
    hash: matches(/^[0-9a-f]{64}$/),
    way: oneOf('dots', 'plain'),
    strength: whole(0, 100),
    blur: whole(0, 100),
  }),
  letters: fields({ words: face, titles: face }),
  css: (v) => typeof v === 'string' && v.length <= LIMITS.css,
  rules: list(LIMITS.rules, isRule),
};
const check = fields({}, parts);

export const isOwn = (value: unknown): value is Own => check(value);
/** Only what this app knows of. A later one may have added more. */
export const known = (own: Own): Own => Object.fromEntries(Object.entries(own).filter(([name]) => Object.keys(parts).includes(name)));
