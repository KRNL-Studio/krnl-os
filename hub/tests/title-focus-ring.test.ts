// The big title fields (an issue, a page, an App Page, a release) show the one focus ring (spec 2.10). The issue and
// page titles had `outline-none`, so a keyboard user tabbed onto them and saw nothing (the verify skill's
// accessibility journey, journeys/a11y.mjs).
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsx(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );
}

/** The className of every <TitleField …/> in a file. */
function titleClasses(text: string) {
  return [...text.matchAll(/<TitleField\b([\s\S]*?)\/>/g)].map((m) => /className="([^"]*)"/.exec(m[1])?.[1] ?? '');
}

const fields = tsx(src).flatMap((file) =>
  titleClasses(readFileSync(file, 'utf8')).map((cls) => ({ file: relative(src, file), cls })),
);

test('every title field is found', () => {
  expect(fields.map((f) => f.file).sort()).toEqual(
    ['appPages/AppPageRoute.tsx', 'docs/DocPage.tsx', 'issues/IssueDetail.tsx', 'releases/ReleaseDetail.tsx'].sort(),
  );
});

test('no title field hides the focus ring or draws its own', () => {
  const found = fields
    .filter((f) => /(?:^|\s)(?:[\w-]+:)*(?:outline-none|ring-\S+)/.test(f.cls))
    .map((f) => `${f.file}: ${f.cls}`);
  expect(found).toEqual([]);
});
