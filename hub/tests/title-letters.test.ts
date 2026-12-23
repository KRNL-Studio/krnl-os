// A theme can set titles in letters of their own (--font-heading). A page that writes its title in --font-sans stays behind in the
// app's letters: Docs, Chat, About me and Decisions each came in that way.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss, { type Rule } from 'postcss';
import { expect, test } from 'vitest';

const src = join(import.meta.dirname, '../src');
const TITLE = /(?:^|[\s>&])h1$|#doc-title$|\.cover-name$|\.chat-name$/;

/** Titles that are set in the letters of the words. */
function behind(css: string): string[] {
  const found: string[] = [];
  postcss.parse(css).walkRules((rule: Rule) => {
    if (!rule.selectors.some((s) => TITLE.test(s.trim()))) return;
    rule.each((node) => void (node.type === 'decl' && /^font(?:-family)?$/.test(node.prop) && node.value.includes('--font-sans') && found.push(rule.selector)));
  });
  return found;
}

test('every page’s title is in the letters a theme has for titles', () => {
  const sheets = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css') && !f.replaceAll('\\', '/').startsWith('pages/landing/'));
  expect(sheets.length).toBeGreaterThan(20);
  expect(sheets.map((f) => [f, behind(readFileSync(join(src, f), 'utf8'))]).filter(([, titles]) => titles.length)).toEqual([]);
});

test('the check sees a title inside another rule, and leaves words alone', () => {
  expect(behind('.page { & h1 { font: 500 1em/1 var(--font-sans); } } .a > .chat-name { font-family: var(--font-sans) }')).toEqual(['& h1', '.a > .chat-name']);
  expect(behind('h1 { font-family: var(--font-heading) } .words { font: 400 1em/1 var(--font-sans) }')).toEqual([]);
});
