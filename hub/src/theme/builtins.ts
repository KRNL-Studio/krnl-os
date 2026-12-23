import { motionPresets, quietArt, spaceFor, type Art, type Surface, type Theme } from './contract';
import { workDensity } from './density';
import { blend } from './oklch';

const { shape, type } = workDensity;

const lightData = {
  category1: '#e0f1f3',
  category1Ink: '#0b6f7f',
  category2: '#fbeadb',
  category2Ink: '#9c4a0b',
  category3: '#fae6ee',
  category3Ink: '#a52a5e',
  communication: '#4f7fc0',
  work: '#b8596f',
  knowledge: '#3f8f72',
  planning: '#b0862a',
  series1: '#d4420e',
  series2: '#4f7fc0',
  series3: '#3f8f72',
  series4: '#c9a03a',
  series5: '#b8596f',
  identityLightness: 0.6,
  identityChroma: 0.1,
  initialLightness: 0.5,
  tintLightness: 0.955,
  tintChroma: 0.035,
};
const darkData = {
  category1: '#12292d',
  category1Ink: '#7fcbd6',
  category2: '#352015',
  category2Ink: '#f2ae7c',
  category3: '#351825',
  category3Ink: '#f095bb',
  communication: '#7ea6dc',
  work: '#d98a9c',
  knowledge: '#74bea0',
  planning: '#d6b264',
  series1: '#ff7d4a',
  series2: '#7ea6dc',
  series3: '#74bea0',
  series4: '#d6b264',
  series5: '#d98a9c',
  identityLightness: 0.74,
  identityChroma: 0.08,
  initialLightness: 0.82,
  tintLightness: 0.29,
  tintChroma: 0.03,
};

// The hub keeps its data colours for project marks, charts and database options.
// Surfaces take their text, controls and feedback from KRNL UI.
type Palette = {
  bg: string;
  key?: string;
  fg: string;
  secondary: string;
  muted: string;
  line: string;
  border: string;
  soft: string;
  hover: string;
  pressed: string;
  focus: string;
  danger: string;
  positive: string;
  /** Filled buttons, and the print at home. */
  action?: string;
  data?: Partial<Surface['data']>;
  /** No grain on its ground. */
  bare?: boolean;
};
/** KRNL's orange. */
export const orange = '#ea4711';
const clear = 'rgb(0 0 0 / 0)';
export function surface(p: Palette, dark: boolean): Surface {
  const agent = dark ? '#b5bef5' : '#46528a';
  return {
    surfaces: {
      bg: p.bg,
      card: p.bg,
      raised: p.bg,
      floating: p.key ?? p.bg,
      soft: p.soft,
      highlight: p.pressed,
      overlay: 'rgb(14 14 13 / 0.55)',
      texture: p.muted,
      textureAccent: p.secondary,
      textureOpacity: p.bare ? 0 : 0.1,
      textureQuiet: p.bare ? 0 : 0.08,
      textureStrong: p.bare ? 0 : 0.12,
      grain: p.bare ? 0 : 0.05,
    },
    text: {
      fg: p.fg,
      secondary: p.secondary,
      muted: p.muted,
      faint: p.muted,
      inverted: '#161614',
      selection: p.pressed,
    },
    controls: {
      line: p.line,
      border: p.border,
      input: p.border,
      focus: p.focus,
      hover: p.hover,
      selected: p.soft,
      pressed: p.pressed,
      outline: p.border,
      divider: p.line,
      subtle: p.soft,
      wash: p.hover,
    },
    actions: {
      strong: p.fg,
      brand: p.action ?? orange,
      accent: p.fg,
      accentHover: p.secondary,
      accentInk: p.fg,
      accentSoft: p.soft,
      accentTint: p.pressed,
      attention: p.action ?? orange,
      glow: clear,
    },
    feedback: {
      danger: dark ? '#412b28' : '#f7e6df',
      dangerInk: p.danger,
      positive: dark ? '#213831' : '#e2ede6',
      positiveInk: p.positive,
      warning: p.soft,
      warningInk: p.fg,
      info: dark ? '#213831' : '#e2ede6',
      infoInk: p.positive,
      review: dark ? '#303047' : '#e7e8f4',
      reviewInk: agent,
    },
    data: { ...(dark ? darkData : lightData), ...p.data, agent, system: p.positive },
  };
}

// A palette with its own floating ground shows its edge there. The others cast a shadow.
export function depth(s: Surface, dark: boolean): Theme['values']['depth']['page'] {
  const flat = s.surfaces.floating !== s.surfaces.bg;
  const line = s.controls.line;
  const layer = (colour: string, y = 0, blur = 0, spread = 0) => ({ x: 0, y, blur, spread, colour });
  return {
    edge: layer(line, 0, 0, 1),
    shadow: null,
    panelEdge: layer(clear, 0, 0, 1),
    floatEdge: layer(line, 0, 0, 1),
    shade: layer(flat ? clear : dark ? 'rgb(0 0 0 / 0.3)' : 'rgb(28 28 27 / 0.05)', 2, 6),
    depth: layer(flat ? clear : dark ? 'rgb(0 0 0 / 0.45)' : 'rgb(28 28 27 / 0.16)', 12, 32, dark ? 0 : -8),
  };
}
const space = spaceFor('regular');
const motion = motionPresets.standard;

const paper = surface(
  {
    bg: '#f6f4eb',
    fg: '#161614',
    secondary: '#56564f',
    muted: '#5d5c54',
    line: '#dcd9cc',
    border: '#74746b',
    soft: '#e9e6d9',
    hover: '#efecdf',
    pressed: '#dfdccf',
    focus: '#a9460b',
    danger: '#a02d25',
    positive: '#116354',
  },
  false,
);
const graphite = surface(
  {
    bg: '#121210',
    key: '#1f1f1c',
    fg: '#f4f3ec',
    secondary: '#cfcec6',
    muted: '#a5a398',
    line: '#33332e',
    border: '#85857b',
    soft: '#242421',
    hover: '#242421',
    pressed: '#383835',
    focus: '#ff6b2c',
    danger: '#ff9d94',
    positive: '#7cd8ba',
  },
  true,
);
const fog = surface(
  {
    bg: '#dedacb',
    key: '#fbfaf4',
    fg: '#161614',
    secondary: '#50504a',
    muted: '#54544c',
    line: '#c6c2b3',
    border: '#6b6b62',
    soft: '#d6d2c2',
    hover: '#d6d2c2',
    pressed: '#cfcbbc',
    focus: '#963406',
    danger: '#942720',
    positive: '#0e5749',
    // Fog is a deeper ground than paper, so its database inks go a step darker.
    data: { category1Ink: '#095c6a', category2Ink: '#864009', category3Ink: '#982654' },
  },
  false,
);
// Only used for the secondary action below the project tiles.
export const graphiteAdd = '#66665e';
export const attentionLift = '#fffefa';
const white = surface(
  {
    bg: '#fbfaf4',
    fg: '#161614',
    secondary: '#56564f',
    muted: '#606058',
    line: '#e2dfd2',
    border: '#74746b',
    soft: '#edeadf',
    hover: '#f2efe5',
    pressed: '#e1decf',
    focus: '#a83c0b',
    danger: '#a02d25',
    positive: '#116354',
  },
  false,
);
const night = surface(
  {
    bg: '#121210',
    key: '#1f1f1c',
    fg: '#f4f3ec',
    secondary: '#cfcec6',
    muted: '#a5a398',
    line: '#33332e',
    border: '#85857b',
    soft: '#242421',
    hover: '#242421',
    pressed: '#383835',
    focus: '#ff6b2c',
    danger: '#ff9d94',
    positive: '#7cd8ba',
  },
  true,
);
const carbon = surface(
  {
    bg: '#1d1d1a',
    key: '#272724',
    fg: '#f4f3ec',
    secondary: '#cfcec6',
    muted: '#a5a398',
    line: '#33332e',
    border: '#85857b',
    soft: '#2a2a26',
    hover: '#2a2a26',
    pressed: '#393934',
    focus: '#ff6b2c',
    danger: '#ff9d94',
    positive: '#7cd8ba',
  },
  true,
);
/* The coloured themes: a tinted night round a sheet of the same tint, with one ink of its own. */
const chalk = '#f4f3ec';
const tinted = (bg: string, action: string, focus: string) =>
  surface(
    {
      bg,
      key: blend(bg, chalk, 0.07),
      fg: chalk,
      secondary: blend(chalk, bg, 0.16),
      muted: blend(chalk, bg, 0.32),
      line: blend(bg, chalk, 0.14),
      border: blend(bg, chalk, 0.5),
      soft: blend(bg, chalk, 0.08),
      hover: blend(bg, chalk, 0.08),
      pressed: blend(bg, chalk, 0.16),
      focus,
      danger: '#ff9d94',
      positive: '#7cd8ba',
      action,
    },
    true,
  );
type Sheet = Pick<Palette, 'bg' | 'fg' | 'muted' | 'line' | 'soft' | 'action' | 'focus'>;
const stained = (sheet: Sheet) =>
  surface(
    {
      ...sheet,
      secondary: blend(sheet.muted, sheet.fg, 0.2),
      border: blend(sheet.bg, sheet.fg, 0.56),
      hover: blend(sheet.bg, sheet.soft, 0.6),
      pressed: blend(sheet.soft, sheet.fg, 0.06),
      danger: '#96271f',
      positive: '#0f5c4e',
      data: { category1Ink: '#0a6675', category2Ink: '#94460a' },
    },
    false,
  );
function coloured(id: string, name: string, frame: Surface, page: Surface): Theme {
  return {
    version: 2,
    id,
    name,
    appearance: 'light',
    art: quietArt,
    values: { shape, type, space, motion, page, frame, depth: { frame: depth(frame, true), page: depth(page, false) } },
  };
}
const cobalt = coloured(
  'cobalt',
  'Cobalt',
  tinted('#0b0f1e', '#5b7cf7', '#7f9bff'),
  stained({ bg: '#eef0f7', fg: '#10142a', muted: '#535a73', line: '#d3d8e7', soft: '#e0e4f0', action: '#5b7cf7', focus: '#3353dd' }),
);
const moss = coloured(
  'moss',
  'Moss',
  tinted('#0c1410', '#1f9d63', '#5fd79a'),
  stained({ bg: '#eef2e8', fg: '#0f1812', muted: '#4f6155', line: '#d3dccc', soft: '#e0e7d8', action: '#1f9d63', focus: '#14734a' }),
);
const rose = coloured(
  'rose',
  'Rose',
  tinted('#190d13', '#ee3d72', '#ff86a8'),
  stained({ bg: '#f9eff1', fg: '#241219', muted: '#6e5159', line: '#ecd8dd', soft: '#f2e2e6', action: '#ee3d72', focus: '#be1d4e' }),
);
export const mixed: Theme = {
  version: 2,
  id: 'mixed',
  name: 'Mixed',
  appearance: 'light',
  art: quietArt,
  values: {
    shape,
    type,
    space,
    motion,
    page: paper,
    frame: graphite,
    depth: { frame: depth(graphite, true), page: depth(paper, false) },
  },
};
export const light: Theme = {
  version: 2,
  id: 'light',
  name: 'Light',
  appearance: 'light',
  art: quietArt,
  pair: 'dark',
  values: {
    shape,
    type,
    space,
    motion,
    page: white,
    frame: fog,
    depth: { frame: depth(fog, false), page: depth(white, false) },
  },
};
export const dark: Theme = {
  version: 2,
  id: 'dark',
  name: 'Dark',
  appearance: 'dark',
  art: quietArt,
  pair: 'light',
  values: {
    shape,
    type,
    space,
    motion,
    page: carbon,
    frame: night,
    depth: { frame: depth(night, true), page: depth(carbon, true) },
  },
};
/* Plain: no print, no worlds and no tint. Quiet greys, one ink, and orange only where something waits. */
const noArt: Art = { print: 'off', colours: 'off', drawing: 'krnl' };
const plainGround = surface(
  {
    bare: true,
    bg: '#f3f3f2',
    key: '#ffffff',
    fg: '#1b1b1a',
    secondary: '#4c4c4a',
    muted: '#5e5e5b',
    line: '#dededb',
    border: '#73736f',
    soft: '#e7e7e5',
    hover: '#ebebe9',
    pressed: '#dcdcd9',
    focus: '#a83c0b',
    danger: '#a02d25',
    positive: '#116354',
  },
  false,
);
const plainPaper = surface(
  {
    bare: true,
    bg: '#ffffff',
    fg: '#1b1b1a',
    secondary: '#4c4c4a',
    muted: '#63635f',
    line: '#e6e6e4',
    border: '#767672',
    soft: '#f0f0ee',
    hover: '#f5f5f4',
    pressed: '#e6e6e3',
    focus: '#a83c0b',
    danger: '#a02d25',
    positive: '#116354',
  },
  false,
);
const plainDusk = (bg: string, key: string, soft: string, pressed: string, line: string) =>
  surface(
    {
      bare: true,
      bg,
      key,
      fg: '#f1f1ef',
      secondary: '#cbcbc8',
      muted: '#a3a39f',
      line,
      border: '#84847f',
      soft,
      hover: soft,
      pressed,
      focus: '#ff6b2c',
      danger: '#ff9d94',
      positive: '#7cd8ba',
    },
    true,
  );
const plainNight = plainDusk('#131313', '#202020', '#222221', '#30302f', '#2c2c2b');
const plainSheet = plainDusk('#1a1a1a', '#242424', '#272726', '#353534', '#30302f');
const plain: Theme = {
  version: 2,
  id: 'plain',
  name: 'Plain',
  appearance: 'light',
  pair: 'plain-dark',
  art: noArt,
  values: {
    shape,
    type,
    space,
    motion,
    page: plainPaper,
    frame: plainGround,
    depth: { frame: depth(plainGround, false), page: depth(plainPaper, false) },
  },
};
const plainDark: Theme = {
  version: 2,
  id: 'plain-dark',
  name: 'Plain dark',
  appearance: 'dark',
  pair: 'plain',
  art: noArt,
  values: {
    shape,
    type,
    space,
    motion,
    page: plainSheet,
    frame: plainNight,
    depth: { frame: depth(plainNight, true), page: depth(plainSheet, true) },
  },
};
export type Registry = {
  themes: readonly Theme[];
  system: { light: string; dark: string };
  defaultChoice: string;
};

export const shipped: Registry = {
  themes: [mixed, light, dark, cobalt, moss, rose, plain, plainDark],
  system: { light: light.id, dark: dark.id },
  defaultChoice: mixed.id,
};
