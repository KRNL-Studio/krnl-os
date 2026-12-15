// A `<dl>` holds only its terms and values: `dt`, `dd`, or a `div` round a pair (or a component that draws one). The
// issue page's properties list also held its "Updated" line and the GitHub section, and axe failed the page
// (definition-list, the verify skill's accessibility journey, journeys/a11y.mjs).
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsx(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );
}

const ALLOWED = new Set(['dt', 'dd', 'div', 'template', 'script']);

/** The elements written straight inside a `<dl>` that a `<dl>` may not hold, as `line: tag`. */
function strays(text: string): string[] {
  const sf = ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const tag = (n: ts.JsxChild) =>
    ts.isJsxElement(n)
      ? n.openingElement.tagName.getText()
      : ts.isJsxSelfClosingElement(n)
        ? n.tagName.getText()
        : null;
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n) && n.openingElement.tagName.getText() === 'dl') {
      for (const child of n.children) {
        const name = tag(child);
        // A component (capitalised) is checked where it is written.
        if (name && /^[a-z]/.test(name) && !ALLOWED.has(name))
          found.push(`${sf.getLineAndCharacterOfPosition(child.getStart()).line + 1}: ${name}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

test('the scan finds a paragraph in a list of terms', () => {
  expect(strays('<dl><Property label="Status">x</Property><p>Updated now</p></dl>')).toEqual(['1: p']);
  expect(strays('<dl><div><dt>Status</dt><dd>Todo</dd></div></dl>')).toEqual([]);
});

test('no <dl> holds anything but its terms and values', () => {
  const found = tsx(src)
    .filter((file) => !file.includes('/pages/landing/'))
    .flatMap((file) => strays(readFileSync(file, 'utf8')).map((s) => `${relative(src, file)}:${s}`));
  expect(found).toEqual([]);
});
