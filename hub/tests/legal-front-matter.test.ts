import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { LEGAL_PAGES } from '../shared/legal';
import { withoutFrontMatter } from '../src/pages/legal/frontMatter';

// Each legal page starts with front matter for what's true? (WST-7). Legal.tsx imports the pages raw, so
// without the strip a reader would see a rule and a heading made of YAML.
const page = (slug: string) =>
  fs.readFileSync(path.resolve(import.meta.dirname, '../src/pages/legal', `${slug}.md`), 'utf8');

describe('the legal pages', () => {
  test.each(LEGAL_PAGES.map((p) => p.slug))('%s loses its front matter and nothing else', (slug) => {
    const lines = page(slug).split('\n');
    const close = lines.indexOf('---', 1);
    expect(lines[0]).toBe('---');
    expect(close).toBeGreaterThan(1);
    expect(lines.slice(1, close)).toContain(`id: legal/${slug}`);
    expect(withoutFrontMatter(lines.join('\n'))).toBe(lines.slice(close + 1).join('\n'));
  });

  test('a checkout with Windows line endings loses it too', () => {
    const lf = page('privacy');
    expect(withoutFrontMatter(lf.replace(/\n/g, '\r\n'))).toBe(withoutFrontMatter(lf).replace(/\n/g, '\r\n'));
  });

  test('rules further down a page are left alone', () => {
    const text = 'Intro\n\n---\n\nMiddle\n\n---\n\nEnd\n';
    expect(withoutFrontMatter(text)).toBe(text);
  });
});
