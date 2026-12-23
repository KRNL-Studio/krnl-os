// A rule that asks a list, or what a list stands in, what it has inside with :has() makes the browser work out the styles of all of
// it again each time a row comes or goes. In the Inbox that was over 1,000 elements for each turn of the wheel, and a slow computer
// scrolled at 7 frames a second. The list says such a thing itself, with an attribute (list-row.tsx).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss, { type Rule } from 'postcss';
import { expect, test } from 'vitest';

const src = join(import.meta.dirname, '../src');
/** The selectors that ask a list, its index or its scroller about what is inside it. */
function asks(css: string): string[] {
  const found: string[] = [];
  postcss.parse(css).walkRules((rule: Rule) => {
    for (const s of rule.selectors)
      if (
        /(?:\[data-slot=['"]?list['"]?\]|\.shell-index|\.index-scroll|\.inbox-lines?|\.inbox-list)(?![\w-])[^\s>+~]*:has\(/.test(
          s,
        )
      )
        found.push(s);
  });
  return found;
}

test('no rule asks a list what is inside it', () => {
  const sheets = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css'));
  expect(sheets.length).toBeGreaterThan(20);
  expect(sheets.map((f) => [f, asks(readFileSync(join(src, f), 'utf8'))]).filter(([, found]) => found.length)).toEqual(
    [],
  );
});

test('the check sees a list by any of its names, and leaves a row and a head alone', () => {
  expect(
    asks(".shell-index:has(.a) .b { top: 0 } .x { & [data-slot='list']:has([data-waiting]) .y { top: 0 } }"),
  ).toHaveLength(2);
  expect(
    asks(
      ".shell-index .index-head:has(> .a) { top: 0 } [data-slot='list-row']:has(.b) { top: 0 } main:has(> .shell-index) { top: 0 }",
    ),
  ).toEqual([]);
});
