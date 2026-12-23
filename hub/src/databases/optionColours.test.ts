import { light, dark } from '../theme/builtins';
import { variables } from '../theme/variables';
import { expect, test } from 'vitest';
import { OPTION_COLOURS, TONE_TOKENS, optionColours } from './presentation';
import { optionTone } from './optionTone';

test('every option colour paints with tokens that have a light and a dark value', () => {
  const palettes = [light, dark].map((theme) => variables(theme));
  for (const swatch of OPTION_COLOURS) {
    const { fill, ink } = optionColours(swatch.hex);
    for (const token of [fill, ink]) {
      expect(token).toMatch(/^var\(--[a-z0-9-]+\)$/);
      const name = token.slice(4, -1);
      for (const palette of palettes) expect(palette[name], `${swatch.name}: ${name}`).toBeDefined();
    }
    expect(TONE_TOKENS[swatch.tone]).toBeDefined();
  }
});

test('a swatch colour gives the same tone on a board as on the table canvas', () => {
  for (const swatch of OPTION_COLOURS) expect(optionTone(swatch.hex)).toBe(swatch.tone);
  expect(optionTone('#5B3FD6')).toBe('review');
  // The core also takes these two names, which the editor calls Violet and Amber: they painted gray.
  expect(optionTone('purple')).toBe('review');
  expect(optionTone('yellow')).toBe('progress');
  // Colours from before the swatches keep the nearest Badge tone.
  expect(optionTone('#eab308')).toBe('progress');
  expect(optionColours('nonsense')).toEqual(optionColours('#6e6878'));
});
