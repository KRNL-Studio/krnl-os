import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The repository is private. What a visitor can read on the site must not say otherwise (KOB-27).
const HUB = path.resolve(import.meta.dirname, '..');

function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

// Pages a signed-out visitor reaches, plus the files a crawler or a link preview reads.
const PUBLIC_FILES = [
  path.join(HUB, 'index.html'),
  path.join(HUB, 'src/pages/Landing.tsx'),
  path.join(HUB, 'src/pages/SignIn.tsx'),
  path.join(HUB, 'src/pages/Join.tsx'),
  ...filesUnder(path.join(HUB, 'src/pages/landing'), (name) => /\.(tsx?|css)$/.test(name)),
  path.join(HUB, 'src/pages/Legal.tsx'),
  ...filesUnder(path.join(HUB, 'src/pages/legal'), (name) => name.endsWith('.md')),
  ...['robots.txt', 'sitemap.xml', 'site.webmanifest'].map((name) => path.join(HUB, 'public', name)),
];

// Each pattern is a claim the site cannot make while the repository stays private.
const CLAIMS: Array<[string, RegExp]> = [
  ['open source', /open[\s-]?source/i],
  ['an MIT licence', /\bMIT\b/],
  ['a licence', /licen[cs]ed?\b/i],
  ['forking', /\bfork(?:ed|ing|s)?\b/i],
  ['cloning the repository', /git clone/i],
  ['a link to the repository', /github\.com\/rohit3a/i],
  ['self-hosting', /self[\s-]?host|run your own copy|runs anywhere|static site/i],
];

describe('public copy', () => {
  test('covers the landing page, the sign-in page and the crawler files', () => {
    const names = PUBLIC_FILES.map((file) => path.relative(HUB, file));
    expect(names).toEqual(expect.arrayContaining(['index.html', 'src/pages/Landing.tsx', 'src/pages/landing/Rooms.tsx', 'public/robots.txt']));
    for (const file of PUBLIC_FILES) expect(fs.existsSync(file), file).toBe(true);
  });

  test.each(CLAIMS)('does not claim %s', (_name, pattern) => {
    const found = PUBLIC_FILES.flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => (pattern.test(line) ? [`${path.relative(HUB, file)}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(found).toEqual([]);
  });
});
