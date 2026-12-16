// The design preview (`npm run preview:design`) swaps `convex/react` for its sample data stand-in
// (preview/convex-react.tsx). A hook the app takes from `convex/react` that the stand-in lacks, or one taken from
// `@/backend/react` past the swap, runs the real client with no provider, and every preview page crashed. The
// not-answering bar did both.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const root = join(__dirname, '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const sources = files(join(root, 'src')).map((path) => ({ path: relative(root, path), text: readFileSync(path, 'utf8') }));

test('every value the app takes from convex/react is in the preview stand-in', () => {
  const stand = readFileSync(join(root, 'preview/convex-react.tsx'), 'utf8');
  const exported = new Set([...stand.matchAll(/export (?:const|function|class) (\w+)/g)].map((m) => m[1]));
  const missing: string[] = [];
  for (const { path, text } of sources) {
    for (const m of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*'convex\/react'/g)) {
      if (m[1]) continue;
      for (const part of m[2].split(',')) {
        const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
        if (name && !part.trim().startsWith('type ') && !exported.has(name)) missing.push(`${path}: ${name}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

test('the app reaches the backend hooks through convex/react, so the preview can swap them', () => {
  const direct = sources
    .filter(({ path }) => !path.startsWith('src/backend/'))
    .filter(({ text }) => /from '@\/backend\/react'/.test(text))
    .map(({ path }) => path);
  expect(direct).toEqual([]);
});
