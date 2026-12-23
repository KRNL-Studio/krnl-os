import { describe, expect, it } from 'vitest';
import { shipped, light, mixed } from '../src/theme/builtins';
import { artOf, isTheme, rgba, type Theme } from '../src/theme/contract';
import { checkContrast, contrast, type Rgba } from '../src/theme/contrast';
import { hex, lch } from '../src/theme/oklch';
import { reach, tile, underWords, world } from '../src/theme/world';
import { PROJECT_COLOURS } from '../src/shell/projectColour';

const ratio = (a: string, b: string) => contrast(rgba(a) as Rgba, rgba(b) as Rgba);

/** A saved theme nobody shipped: a green frame and a pink page. */
const custom: Theme = {
  ...mixed,
  id: 'garden',
  name: 'Garden',
  values: {
    ...mixed.values,
    frame: { ...mixed.values.frame, surfaces: { ...mixed.values.frame.surfaces, bg: '#0b3b2e' } },
    page: { ...light.values.page, surfaces: { ...light.values.page.surfaces, bg: '#fbe9ef', card: '#fbe9ef', raised: '#fbe9ef' } },
  },
};
const themes = [...shipped.themes, custom];
const modes = ['loud', 'quiet'] as const;
/** The theme with its project colours turned to this. */
const at = (theme: Theme, colours: 'loud' | 'quiet' | 'off'): Theme => ({ ...theme, art: { ...artOf(theme), colours } });

/** The whole wheel in steps, dull to vivid and dark to light, then greys, near-black and near-white. */
const wheel = [
  ...Array.from({ length: 24 }, (_, i) => i * 15).flatMap((h) =>
    [
      [0.3, 0.09],
      [0.5, 0.05],
      [0.55, 0.2],
      [0.72, 0.15],
      [0.9, 0.08],
    ].map(([l, c]) => hex({ l, c, h })),
  ),
  ...['#000000', '#010101', '#1a1a1a', '#6b6b6b', '#808080', '#c9c9c9', '#fefefe', '#ffffff'],
  ...PROJECT_COLOURS,
  '#ea4711',
  '#facc15',
];

// The outlines of quiet lines are decoration. The base themes leave them out of the check too.
const decoration = /\.(line|border|input)\/bg$/;

describe.each(themes.map((t) => [t.name, t] as const))('a project in %s', (_, theme) => {
  const known = new Set(checkContrast(theme).map((f) => f.pair));

  it.each(modes)('reads in every colour, %s', (colours) => {
    const look = at(theme, colours);
    const wrong: string[] = [];
    for (const colour of wheel) {
      const made = world(look, colour).theme;
      if (!isTheme(made)) wrong.push(`${colour}: not a theme`);
      for (const f of checkContrast(made))
        if (!(f.pair.startsWith('page.') && known.has(f.pair)) && !decoration.test(f.pair))
          wrong.push(`${colour}: ${f.pair} ${f.ratio.toFixed(2)} of ${f.minimum}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(modes)('has words, buttons, edges and focus that stand out, %s', (colours) => {
    const look = at(theme, colours);
    const wrong: string[] = [];
    for (const colour of wheel) {
      const { frame, page } = world(look, colour).theme.values;
      const grey = lch(colour)!.c < 0.045;
      const need = (name: string, a: string, b: string, minimum: number) => {
        if (ratio(a, b) < minimum) wrong.push(`${colour}: ${name} ${ratio(a, b).toFixed(2)}`);
      };
      // The ground has a grain, which takes up to a twentieth away.
      need('words on the ground', frame.text.fg, frame.surfaces.bg, 4.74);
      need('quiet words on the ground', frame.text.muted, frame.surfaces.bg, 4.74);
      need('frame button', frame.actions.attention, frame.surfaces.bg, 3);
      need('frame button text', frame.text.inverted, frame.actions.attention, 4.5);
      need('frame edge', frame.controls.border, frame.surfaces.bg, 3);
      if (grey) continue;
      need('sheet button', page.actions.attention, page.surfaces.bg, 3);
      need('sheet button text', page.text.inverted, page.actions.attention, 4.5);
      need('sheet focus', page.controls.focus, page.surfaces.bg, 4.5);
    }
    expect(wrong).toEqual([]);
  });

  it.each(modes)('has a print that can be seen, %s', (colours) => {
    const look = at(theme, colours);
    const wrong: string[] = [];
    for (const colour of wheel) {
      const { print, theme: made } = world(look, colour);
      expect(print.bg).toBe(made.values.frame.surfaces.bg);
      for (const name of ['ink', 'figure'] as const)
        if (ratio(print[name], print.bg) < 1.8) wrong.push(`${colour}: ${name} ${ratio(print[name], print.bg).toFixed(2)}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(modes)('has a band in its own colour alone, with no black and no white, %s', (colours) => {
    const look = at(theme, colours);
    const wrong: string[] = [];
    for (const colour of wheel) {
      const { tints } = world(look, colour);
      for (const name of ['ink', 'figure'] as const) {
        if (ratio(tints[name], tints.bg) < (name === 'ink' ? 1.5 : 1.2)) wrong.push(`${colour}: ${name} ${ratio(tints[name], tints.bg).toFixed(2)}`);
        if (lch(colour)!.c > 0.1 && lch(tints[name])!.c < 0.04) wrong.push(`${colour}: ${name} is grey, ${tints[name]}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(modes)('has a band that words can lie on, %s', (colours) => {
    const look = at(theme, colours);
    const wrong: string[] = [];
    for (const colour of wheel) {
      const made = world(look, colour);
      const { bg, ...tones } = underWords(made);
      const { fg, secondary, muted } = made.theme.values.frame.text;
      for (const word of [fg, secondary, muted])
        for (const tone of Object.values(tones)) if (ratio(word, tone) < 4.5) wrong.push(`${colour}: ${word} on ${tone}`);
      if (ratio(tones.ink, bg) < 1.08) wrong.push(`${colour}: nothing to see`);
    }
    expect(wrong).toEqual([]);
  });

  it('looks like home when project colours are off, and is still told apart by its tile', () => {
    const look = at(theme, 'off');
    const wrong: string[] = [];
    for (const colour of wheel) {
      expect(world(look, colour)).toBe(world(look));
      const ground = theme.values.frame.surfaces.bg;
      const { fill, ink } = tile(colour, ground);
      if (ratio(fill, ground) < 3) wrong.push(`${colour}: tile ${ratio(fill, ground).toFixed(2)}`);
      if (ratio(ink, fill) < 4.5) wrong.push(`${colour}: letter ${ratio(ink, fill).toFixed(2)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('has a print at home', () => {
    const { print, theme: made } = world(theme);
    expect(made).toBe(theme);
    expect(ratio(print.ink, print.bg)).toBeGreaterThanOrEqual(2);
    expect(ratio(print.figure, print.bg)).toBeGreaterThanOrEqual(2);
  });
});

describe('a project’s ground', () => {
  it('is the project’s own colour when that can carry black ink', () => {
    expect(world(mixed, '#ea4711').theme.values.frame.surfaces.bg).toBe('#ea4711');
  });
  it('keeps the hue it was given', () => {
    for (const colour of PROJECT_COLOURS.slice(0, 7)) {
      const from = lch(colour)!.h;
      const to = lch(world(mixed, colour).theme.values.frame.surfaces.bg)!.h;
      expect(Math.abs(((to - from + 540) % 360) - 180)).toBeLessThan(6);
    }
  });
  it('stays near the theme’s own when quiet', () => {
    for (const theme of themes)
      for (const colour of wheel) {
        const own = lch(theme.values.frame.surfaces.bg)!.l;
        const made = lch(world(at(theme, 'quiet'), colour).theme.values.frame.surfaces.bg)!.l;
        expect(Math.abs(own - made)).toBeLessThan(0.12);
      }
  });
  it('ignores a colour it cannot read', () => {
    expect(world(mixed, 'tomato').theme).toBe(mixed);
    expect(world(mixed, null).theme).toBe(mixed);
  });
});

describe('reach', () => {
  it('leaves a colour that already reads alone, and moves one that does not', () => {
    expect(reach('#ffffff', ['#000000'], 4.5)).toBe('#ffffff');
    expect(ratio(reach('#777777', ['#808080'], 4.5), '#808080')).toBeGreaterThanOrEqual(4.5);
  });
});
