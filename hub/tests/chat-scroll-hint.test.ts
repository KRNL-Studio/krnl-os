// A code block or table in a message says "Scroll … horizontally" only while it is wider than the message. A short
// snippet or a narrow table carries no hint, and nothing shows before the first measure.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { MarkdownRich } from '../src/chat/MarkdownRich';
import { overflows } from '../src/chat/overflows';

const html = (body: string) => renderToStaticMarkup(h(MemoryRouter, null, h(MarkdownRich, { body })));

test('a code block or table shows no scroll hint until it is measured as too wide', () => {
  const out = html('```\nconst a = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |');
  expect(out).toContain('aria-label="Code block"');
  expect(out).toContain('aria-label="Table"');
  expect(out).not.toContain('horizontally');
});

test('only content wider than its box counts as overflowing', () => {
  expect(overflows({ scrollWidth: 600, clientWidth: 400 })).toBe(true);
  expect(overflows({ scrollWidth: 400, clientWidth: 400 })).toBe(false);
  // Sub-pixel rounding gives a 1 px difference on a box that fits.
  expect(overflows({ scrollWidth: 401, clientWidth: 400 })).toBe(false);
});
