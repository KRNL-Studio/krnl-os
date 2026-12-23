// A page's style sheet arrives while another page is open. Six of them set their own sizes on the root, and a new value
// there is a new style for every element: the open page was styled again for each, up to 166 ms on a slow computer, and
// one that landed as the Inbox opened held it up. A page's sizes belong on the page.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss, { type Rule } from 'postcss';
import { expect, test } from 'vitest';

const src = join(import.meta.dirname, '../src');
/** These come with the shell, before there is a page to style again. The landing page is on its own. */
const FIRST = [
  ...[...readFileSync(join(src, 'main.tsx'), 'utf8').matchAll(/import '\.\/(.+\.css)'/g)].map((m) => m[1]),
  'shell/front-door.css',
  'shell/project-cover.css',
];

/** What a style sheet sets on the root itself. */
function onTheRoot(css: string): string[] {
  const found: string[] = [];
  postcss.parse(css).walkRules((rule: Rule) => {
    if (!rule.selectors.some((s) => /^(?::root|html)(?:[:[.][^\s>+~]*)?$/.test(s.trim()))) return;
    rule.each((node) => void (node.type === 'decl' && found.push(node.prop)));
  });
  return found;
}

const late = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css') && !FIRST.includes(f) && !f.startsWith('pages/landing/'));

test('a style sheet that comes with a page sets nothing on the root', () => {
  expect(FIRST).toContain('index.css');
  expect(late.length).toBeGreaterThan(20);
  expect(late.map((f) => [f, onTheRoot(readFileSync(join(src, f), 'utf8'))]).filter(([, set]) => set.length)).toEqual([]);
});

// On a phone the shell's --text-base is 16 px and the root's 14. Sizes that moved from the root to a page came out larger there, and
// the last buttons on Today were under the bar. What opens in a window is outside the shell, so its two are the same.
// A size that is --text-base and no more, as in the box to write in, is meant to be the shell's.
test('a page works its own type out from the size on the root', () => {
  const wrong: string[] = [];
  for (const f of late.filter((f) => !f.startsWith('components/ui/')))
    postcss.parse(readFileSync(join(src, f), 'utf8')).walkDecls(/^--text-/, (d) => void (/calc\(.*var\(--text-base\)/s.test(d.value) && wrong.push(`${f} ${d.prop}`)));
  expect(wrong).toEqual([]);
  expect(readFileSync(join(src, 'krnl-ui.css'), 'utf8')).toMatch(/^:root \{[^}]*--text-root: var\(--text-base\);/m);
});

test('the check sees the root by any of its names, and leaves a page under it alone', () => {
  expect(onTheRoot(':root { --a: 1px } @media print { :root { --b: 1px } } :root[data-density="compact"] { --c: 1px } html { --d: 1px }')).toEqual(['--a', '--b', '--c', '--d']);
  expect(onTheRoot(':root[data-density="compact"] .now { --a: 1px } .today { --b: 1px } :root[data-art="off"] { & .posters { --c: 1px } }')).toEqual([]);
});
