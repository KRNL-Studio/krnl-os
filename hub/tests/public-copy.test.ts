import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// KRNL OS is source available under the Functional Source License 1.1, not open source. What a
// visitor reads on the site must not promise more than that: the landing page once promised an open
// source release that was never made (KOB-27).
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
  path.join(HUB, 'home.html'),
  path.join(HUB, 'src/pages/Landing.tsx'),
  path.join(HUB, 'src/pages/SignIn.tsx'),
  path.join(HUB, 'src/pages/Join.tsx'),
  ...filesUnder(path.join(HUB, 'src/pages/landing'), (name) => /\.(tsx?|css)$/.test(name)),
  path.join(HUB, 'src/pages/Legal.tsx'),
  path.join(HUB, 'src/pages/NotPublished.tsx'),
  ...filesUnder(path.join(HUB, 'src/pages/legal'), (name) => name.endsWith('.md')),
  ...['robots.txt', 'sitemap.xml', 'site.webmanifest'].map((name) => path.join(HUB, 'public', name)),
];

// Each pattern is a claim the site cannot make: none of them is true of KRNL OS.
const CLAIMS: Array<[string, RegExp]> = [
  ['open source', /open[\s-]?source/i],
  ['free software', /free software/i],
  ['an MIT licence', /\bMIT\b/],
  ['another licence', /\b(?:Apache|A?GPL|LGPL|BSD|PolyForm|Creative Commons)\b/],
  ['free use with no limit', /free (?:for|to use for) (?:any|commercial|business)(?!.*\bexcept\b)|commercial use is free/i],
  ['the old repository address', /github\.com\/rohit3a/i],
  ['running anywhere', /runs anywhere|static site/i],
];

const SOURCE_LICENCE = 'Functional Source License';

// A page that mentions a licence or links the source code names the one licence that applies.
function namesTheLicenceWhenItMentionsOne(text: string) {
  const mentions = /licen[cs]e|github\.com\/KRNL-Studio\/krnl-os(?!-)|source code/i.test(text);
  return !mentions || text.includes(SOURCE_LICENCE);
}

describe('public copy', () => {
  test.each(['index.html', 'home.html'])('%s names canvases in search and link previews', (file) => {
    const html = fs.readFileSync(path.join(HUB, file), 'utf8');
    const meta = html.match(/<meta\b[^>]*>/g) ?? [];
    for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
      expect(meta.find((entry) => entry.includes(tag)), tag).toContain('content="Chat, issues, docs and canvases');
    }
  });

  test('the app description names canvases', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(HUB, 'public/site.webmanifest'), 'utf8'));
    expect(manifest.description).toContain('Chat, issues, docs and canvases');
  });

  test('covers the landing page, the sign-in page and the crawler files', () => {
    const names = PUBLIC_FILES.map((file) => path.relative(HUB, file));
    expect(names).toEqual(expect.arrayContaining(['index.html', 'src/pages/Landing.tsx', 'home.html', 'src/pages/landing/Pricing.tsx', 'public/robots.txt']));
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

  test('a page that mentions a licence or the source names the Functional Source License', () => {
    const silent = PUBLIC_FILES.filter((file) => !namesTheLicenceWhenItMentionsOne(fs.readFileSync(file, 'utf8')));
    expect(silent.map((file) => path.relative(HUB, file))).toEqual([]);
    expect(namesTheLicenceWhenItMentionsOne('Read the code at https://github.com/KRNL-Studio/krnl-os.')).toBe(false);
    expect(namesTheLicenceWhenItMentionsOne('Download from https://github.com/KRNL-Studio/krnl-os-releases.')).toBe(true);
    expect(namesTheLicenceWhenItMentionsOne('Under the Functional Source License 1.1.')).toBe(true);
  });

  test.each(['src/pages/legal/download.md', 'src/pages/NotPublished.tsx'])(
    'the download page says who may use the app for free (%s, the page held until the legal pages are live)',
    (file) => {
      const download = fs.readFileSync(path.join(HUB, file), 'utf8');
      expect(download).toContain(`${SOURCE_LICENCE} 1.1`);
      expect(download).toMatch(/except offering a competing/i);
      expect(download).toContain('team@krnl.studio');
    },
  );
});
