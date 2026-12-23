// @vitest-environment happy-dom
// Screens the overhaul missed (audit U60, U63): the Backlinks panel's uppercase tracked labels and "None" lines, and
// the release logos, whose near-black tiles vanished on the dark panel and whose own surfaces used a hex of their own.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useAction: () => vi.fn(),
  useQuery: () => undefined,
}));

const { DocumentLinks } = await import('../src/knowledge/DocumentDetails');
const { AuthorMark, DestinationLogo } = await import('../src/releases/logos');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const doc = (id: string, title: string) => ({ _id: id, title, workspaceId: 'w1', projectId: 'p1' }) as never;
const details = (over: Record<string, unknown>) =>
  ({
    parent: null,
    children: [],
    links: [],
    backlinks: [],
    linksComplete: true,
    backlinksComplete: true,
    childrenComplete: true,
    outgoingComplete: true,
    ...over,
  }) as never;

function draw(value: unknown) {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(DocumentLinks, { details: value as never }))));
  return host;
}

test('backlinks: one group label, sentence case, and no group for what has nothing in it', () => {
  const host = draw(details({ backlinks: [doc('d1', 'Launch plan'), doc('d2', 'Budget')] }));
  const headings = [...host.querySelectorAll('h3')];
  expect(headings.map((h) => h.textContent)).toEqual(['Links to this page2']);
  expect(headings[0].className).toContain('type-label');
  expect(headings[0].className).not.toMatch(/uppercase|tracking/);
  expect(host.textContent).not.toContain('None');
  const links = [...host.querySelectorAll('a')];
  expect(links.map((a) => a.textContent)).toEqual(['Launch plan', 'Budget']);
  expect(links[0].className).toContain('hover:bg-fill-hover');
  expect(links[0].className).not.toMatch(/ring|outline-none|hover:bg-muted/);
});

test('backlinks: one line when there are none, and a skeleton, not words, while they load', () => {
  expect(draw(details({})).textContent).toBe('No links to or from this page');
  act(() => root?.unmount());
  const loading = draw(undefined);
  expect(loading.textContent).toBe('');
  expect(loading.querySelector('[data-slot=skeleton]')).not.toBeNull();
});

test('backlinks: a group whose first pages were all hidden still says there may be more', () => {
  const host = draw(details({ backlinksComplete: false }));
  expect(host.querySelector('h3')?.textContent).toBe('Links to this page');
  expect(host.textContent).toContain('Search the library for more.');
  expect(host.textContent).not.toContain('No links to or from this page');
});

test('release logos: neutral tiles on tokens, and a ring in dark round every brand tile', () => {
  const hosted = renderToStaticMarkup(createElement(DestinationLogo, { kind: 'hosted' }));
  expect(hosted).toContain('background:var(--muted)');
  expect(hosted).not.toMatch(/#[0-9a-f]{6}/i);
  for (const html of [
    hosted,
    renderToStaticMarkup(createElement(DestinationLogo, { kind: 'github' })),
    renderToStaticMarkup(createElement(AuthorMark, { author: { type: 'github', name: 'octocat' } as never })),
  ]) {
    expect(html).toContain('dark:ring-1');
    expect(html).not.toContain('text-white');
  }
});
