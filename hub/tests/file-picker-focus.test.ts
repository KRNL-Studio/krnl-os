// File pickers are a label around a visually hidden input (Choose export ZIP, import dialogs, a database's file cell).
// The input takes the focus, but sr-only clips it to one pixel, so the keyboard ring never showed. The label draws it.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;
const css = readFileSync(join(src, 'index.css'), 'utf8');

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsxFiles(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );
}

describe('a hidden file input shows the keyboard ring on its label', () => {
  test('the stylesheet draws the ring on a label holding a focused sr-only input, for the keyboard only', () => {
    const rule = css.match(
      /:root:not\(\[data-input-modality='pointer'\]\) label:has\(input\.sr-only:focus-visible\)\s*\{([^}]*)\}/,
    );
    expect(rule, 'the label rule is missing from src/index.css').not.toBeNull();
    expect(rule![1]).toContain('outline: 2px solid var(--ring)');
    expect(rule![1]).toContain('outline-offset: 2px');
  });

  test('every sr-only file input sits inside a label, so the rule reaches it', () => {
    const loose: string[] = [];
    for (const file of tsxFiles(src)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/<(Input|input)\b[^>]*type="file"[^>]*>/gs)) {
        if (!/sr-only/.test(m[0])) continue;
        const before = text.slice(0, m.index);
        const open = before.lastIndexOf('<label');
        const close = before.lastIndexOf('</label>');
        if (open === -1 || close > open) loose.push(file.slice(src.length));
      }
    }
    expect(loose).toEqual([]);
  });
});
