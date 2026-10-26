import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * The board canvas is its own page in a frame, so it cannot read the app's stylesheet. It keeps a copy of
 * the app's tokens in public/canvas/style.css (KOB-112). This fails when a copy no longer matches
 * src/index.css, so a board keeps looking like the rest of KRNL OS when a token changes.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/index.css');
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

const appTokens = {
  light: { ...declarations(block(app, '@theme inline')), ...declarations(block(app, ':root')) },
  dark: {
    ...declarations(block(app, '@theme inline')),
    ...declarations(block(app, ':root')),
    ...declarations(block(app, '.dark')),
  },
};

/** A token's value with every var() it names filled in from the same theme. */
function resolve(tokens: Record<string, string>, value: string): string {
  return value
    .replace(/var\((--[\w-]+)\)/g, (_, name: string) => {
      if (tokens[name] === undefined) throw new Error(`${name} is not defined in src/index.css`);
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

describe('the board canvas wears the app tokens', () => {
  for (const theme of ['light', 'dark'] as const) {
    const mirrored = Object.entries(copies[theme]).filter(([name]) => !canvasOnly(name));

    it(`copies a meaningful set in ${theme}`, () => {
      expect(mirrored.length).toBeGreaterThan(theme === 'light' ? 20 : 15);
    });

    for (const [name, value] of mirrored) {
      it(`${name} matches src/index.css in ${theme}`, () => {
        expect(appTokens[theme][name], `${name} is not an app token`).toBeDefined();
        expect(resolve(copies[theme], value)).toBe(resolve(appTokens[theme], appTokens[theme][name]));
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
