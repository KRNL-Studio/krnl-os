// Pages sit in PageBody and lists are rows with no hairlines between them (docs/design/kernel-ui-spec.md 2.7, 3.1, 3.4;
// checklist 23). The audit found eleven pages that copied PageBody's widths and padding by hand, each a little
// different (720, 828, 896, 1152 wide), so the column jumped from one page to the next; and lists split by
// `divide-y` beside lists split by nothing.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Card } from '../src/components/ui/card';
import { PageSkeleton } from '../src/components/ui/skeleton';
import { PageBody } from '../src/shell/PageHeader';

const src = new URL('../src/', import.meta.url).pathname;

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tsx(join(dir, e.name))
      : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

/** The quoted strings of a file, with the line each starts on. */
function strings(text: string) {
  const out: { line: number; text: string }[] = [];
  for (const m of text.matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g))
    out.push({ line: text.slice(0, m.index).split('\n').length, text: m[2] });
  return out;
}

const files = tsx(src).map((file) => ({ name: relative(src, file), text: readFileSync(file, 'utf8') }));
// The public landing page keeps its own look (spec 8); the primitives are where the widths and rows are made.
const landing = (name: string) => name.startsWith('pages/landing/') || name === 'pages/Landing.tsx';
const screens = files.filter((f) => !landing(f.name) && !f.name.startsWith('components/'));

/**
 * The columns that are not a PageBody, each with its reason. PageBody makes the widths; the sign-in frame is the
 * `narrow` column of the pages outside the shell; a page's text is the `read` column plus BlockNote's 54 px gutter
 * each side, where its drag handles sit (spec 2.7).
 */
const ALLOWED = [
  { file: 'shell/PageHeader.tsx' },
  { file: 'shell/AuthFrame.tsx' },
  { file: 'docs/DocPage.tsx', text: 'mx-auto w-full max-w-195 min-w-0' },
];
const allowed = (file: string, text: string) => ALLOWED.some((a) => a.file === file && (!a.text || a.text === text));

/** A centred column with a max width, or PageBody's padding (24 sides and top, 64 bottom), written by hand. */
function handWrapper(text: string) {
  const classes = text.split(/\s+/);
  const centred = classes.includes('mx-auto') && classes.some((c) => /^max-w-(?!none\b)/.test(c));
  const padded = classes.includes('px-6') && classes.includes('pt-6') && classes.includes('pb-16');
  return centred || padded;
}

describe('pages sit in PageBody', () => {
  it('finds what it is meant to refuse', () => {
    expect(handWrapper('mx-auto w-full max-w-6xl space-y-5')).toBe(true);
    expect(handWrapper('min-w-0 flex-1 px-6 pt-6 pb-16 max-md:px-4')).toBe(true);
    expect(handWrapper('mx-auto mb-6 size-8')).toBe(false);
    expect(handWrapper('w-72 max-w-[calc(100vw-2rem)] p-2')).toBe(false);
  });

  it('no screen centres its own column or copies the body padding', () => {
    const found = screens.flatMap((f) =>
      strings(f.text)
        .filter((s) => handWrapper(s.text) && !allowed(f.name, s.text))
        .map((s) => `${f.name}:${s.line} "${s.text}"`),
    );
    expect(found, 'use <PageBody width="narrow|read|list|full"> (shell/PageHeader.tsx)').toEqual([]);
  });

  it('no width is written in pixels for a page column', () => {
    const found = screens.flatMap((f) =>
      strings(f.text)
        .filter((s) => /(?:^|\s)max-w-\[\d+px\]/.test(s.text))
        .map((s) => `${f.name}:${s.line} "${s.text}"`),
    );
    expect(found).toEqual([]);
  });
});

/**
 * Cards of controls, not lists: like a settings group, each block of fields is parted by a hairline (reference look,
 * note 01, principle 4: "hairlines only inside grouped setting cards"). Each block is several fields, with no hover.
 */
const GROUPED = [
  { file: 'databases/Forms.tsx', text: 'divide-y divide-border' },
  { file: 'databases/ImportExport.tsx', text: 'divide-y divide-border' },
];

describe('lists have no row dividers', () => {
  it('no list is split by divide-y', () => {
    const found = files
      .filter((f) => !landing(f.name))
      .flatMap((f) =>
        strings(f.text)
          .filter((s) => /(?:^|[\s:])divide-y(?:\s|$|-)/.test(s.text))
          .filter((s) => !GROUPED.some((g) => g.file === f.name && g.text === s.text))
          .map((s) => `${f.name}:${s.line} "${s.text}"`),
      );
    expect(found, 'rows are parted by their padding and hover fill (spec 3.1)').toEqual([]);
  });

  it('a list card draws its edge and no line between its rows', () => {
    const html = renderToStaticMarkup(
      createElement(
        Card,
        { variant: 'list', render: createElement('ul') },
        createElement('li', null, 'One'),
        createElement('li', null, 'Two'),
      ),
    );
    expect(html).toMatch(/^<ul[^>]*class="[^"]*ring-1 ring-border/);
    expect(html).not.toMatch(/divide-/);
  });

  it('the record skeleton draws the column an issue or a release lands in, so nothing jumps when it loads', () => {
    const classes = (html: string) => new Set(/class="([^"]*)"/.exec(html)![1].split(' '));
    const body = classes(renderToStaticMarkup(createElement(PageBody, { width: 'read' })));
    const skeleton = renderToStaticMarkup(createElement(PageSkeleton, { kind: 'record' }));
    const column = [...skeleton.matchAll(/class="([^"]*max-w-180[^"]*)"/g)].map((m) => new Set(m[1].split(' ')));
    expect(column).toHaveLength(1);
    expect([...body].filter((c) => !column[0].has(c))).toEqual([]);
    // The pages stack their properties under the body below 1024 (max-lg), and so does the skeleton.
    expect(skeleton).toMatch(/class="[^"]*max-lg:flex-col/);
  });
});
