// Font sizes in the app's CSS come from the type scale in src/index.css, as class names do (atlas/type-scale).
// KOB-166 found the database and editor stylesheets setting 12.5, 14, 22, 24, 26 and 32 px by hand, so a table
// cell, a row title and a page heading each had a size no other screen used.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  );
}

/** A size that is a step of the scale, or follows its parent. */
const SCALED = /^(?:var\(--text-[\w-]+\)|\d*\.?\d+(?:em|%)|inherit)$/;
/** A length in a font shorthand: `600 11px/16px`. */
const LENGTH = /\d(?:px|rem|pt)\b/;

/** Every font-size and font shorthand in a stylesheet, with its line, selector and value. */
function fontSizes(css: string) {
  const out: { line: number; selector: string; value: string }[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const re = /(?:^|[;{\s])(font-size|font)\s*:\s*([^;}]+)/g;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    const open = text.lastIndexOf('{', at);
    const close = text.lastIndexOf('}', open);
    const selector = text.slice(close + 1, open).trim().replace(/\s+/g, ' ');
    const value = m[2].replace(/!important/, '').trim();
    const off = m[1] === 'font-size' ? !SCALED.test(value) : LENGTH.test(value);
    if (off) out.push({ line: text.slice(0, at).split('\n').length, selector, value });
  }
  return out;
}

/**
 * Sizes allowed off the scale, each with its reason. The landing page is its own look with its own display sizes.
 * iOS zooms into any field set under 16 px when it takes focus, so on a phone every field is 16 px.
 */
const allowed: { file: string; selector?: RegExp; value?: string; why: string }[] = [
  { file: 'pages/landing/landing.css', why: 'the public landing page keeps its own look' },
  { file: 'mobile.css', selector: /input:not\(\[type='checkbox'\], \[type='radio'\]\), textarea/, value: '16px', why: 'iOS zooms into a field under 16 px' },
];

describe('CSS font sizes are on the type scale', () => {
  it('finds the sizes it is meant to refuse', () => {
    const found = fontSizes(`.a { font-size: 12.5px; } .b { font-size: var(--text-sm); } .c { font: 600 11px/16px var(--font-sans); }
      .d { font-size: 0.875rem !important; } .e { font-size: 0.9em; } /* font-size: 40px */ .f { font: inherit; }`);
    expect(found.map((f) => f.value)).toEqual(['12.5px', '600 11px/16px var(--font-sans)', '0.875rem']);
    expect(found[0].selector).toBe('.a');
  });

  for (const file of cssFiles(src)) {
    const name = relative(src, file);
    it(name, () => {
      const off = fontSizes(readFileSync(file, 'utf8')).filter(
        (f) => !allowed.some((a) => a.file === name && (!a.selector || a.selector.test(f.selector)) && (!a.value || a.value === f.value)),
      );
      expect(off.map((f) => `${name}:${f.line} ${f.selector} { ${f.value} }`), 'use var(--text-2xs) to var(--text-2xl), em, % or inherit').toEqual([]);
    });
  }
});
