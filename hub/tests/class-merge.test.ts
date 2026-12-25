import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, test } from 'vitest';
import { classesIn, classTable, mergerCode } from '../scripts/classMerge';

/* A build works out what tailwind-merge would say of each class there is, and ships the answers in its place (scripts/classMerge.ts).
   They have to be the same answers, for the app's version and for the older one inside the editor. */

const hub = path.resolve(import.meta.dirname, '..');
const classes = classesIn(hub);

test.each(['package.json', 'node_modules/@blocknote/shadcn/package.json'])('it merges as the library of %s does', async (from) => {
  const library = createRequire(path.join(hub, from))('tailwind-merge');
  const code = mergerCode(classTable(classes, library));
  const { twMerge } = (await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`)) as { twMerge: (list: string) => string };

  const known = classes.filter((name) => library.twMerge(`${name} ${name}`) === name);
  expect(known.length).toBeGreaterThan(1000);
  // Each class before and after others, among names that are nobody's class.
  let seed = 1;
  const some = (of: string[]) => of[(seed = (seed * 48271) % 2147483647) % of.length];
  const wrong = known.flatMap((name) =>
    Array.from({ length: 12 }, (_, at) => {
      const list = [...Array.from({ length: at }, () => some(known)), name, 'issue-row', ...Array.from({ length: 12 - at }, () => some(known))].join(' ');
      return twMerge(list) === library.twMerge(list) ? [] : [list];
    }).flat(),
  );
  expect(wrong).toEqual([]);
  expect(twMerge('  p-2   px-4\n p-1 ')).toBe('p-1');
  expect(twMerge('')).toBe('');
});
