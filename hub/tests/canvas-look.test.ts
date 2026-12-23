import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import baseline from './fixtures/theme-e6dfcd5c.json';
import { light, dark } from '../src/theme/builtins';
import { variables } from '../src/theme/variables';

// The board frame has its own stylesheet. Keep its existing palette pinned to
// the pre-reskin contract until the canvas moves to the new surfaces.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const canvas = read('../public/canvas/style.css');

function block(css: string, selector: string): string {
  const open = css.match(new RegExp(`(^|\\n)${selector.replace(/[.:]/g, '\\$&')}\\s*\\{`));
  if (!open || open.index === undefined) throw new Error(`no ${selector} block`);
  let depth = 1;
  let i = open.index + open[0].length;
  const start = i;
  while (depth > 0) {
    const c = css[i++];
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return css.slice(start, i - 1);
}

const declarations = (text: string): Record<string, string> =>
  Object.fromEntries([...text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

const appTokens = { light: variables(light), dark: variables(dark) };

/** A token's value with every var() it names filled in from the same theme. */
function resolve(tokens: Record<string, string>, value: string): string {
  return value
    .replace(/var\((--[\w-]+)\)/g, (_, name: string) => {
      if (tokens[name] === undefined) throw new Error(`${name} is not defined in the resolved app theme`);
      return resolve(tokens, tokens[name]);
    })
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// The canvas's own tokens: note colours made from the app's, and its dot grid and timings.
const canvasOnly = (name: string) => /^--(note-|dot$|ease$|t-)/.test(name);

const copies = {
  light: declarations(block(canvas, ':root')),
  dark: declarations(block(canvas, ':root.dark')),
};

describe('the board canvas keeps its original palette', () => {
  for (const theme of ['light', 'dark'] as const) {
    const mirrored = Object.entries(copies[theme]).filter(([name]) => !canvasOnly(name));

    it(`copies a meaningful set in ${theme}`, () => {
      expect(mirrored.length).toBeGreaterThan(theme === 'light' ? 20 : 15);
    });

    for (const [name, value] of mirrored) {
      it(`${name} matches the pre-reskin theme in ${theme}`, () => {
        expect(appTokens[theme][name], `${name} is not an app token`).toBeDefined();
        const original: Record<string, string> = baseline[theme];
        expect(resolve(copies[theme], value)).toBe(resolve(original, original[name]));
      });
    }
  }

  it('makes every note colour from an app token', () => {
    const notes = Object.entries(copies.light).filter(([name]) => name.startsWith('--note-'));
    expect(notes.map(([name]) => name).sort()).toEqual(
      ['--note-blue', '--note-green', '--note-grey', '--note-pink', '--note-white', '--note-yellow'],
    );
    for (const [, value] of notes) expect(value).toMatch(/^var\(--[\w-]+\)$/);
  });
});
