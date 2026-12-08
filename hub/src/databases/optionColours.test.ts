import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { OPTION_COLOURS, TONE_TOKENS, optionColours } from './presentation';
import { optionTone } from './optionTone';

const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
/** The custom properties a block of src/index.css sets: `:root` (light) or `.dark`. */
function declared(selector: ':root' | '.dark') {
  const start = css.indexOf(`\n${selector} {`);
  const body = css.slice(start, css.indexOf('\n}', start));
  return new Set([...body.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]));
}

test('every option colour paints with tokens that have a light and a dark value', () => {
  const light = declared(':root');
  const dark = declared('.dark');
  for (const swatch of OPTION_COLOURS) {
    const { fill, ink } = optionColours(swatch.hex);
    for (const token of [fill, ink]) {
      expect(token).toMatch(/^var\(--[a-z0-9-]+\)$/);
      const name = token.slice(4, -1);
      expect(light.has(name), `${swatch.name}: ${name} in :root`).toBe(true);
      expect(dark.has(name), `${swatch.name}: ${name} in .dark`).toBe(true);
    }
    expect(TONE_TOKENS[swatch.tone]).toBeDefined();
  }
});

test('a swatch colour gives the same tone on a board as on the table canvas', () => {
  for (const swatch of OPTION_COLOURS) expect(optionTone(swatch.hex)).toBe(swatch.tone);
  expect(optionTone('#5B3FD6')).toBe('review');
  // Colours from before the swatches keep the nearest Badge tone.
  expect(optionTone('#eab308')).toBe('progress');
  expect(optionColours('nonsense')).toEqual(optionColours('#6e6878'));
});
