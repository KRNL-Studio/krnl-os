import { ink, type Ink, type Palette } from '@/print';

/* The six themes. landing.css has the same colours for the page itself, and a test compares the two. */

export type ThemeName = 'mixed' | 'paper' | 'ink' | 'cobalt' | 'moss' | 'rose';

type Theme = {
  label: string;
  /** The app's frame and its sheet, and the ink. They are also the swatch on the button. */
  frame: string;
  sheet: string;
  print: string;
  night: string;
  deep: string;
  hot: string;
  /** The other two people's inks. */
  two: string;
  three: string;
};

const PAPER = '#f3f1e8';
const CHALK = '#f4f3ec';
const ORANGE = {
  print: '#ea4711',
  night: '#121210',
  deep: '#5b1b06',
  hot: '#ff6b2c',
  two: '#4763c9',
  three: '#2c9c7c',
};

export const THEMES: Record<ThemeName, Theme> = {
  mixed: { label: 'Mixed', frame: '#1c1c19', sheet: PAPER, ...ORANGE },
  paper: { label: 'Paper', frame: '#e6e3d8', sheet: PAPER, ...ORANGE },
  ink: { label: 'Ink', frame: '#1c1c19', sheet: '#262622', ...ORANGE },
  cobalt: {
    label: 'Cobalt',
    frame: '#151b30',
    sheet: '#eef0f7',
    print: '#3f63f2',
    night: '#0b0f1e',
    deep: '#14205c',
    hot: '#7f9bff',
    two: '#e8633a',
    three: '#2c9c7c',
  },
  moss: {
    label: 'Moss',
    frame: '#15211a',
    sheet: '#eef2e8',
    print: '#1f9d63',
    night: '#0c1410',
    deep: '#0b3d25',
    hot: '#5fd79a',
    two: '#e8633a',
    three: '#4763c9',
  },
  rose: {
    label: 'Rose',
    frame: '#26151d',
    sheet: '#f9eff1',
    print: '#ee3d72',
    night: '#190d13',
    deep: '#5e1230',
    hot: '#ff86a8',
    two: '#4763c9',
    three: '#2c9c7c',
  },
};

export const THEME_NAMES = Object.keys(THEMES) as ThemeName[];

/** Everything the page prints with. */
export type Inks = Palette & { two: Ink; three: Ink };

export function inksOf(name: ThemeName): Inks {
  const t = THEMES[name];
  return {
    bg: ink(t.night),
    deep: ink(t.deep),
    ink: ink(t.print),
    hot: ink(t.hot),
    chalk: ink(CHALK),
    // The Ink theme's app is dark, but the page's own sheets stay paper.
    paper: ink(name === 'ink' ? PAPER : t.sheet),
    two: ink(t.two),
    three: ink(t.three),
  };
}

/** What Today is printed with inside the app panel: the app's own frame is the ground, and a light frame has dark ridges. */
export function panelInksOf(name: ThemeName): Inks {
  const inks = { ...inksOf(name), bg: ink(THEMES[name].frame) };
  if (name !== 'paper') return inks;
  return { ...inks, deep: ink('#c9c4b4'), ink: ink('#161614'), hot: ink('#161614'), chalk: inks.ink };
}
