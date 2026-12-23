// @vitest-environment happy-dom
// What stands on the page while its code loads is laid out as the page will be, so nothing moves when it comes.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { listAt } from '../src/shell/pageLists';
import { PageLoading } from '../src/shell/Loading';
import { QueryState, SKELETON_DELAY_MS } from '../src/shell/QueryState';
import { Regions } from '../src/shell/useIndexBesidePage';

describe('the list beside a page', () => {
  test.each([
    ['inbox', 'Inbox', false],
    ['docs/d1', 'Docs', true],
    ['about', 'Docs', true],
    ['decided', 'Docs', true],
    ['databases/d1', 'Docs', true],
    ['boards/b1', 'Docs', true],
    ['chat', 'Chat', false],
    ['chat/c1', 'Chat', true],
    ['settings/people', 'Settings', true],
    ['p/p1/settings', 'Settings', true],
    ['history/s1', 'History', true],
  ])('%s', (path, title, open) => expect(listAt(`/w/w1/${path}`)).toMatchObject({ title, open }));

  test.each([
    'today', 'projects', 'agents', 'history', 'history/map', 'history/sessions', 'history/support', 'docs', 'databases/d1/rows/r1', 'my-issues', 'my-issues/p1/i1',
    'p/p1', 'p/p1/issues', 'p/p1/issues/i1', 'p/p1/chat', 'p/p1/docs', 'p/p1/docs/d1', 'p/p1/boards/b1', 'p/p1/f/f1',
  ])('%s has none', (path) =>
    expect(listAt(`/w/w1/${path}`)).toBeNull(),
  );
});

describe('while the code of a page loads', () => {
  let root: Root;
  let page: HTMLElement;
  let column: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="column"></div><main></main>';
    column = document.querySelector('#column')!;
    page = document.querySelector('main')!;
    root = createRoot(page);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const show = (path: string, inline = false, child = h(PageLoading)) =>
    act(() => root.render(h(MemoryRouter, { key: path, initialEntries: [`/w/w1/${path}`] }, h(Regions.Provider, { value: { column, inline } }, child))));
  const wait = () => act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS));

  test('a list has its column beside the sheet at once, and its rows when it takes long', () => {
    show('chat');
    expect(column.querySelector('.index-title')!.textContent).toBe('Chat');
    expect(column.querySelector('[data-slot="list-skeleton"]')).toBeNull();
    expect(page.querySelector('.page-bar, .page-heading')).toBeNull();
    wait();
    expect(column.querySelector('[data-slot="list-skeleton"]')).not.toBeNull();
  });

  test('on a phone the list is the page, and a record in it has the page to itself', () => {
    show('inbox', true);
    expect(page.querySelector(':scope > .shell-index h1')!.textContent).toBe('Inbox');
    show('settings', true);
    expect(page.querySelector('.shell-index')).toBeNull();
  });

  test.each(['today', 'my-issues', 'p/p1/issues/i1', 'docs', 'p/p1/docs', 'p/p1/docs/d1', 'p/p1/f/f1', 'p/p1/decided'])('%s has large words of its own, so neither a header nor rows', (path) => {
    show(path);
    wait();
    expect(column.textContent).toBe('');
    expect(page.querySelector('.page-bar, .page-heading')).toBeNull();
    expect(page.querySelector('[data-slot="list-skeleton"]')).toBeNull();
    expect(page.textContent).toBe('Opening the page');
  });

  test('rows that stand in for the code go over to those that stand in for the data without a blink', () => {
    const data = h(QueryState, { data: undefined, skeleton: h('i', null, 'rows'), empty: null, children: () => null });
    show('p/p1/product-docs');
    wait();
    show('p/p1/product-docs', false, data);
    expect(page.textContent).toBe('rows');
    show('p/p1/product-docs', false, h('p'));
    show('p/p1/product-docs', false, data);
    expect(page.textContent).toBe('');
  });
});
