import { describe, expect, it } from 'vitest';
import { shipped } from '../src/theme/builtins';
import { blend } from '../src/theme/oklch';
import { ratio } from '../src/theme/world';
import { endsOf, strengthUnder } from '../src/world/backdrop';

const pixels = (...colours: [number, number, number][]) => colours.flatMap((colour) => [...colour, 255]);

describe('a picture under words', () => {
  it('is as strong as they allow, whatever is in it', () => {
    const loud = endsOf(pixels([255, 255, 255], [0, 0, 0], [255, 0, 0], [12, 200, 90]));
    expect(loud).toEqual({ dark: '#000000', light: '#ffffff' });
    for (const { values } of shipped.themes) {
      const { surfaces, text } = values.page;
      const words = [text.fg, text.secondary, text.muted].filter((ink) => /^#[0-9a-f]{6}$/i.test(ink));
      const part = strengthUnder(loud, surfaces.bg, words);
      expect(part).toBeLessThanOrEqual(0.5);
      for (const end of [loud.dark, loud.light])
        // The side of the ground that the words are on is the one that counts: the other sets them further apart.
        for (const ink of words) expect(ratio(ink, blend(surfaces.bg, end, part))).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('is stronger the quieter it is', () => {
    const quiet = endsOf(pixels([40, 42, 48], [30, 30, 36]));
    expect(quiet).toEqual({ dark: '#1e1e24', light: '#282a30' });
    const words = ['#c8c8c8'];
    expect(strengthUnder(quiet, '#101010', words)).toBe(0.5);
    expect(strengthUnder(endsOf(pixels([255, 255, 255])), '#101010', words)).toBeLessThan(0.4);
  });
  it('is not there when no part of it leaves the words readable', () => {
    expect(strengthUnder(endsOf(pixels([255, 255, 255])), '#777777', ['#808080'])).toBe(0);
  });
});
