// @vitest-environment happy-dom
// A code block or table in a message (src/chat/Wide.tsx). It is a named group, never a landmark: a feed with two code
// blocks held two "Code block" regions, which axe refuses (landmark-unique, QH-19). A table is a group only while it
// scrolls: around a table that fits, a screen reader read "table, group, table". It says nothing about scrolling
// (spec 6.1), and it is a Tab stop only while it is wider than the message, so a keyboard can scroll it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { MarkdownRich } from '../src/chat/MarkdownRich';
import { IssueKeyLink } from '../src/chat/IssueKeyLink';
import { overflows } from '../src/chat/overflows';

const BODY = '```\nconst a = 1;\n```\n\n```\nconst b = 2;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |';
const html = (body: string) => renderToStaticMarkup(h(MemoryRouter, null, h(MarkdownRich, { body })));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
});

test('code blocks are named groups, not landmarks, and a table that fits is only a table, with no scroll line', () => {
  const out = html(BODY);
  expect(out.match(/role="group" aria-label="Code block"/g)).toHaveLength(2);
  expect(out).not.toContain('aria-label="Table"');
  expect(out).not.toContain('role="region"');
  expect(out).not.toContain('horizontally');
  // Not measured yet: not a Tab stop.
  expect(out).not.toContain('tabindex');
});

test('a block is a Tab stop only while its content is wider than it, measured again when an edit lengthens a line', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // happy-dom lays nothing out: a block holding the long line is 900 px wide, any other 400, in a 400 px message.
  const LONG = 'a line long enough to run past the edge of the message';
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent?.includes(LONG) ? 900 : 400;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = (body: string) => act(async () => root.render(h(MemoryRouter, null, h(MarkdownRich, { body }))));
  await render(BODY);
  const blocks = () => [...host.querySelectorAll('pre, .scroll-box')];
  expect(blocks()).toHaveLength(3);
  expect(blocks().every((b) => !b.hasAttribute('tabindex'))).toBe(true);
  expect(host.querySelectorAll('[role="group"]')).toHaveLength(2);

  // The same blocks, a line in the first code block and a cell of the table now longer: the boxes keep their size,
  // so only the new content can say so. The second code block is unchanged and stays out of the Tab order.
  await render(BODY.replace('const a = 1;', `const a = "${LONG}";`).replace('| 1 | 2 |', `| ${LONG} | 2 |`));
  await vi.waitFor(() => expect(blocks().map((b) => b.getAttribute('tabindex'))).toEqual(['0', null, '0']));
  // A table that scrolls is a named group, so a keyboard knows what it has stopped on.
  expect(host.querySelector('.scroll-box')?.getAttribute('role')).toBe('group');
  expect(host.querySelector('.scroll-box')?.getAttribute('aria-label')).toBe('Table');
  expect(host.textContent).not.toContain('horizontally');
  await act(async () => root.unmount());
});

test('a message drawn again with the same text measures nothing again', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let reads = 0;
  // Each measure reads the block's scroll width: count them.
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => (reads++, 400) });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  // Each new message in the feed draws every message again, with new props objects and new children.
  const render = () => act(async () => root.render(h(MemoryRouter, null, h(MarkdownRich, { body: BODY, names: {} }))));
  await render();
  const first = reads;
  expect(first).toBeGreaterThan(0);
  for (let i = 0; i < 5; i++) await render();
  expect(reads).toBe(first);
  await act(async () => root.unmount());
});

test('a message drawn again keeps its code blocks, so their scroll and focus survive a busy feed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  // Each new message in the feed draws every message again, with new props objects.
  const render = () => act(async () => root.render(h(MemoryRouter, null, h(MarkdownRich, { body: BODY, names: {} }))));
  await render();
  const first = host.querySelector('pre');
  await render();
  expect(host.querySelector('pre')).toBe(first);
  await act(async () => root.unmount());
});

test('a table in a message breaks words only at spaces, and scrolls instead of splitting them', () => {
  // The message text may break anywhere (a long link must not push the page wide). In a table that made every column
  // as narrow as one letter on a phone, and split "2,500" across lines.
  const css = readFileSync(resolve(import.meta.dirname, '../src/index.css'), 'utf8');
  expect(css).toMatch(/\.prose-chat \{[^}]*overflow-wrap: anywhere/);
  expect(css).toMatch(/\.prose-chat table \{[^}]*overflow-wrap: normal/);
});

test('only content wider than its box counts as overflowing', () => {
  expect(overflows({ scrollWidth: 600, clientWidth: 400 })).toBe(true);
  expect(overflows({ scrollWidth: 400, clientWidth: 400 })).toBe(false);
  // Sub-pixel rounding gives a 1 px difference on a box that fits.
  expect(overflows({ scrollWidth: 401, clientWidth: 400 })).toBe(false);
});

test('a link in a message is underlined in text-3 in both themes, not only told apart by colour (QH-20)', () => {
  const out = html('See https://example.com/plan and [the brief](https://example.com/brief).');
  const links = out.match(/<a [^>]*>/g) ?? [];
  expect(links).toHaveLength(2);
  for (const a of links) {
    expect(a).toContain('underline');
    expect(a).toContain('decoration-subtle-foreground');
    expect(a).not.toContain('decoration-border-strong');
    expect(a).toContain('rel="noreferrer noopener"');
  }
  // An issue key in a message is a link too, marked the same way.
  const key = renderToStaticMarkup(h(MemoryRouter, null, h(IssueKeyLink, { workspaceId: 'w1', issue: { key: 'KS-12', current: 'KS-12', issueId: 'i1', projectId: 'p1', title: 'Venue', status: 'todo' } })));
  expect(key).toContain('decoration-subtle-foreground');
});
