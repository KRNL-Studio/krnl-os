// @vitest-environment happy-dom
// What stands over a project's pages: its name at any length, its tabs and their number keys, and when it is a poster or a band.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Perms } from '../shared/api';
import { coverAt } from '../src/world/places';
import { besidePrint, headline, widthOf } from '../src/shell/title';

vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
}));
vi.mock('../src/lib/prefetch', () => ({ prefetchRoute: () => {} }));
const { fitTabs, ProjectTabs } = await import('../src/shell/ProjectTabs');

describe('a name as a headline', () => {
  const lines = (name: string) => headline(name).lines;
  test('a short name stands on one line, and a long one breaks where the letters can be largest', () => {
    expect(lines('Harbour')).toEqual(['Harbour']);
    expect(lines('Field notes')).toEqual(['Field notes']);
    expect(lines('Archive of everything we have ever measured in the northern workshops')).toEqual([
      'Archive of everything we',
      'have ever measured in',
      'the northern workshops',
    ]);
  });

  test('no word is lost or cut, whatever the name', () => {
    for (const name of ['a', 'Supercalifragilisticexpialidocious', 'हिंदी पाठ', 'مشروع الأرشيف الكبير', '東京の古い地図と新しい写真の記録', 'one two three four five six seven', '   spaced   out   '])
      expect(lines(name).join('').replace(/\s/g, '')).toBe(name.replace(/\s/g, ''));
  });

  test('it says how wide the longest line is, and marks add nothing', () => {
    const { lines: all, wide } = headline('Two words and then some more');
    expect(wide).toBeCloseTo(Math.max(...all.map(widthOf)), 1);
    expect(widthOf('हि')).toBeLessThan(widthOf('हह'));
  });

  test('a picture at the start is what the print is of, so the headline leaves it out', () => {
    expect(besidePrint('⛩️ Shrine')).toBe('Shrine');
    expect(besidePrint('👩‍🚀 Crew')).toBe('Crew');
    expect(besidePrint('🇮🇳 India')).toBe('India');
    // A name that is only a picture, and one that starts with a number or a sign, stay as they are.
    for (const name of ['⛩️', '3 ships', '#general', 'Shrine ⛩️']) expect(besidePrint(name)).toBe(name);
  });
});

describe('a poster on the first page, a band on the others', () => {
  test.each([
    ['', false, { projectId: 'p1', tall: true }],
    ['/', false, { projectId: 'p1', tall: true }],
    ['/issues', false, { projectId: 'p1', tall: false }],
    ['/issues/i1', false, { projectId: 'p1', tall: false }],
    ['/issues', true, { projectId: 'p1', tall: false }],
    // An open issue or page fills a phone. A channel's address is also its list's, which has the band.
    ['/issues/i1', true, null],
    ['/docs/d1', true, null],
    ['/chat/c1', true, { projectId: 'p1', tall: false }],
  ])('%s, on a phone: %s', (rest, phone, expected) => expect(coverAt(`/w/w1/p/p1${rest}`, phone)).toEqual(expected));

  test('nothing stands over a page that is not a project’s', () => {
    for (const path of ['/w/w1/today', '/w/w1/projects', '/w/w1/inbox']) expect(coverAt(path, false)).toBeNull();
  });
});

describe('an app has a poster of its own', () => {
  test.each([
    ['/w/w1/p/p1/apps/a1', { projectId: 'p1', appId: 'a1', tall: true }],
    ['/w/w1/apps/a1', { projectId: undefined, appId: 'a1', tall: true }],
    // The list of them is one of the project's pages.
    ['/w/w1/p/p1/apps', { projectId: 'p1', tall: false }],
  ])('%s', (path, expected) => {
    expect(coverAt(path, false)).toEqual(expected);
    expect(coverAt(path, true)).toEqual(expected);
  });

  test('a figure in what it says is never broken over two lines', () => {
    expect(headline('You slept 7\u00a0h\u00a024\u00a0min').lines).toEqual(['You slept', '7\u00a0h\u00a024\u00a0min']);
  });
});

describe('the tabs', () => {
  test('what does not fit is behind More, and the open page is always in the row', () => {
    const tabs = ['now', 'issues', 'chat', 'docs', 'boards'];
    expect(fitTabs(tabs, 7, 'now')).toEqual({ row: tabs, rest: [] });
    expect(fitTabs(tabs, 3, 'issues')).toEqual({ row: ['now', 'issues', 'chat'], rest: ['docs', 'boards'] });
    expect(fitTabs(tabs, 3, 'boards')).toEqual({ row: ['now', 'issues', 'boards'], rest: ['chat', 'docs'] });
    expect(fitTabs(tabs, 3, undefined).row).toEqual(['now', 'issues', 'chat']);
  });

  const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
  const root = '/w/w1/p/p1';
  let host: HTMLDivElement;
  let page: ReturnType<typeof createRoot>;
  let at = '';
  const At = () => ((at = useLocation().pathname), null);
  const show = (path: string, perms = FULL) =>
    act(() =>
      page.render(
        h(
          MemoryRouter,
          { initialEntries: [root + path] },
          h(ProjectTabs, { project: { _id: 'p1', name: 'Launch' } as never, perms, root, more: [], tall: false }),
          h('input'),
          h(At),
        ),
      ),
    );
  const press = (key: string, target: Element = document.body, more: KeyboardEventInit = {}) =>
    act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more })));
  const links = () => [...host.querySelectorAll('a')];

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // A window wide enough for every tab.
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    host = document.body.appendChild(document.createElement('div'));
    page = createRoot(host);
  });
  afterEach(async () => {
    await act(() => page.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  test.each([
    ['', 'Now'],
    ['/issues', 'Issues'],
    ['/issues/i1', 'Issues'],
    ['/chat/c9', 'Chat'],
    ['/f/folder1', 'Docs'],
    ['/databases/d1', 'Docs'],
    ['/boards/b1', 'Docs'],
    ['/apps', 'Apps'],
    ['/apps/a1', 'Apps'],
    // These have no tab of their own until they are open.
    ['/settings/members', 'Settings'],
    ['/releases', 'Releases'],
  ])('%s is on the %s tab', async (path, tab) => {
    await show(path);
    expect(links().filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent)).toEqual([tab]);
  });

  test('the keys 1 to 5 open them, but not while typing or with another key held', async () => {
    await show('');
    expect(links().map((a) => a.getAttribute('aria-keyshortcuts'))).toEqual(['1', '2', '3', '4', '5']);
    await press('2');
    expect(at).toBe(`${root}/issues`);
    await press('4', host.querySelector('input')!);
    await press('4', document.body, { metaKey: true });
    await press('4', document.body, { shiftKey: true });
    expect(at).toBe(`${root}/issues`);
    await press('4');
    expect(at).toBe(`${root}/docs`);
    await press('5');
    expect(at).toBe(`${root}/apps`);
  });

  test('a page the person may not see has no tab and no key, and the others keep theirs', async () => {
    await show('', { ...FULL, issues: 'none', boards: 'none' });
    expect(links().map((a) => a.textContent)).toEqual(['Now', 'Chat', 'Docs', 'Apps']);
    await press('2');
    expect(at).toBe(root);
    await press('3');
    expect(at).toBe(`${root}/chat`);
  });
});
