// Themes are JSON records of the fields below. No CSS expressions.
type Check<T> = (value: unknown) => value is T;
type Checked<C> = C extends Check<infer T> ? T : never;

type Fields = Record<string, Check<unknown>>;
type Read<S extends Fields, O extends Fields> = { [K in keyof S]: Checked<S[K]> } & { [K in keyof O]?: Checked<O[K]> };

/** `more`: a field that is not known here does no harm. */
function record<S extends Fields, O extends Fields = Record<never, never>>(fields: S, optional?: O, more = false): Check<Read<S, O>> {
  const checks = new Map(Object.entries({ ...optional, ...fields }));
  const needed = Object.keys(fields);
  return (value): value is Read<S, O> =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    needed.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.entries(value).every(([key, field]) => checks.get(key)?.(field) ?? more);
}
const oneOf =
  <const T extends string>(...names: T[]): Check<T> =>
  (v): v is T =>
    names.includes(v as T);

export function rgba(value: string): [number, number, number, number] | null {
  if (/^#[0-9a-f]{6}$/i.test(value))
    return [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5), 16), 1];
  const match = /^rgb\((\d{1,3}) (\d{1,3}) (\d{1,3}) \/ (0(?:\.\d{1,4})?|1)\)$/.exec(value);
  if (!match || match.slice(1, 4).some((c) => Number(c) > 255)) return null;
  return [+match[1], +match[2], +match[3], +match[4]];
}
const colour = (v: unknown): v is string => typeof v === 'string' && rgba(v) !== null;
const opaque = (v: unknown): v is string => typeof v === 'string' && rgba(v)?.[3] === 1;
const range =
  (min: number, max: number): Check<number> =>
  (v): v is number =>
    typeof v === 'number' && v >= min && v <= max;
const unit = range(0, 1);
const radius = range(0, 32);
const size = range(8, 64);
const font = (v: unknown): v is 'Geist' | 'Geist Mono' => v === 'Geist' || v === 'Geist Mono';

const controls = {
  line: colour,
  border: colour,
  input: colour,
  focus: colour,
  hover: colour,
  selected: colour,
  pressed: colour,
  outline: colour,
  divider: colour,
  subtle: colour,
  wash: colour,
};
const common = {
  surfaces: record({
    bg: opaque,
    card: opaque,
    raised: opaque,
    floating: opaque,
    soft: opaque,
    highlight: opaque,
    overlay: colour,
    texture: colour,
    textureAccent: colour,
    textureOpacity: unit,
    textureQuiet: unit,
    textureStrong: unit,
    grain: unit,
  }),
  text: record({ fg: colour, secondary: colour, muted: colour, faint: colour, inverted: colour, selection: colour }),
  actions: record({
    strong: colour,
    brand: colour,
    accent: colour,
    accentHover: colour,
    accentInk: colour,
    accentSoft: colour,
    accentTint: colour,
    attention: colour,
    glow: colour,
  }),
  feedback: record({
    danger: colour,
    dangerInk: colour,
    positive: colour,
    positiveInk: colour,
    warning: colour,
    warningInk: colour,
    info: colour,
    infoInk: colour,
    review: colour,
    reviewInk: colour,
  }),
  data: record({
    category1: colour,
    category1Ink: colour,
    category2: colour,
    category2Ink: colour,
    category3: colour,
    category3Ink: colour,
    communication: colour,
    work: colour,
    knowledge: colour,
    planning: colour,
    agent: colour,
    system: colour,
    series1: colour,
    series2: colour,
    series3: colour,
    series4: colour,
    series5: colour,
    identityLightness: unit,
    identityChroma: unit,
    initialLightness: unit,
    tintLightness: unit,
    tintChroma: unit,
  }),
};
const surface = record({ ...common, controls: record(controls) });
const legacySurface = record({
  ...common,
  controls: record({
    ...controls,
    edge: colour,
    shadow: colour,
    panelEdge: colour,
    floatEdge: colour,
    shade: colour,
    depth: colour,
  }),
});
export type LegacySurface = Checked<typeof legacySurface>;
export type Surface = Checked<typeof surface>;
const dimensions = {
  shape: record({ small: radius, control: radius, card: radius, panel: radius }),
  type: record({
    sans: font,
    mono: font,
    initial: size,
    count: size,
    caption: size,
    control: size,
    body: size,
    title: size,
    lead: size,
    heading: size,
    display: size,
  }),
};

export type Density = 'compact' | 'regular' | 'comfortable';
export function spaceFor(density: Density) {
  const delta = { compact: -1, regular: 0, comfortable: 1 }[density];
  return {
    density,
    small: 8 + 2 * delta,
    medium: 12 + 2 * delta,
    large: 16 + 2 * delta,
    inset: 10 + 2 * delta,
    xs: 24 + 4 * delta,
    sm: 28 + 4 * delta,
    control: 32 + 4 * delta,
    lg: 36 + 4 * delta,
    row: 36 + 4 * delta,
    twoLine: 52 + 4 * delta,
    command: 40 + 4 * delta,
  };
}
export function isDensity(v: unknown): v is Density {
  return v === 'compact' || v === 'regular' || v === 'comfortable';
}
function space(v: unknown): v is ReturnType<typeof spaceFor> {
  if (!v || typeof v !== 'object' || !('density' in v) || !isDensity(v.density)) return false;
  const preset = spaceFor(v.density);
  return (
    !Array.isArray(v) &&
    Object.keys(v).length === Object.keys(preset).length &&
    Object.entries(preset).every(
      ([k, n]) => Object.prototype.hasOwnProperty.call(v, k) && (v as Record<string, unknown>)[k] === n,
    )
  );
}
const offset = range(-64, 64);
const layer = record({ x: offset, y: offset, blur: range(0, 128), spread: offset, colour });
const depth = record({
  edge: layer,
  shadow: (v: unknown): v is Checked<typeof layer> | null => v === null || layer(v),
  panelEdge: layer,
  floatEdge: layer,
  shade: layer,
  depth: layer,
});
export const isMotion = record({
  tempo: range(0.5, 1.5),
  distance: range(0, 1.5),
  still: (v: unknown): v is boolean => typeof v === 'boolean',
});
export type Motion = Checked<typeof isMotion>;
export const motionPresets = {
  calm: { tempo: 0.8, distance: 0.5, still: false },
  standard: { tempo: 1, distance: 1, still: false },
  lively: { tempo: 1.15, distance: 1.25, still: false },
  still: { tempo: 1, distance: 1, still: true },
} satisfies Record<string, Motion>;
const print = oneOf('full', 'quiet', 'off');
const colours = oneOf('loud', 'quiet', 'off');
const isArt = record({ print, colours, drawing: oneOf('krnl') });
/**
 * How expressive a theme is. `print` is how much there is of the drawing under the app: everywhere and moving, only where it is the
 * point of the page and still until someone does something, or none. `colours` is how strongly a project's own colour takes over the
 * window. `drawing` names the drawing.
 */
export type Art = Checked<typeof isArt>;
/** What a theme that says nothing about its art has. */
export const quietArt: Art = { print: 'quiet', colours: 'loud', drawing: 'krnl' };
export const artOf = (theme: Pick<Theme, 'art'>): Art => theme.art ?? quietArt;
/** What a person has turned up or down for themselves. It wins over the theme. */
export const isArtChoice = record({}, { print, colours });
export type ArtChoice = Checked<typeof isArtChoice>;
const values = record({
  motion: isMotion,
  ...dimensions,
  frame: surface,
  page: surface,
  space,
  depth: record({ frame: depth, page: depth }),
});
export const themeId = (v: unknown): v is string =>
  typeof v === 'string' && v !== 'system' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
const fields = {
  id: themeId,
  name: (v: unknown): v is string => typeof v === 'string' && v.length <= 80 && !!v.trim() && !/[(){};<>]/.test(v),
  appearance: (v: unknown): v is 'light' | 'dark' => v === 'light' || v === 'dark',
};
const legacy = {
  ...fields,
  version: (v: unknown): v is 1 => v === 1,
  values: record({ ...dimensions, frame: legacySurface, page: legacySurface }),
};
/** The styling of a shared theme: what it is about, and what it sets. See made/own.ts. */
export type Rule = { on: string; set: Record<string, string> };
export type Face = 'geist' | 'system' | 'serif' | 'rounded' | 'mono';
export type Seeds = Record<'ground' | 'paper' | 'ink' | 'action' | 'spark', string>;
/** A drawing under the app: closed outlines, each a run of x and y on a sheet 240 units each way from its middle. */
export type Lines = { lines: number[][]; solid: boolean };
/** What its maker added to a theme. An app from before the maker shows the theme without it. */
export type Own = {
  /** The colours it was worked out from, and the roles that were set by hand. */
  made?: { seeds: Seeds; kept: string[] };
  print?: Record<'deep' | 'ink' | 'hot' | 'figure', string>;
  drawing?: Lines | { letter: string };
  picture?: { file: string; hash: string; way: 'dots' | 'plain'; strength: number; blur: number };
  letters?: { words: Face; titles: Face };
  /** The maker's own CSS. It never leaves their account. */
  css?: string;
  /** The styling that travels with the theme. */
  rules?: Rule[];
};
// Here only the inks of the print are looked at, as the first frame uses them. The rest is checked in full by what puts it on.
const own = record({}, { print: record({ deep: opaque, ink: opaque, hot: opaque, figure: opaque }) }, true) as (v: unknown) => v is Own;
const latest = { ...fields, version: (v: unknown): v is 2 => v === 2, values };
// An app that meets a theme from a later one shows what it knows of it.
const isLatest = record(latest, { pair: themeId, art: isArt, own }, true);
const isLegacy = record(legacy, { pair: themeId });
export type Theme = Checked<typeof isLatest>;
export type LegacyTheme = Checked<typeof isLegacy>;
export type ThemeInput = Theme | LegacyTheme;
export function isTheme(value: unknown): value is ThemeInput {
  return (isLatest(value) || isLegacy(value)) && value.pair !== value.id;
}

export function upgradeTheme(theme: ThemeInput): Theme {
  if (theme.version === 2) return theme;
  const dark = theme.appearance === 'dark';
  function upgrade({ controls, ...rest }: LegacySurface) {
    const { edge, shadow, panelEdge, floatEdge, shade, depth, ...remaining } = controls;
    const layer = (colour: string, y = 0, blur = 0, spread = 1) => ({ colour, x: 0, y, blur, spread });
    return {
      surface: { ...rest, controls: remaining },
      depth: {
        edge: layer(edge),
        shadow: dark ? null : layer(shadow, 1, 2, 0),
        panelEdge: layer(panelEdge),
        floatEdge: layer(floatEdge),
        shade: layer(shade, 2, 6, 0),
        depth: layer(depth, 12, 32, dark ? 0 : -8),
      },
    };
  }
  const frame = upgrade(theme.values.frame),
    page = upgrade(theme.values.page);
  return {
    ...theme,
    version: 2,
    values: {
      ...theme.values,
      frame: frame.surface,
      page: page.surface,
      space: spaceFor('regular'),
      motion: motionPresets.standard,
      depth: { frame: frame.depth, page: page.depth },
    },
  };
}

export function readTheme(value: unknown) {
  return isTheme(value) ? upgradeTheme(value) : null;
}

export type AppearanceChoice<T extends ThemeInput = Theme> = {
  themeId: string;
  mode: 'system' | 'light' | 'dark' | 'mixed';
  density: Density;
  motion?: Motion;
  art?: ArtChoice;
  custom?: T;
};
