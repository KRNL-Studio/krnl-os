// The big title fields (an issue, a page, an App Page, a release) and the New issue dialog's bare fields show the one
// focus ring (spec 2.10). The issue and page titles had `outline-none`, so a keyboard user tabbed onto them and saw
// nothing (the verify skill's accessibility journey, journeys/a11y.mjs); so did New issue's title and description.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsx(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );
}

/** The className of every <TitleField …/> in a file; one that is not a plain string reads as itself, so it fails. */
function titleClasses(text: string) {
  return [...text.matchAll(/<TitleField\b([\s\S]*?)\/>/g)].map((m) => {
    const attr = /className=("[^"]*"|\{[^}]*\})/.exec(m[1])?.[1] ?? '""';
    return /^"[^"]*"$/.test(attr) ? attr.slice(1, -1) : `not a plain string: ${attr}`;
  });
}

const hides = (cls: string) =>
  /(?:^|\s)(?:[\w-]+:)*(?:outline-(?:none|hidden|0)|ring-\S+)|not a plain string/.test(cls);

const fields = tsx(src).flatMap((file) =>
  titleClasses(readFileSync(file, 'utf8')).map((cls) => ({ file: relative(src, file), cls })),
);

test('every title field is found', () => {
  expect(fields.map((f) => f.file).sort()).toEqual(
    ['appPages/AppPageRoute.tsx', 'docs/DocPage.tsx', 'issues/IssueDetail.tsx', 'releases/ReleaseDetail.tsx'].sort(),
  );
});

test('no title field hides the focus ring or draws its own', () => {
  const found = fields.filter((f) => hides(f.cls)).map((f) => `${f.file}: ${f.cls}`);
  expect(found).toEqual([]);
});

test('the New issue dialog drops the box round its fields, not their ring', () => {
  const text = readFileSync(join(src, 'issues/NewIssue.tsx'), 'utf8');
  const bare = /const BARE =\s*'([^']*)'/.exec(text)?.[1];
  expect(bare).toContain('border-0');
  expect(hides(bare!)).toBe(false);
});
