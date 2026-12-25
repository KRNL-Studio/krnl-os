// @vitest-environment happy-dom
// The sidebar as it last stood: kept without what passes, drawn again before the app is there, and gone once it is.
import { beforeEach, describe, expect, test } from 'vitest';
import { drawFrame, dropFrame, holdFrame, keepFrame, keepSheet } from '../src/shell/firstFrame';

const RAIL = `
  <nav data-slot="rail" class="rail" aria-label="Sidebar" onclick="alert(1)">
    <button class="rail-row rail-home">Verify</button>
    <a class="rail-item" href="/w/w1/today" aria-current="page">Today</a>
    <a class="rail-item" href="/w/w1/inbox" data-word="Inbox"><svg viewBox="0 0 16 16"><path d="M1 1h4"></path></svg><b class="odd">x</b><span class="rail-count">4</span></a>
    <a class="rail-item rail-project" href="/w/w1/p/p1"><img src="data:image/png;base64,AA" alt="">Launch</a>
    <div class="rail-sections" data-here="/w/w1/p/p1"><a class="rail-section" href="/w/w1/p/p1/issues">Issues</a></div>
    <script>alert(1)</script>
  </nav>`;
const copy = () => document.querySelector<HTMLElement>('.first-frame');
const link = (href: string) => copy()!.querySelector(`a[href="${href}"]`)!;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-rail');
  document.body.innerHTML = `<div id="root"></div><div id="shell">${RAIL}<nav class="phone-bar"><a href="/w/w1/today">Today</a><a href="/w/w1/projects">Projects</a></nav></div>`;
  keepFrame(document.getElementById('shell')!);
  document.getElementById('shell')!.remove();
});

describe('the sidebar in the first frame', () => {
  test('stands before the app, cannot be reached, and holds only what a sidebar is made of', () => {
    drawFrame('/w/w1/today');
    expect(copy()!.nextElementSibling!.id).toBe('root');
    expect(copy()!.inert).toBe(true);
    expect(link('/w/w1/inbox').querySelector('path')!.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(link('/w/w1/p/p1').textContent).toBe('Launch');
    expect(copy()!.querySelector('.phone-bar')!.parentElement).toBe(copy());
    // Neither a script, a handler nor a tag it does not know, and not a count that may have passed.
    expect(copy()!.outerHTML).not.toMatch(/alert|odd|rail-count/);
  });

  test('says where you are now, not where you were', () => {
    drawFrame('/w/w1/inbox');
    expect(link('/w/w1/inbox').getAttribute('aria-current')).toBe('page');
    expect(link('/w/w1/today').hasAttribute('aria-current')).toBe(false);
    expect(copy()!.querySelector('.rail-sections')).toBeNull();
  });

  test('has the sections of a project only in that project', () => {
    drawFrame('/w/w1/p/p1/issues');
    expect(link('/w/w1/p/p1').getAttribute('aria-current')).toBe('true');
    expect(link('/w/w1/p/p1/issues').getAttribute('aria-current')).toBe('page');
    expect(copy()!.querySelector('.phone-bar [aria-current]')!.textContent).toBe('Projects');
  });

  test('lights nothing on a phone where none of the places is open', () => {
    drawFrame('/w/w1/settings');
    expect(copy()!.querySelector('.phone-bar [aria-current]')).toBeNull();
  });

  test('is open where the sidebar keeps its words', () => {
    document.documentElement.dataset.rail = 'words';
    drawFrame('/w/w1/today');
    expect(copy()!.querySelector('.rail')!.hasAttribute('data-open')).toBe(true);
  });

  test.each(['/w/w2/today', '/w/w12/today'])('is not drawn in another workspace: %s', (pathname) => {
    drawFrame(pathname);
    expect(copy()).toBeNull();
  });

  test.each(['', '{', '{}', '[["nav"]]', 'null'])('is left out when the copy is broken: %s', (kept) => {
    localStorage.setItem('atlas.frame', kept);
    drawFrame('/w/w1/today');
    expect(copy()).toBeNull();
  });

  describe('has the empty sheet of the page beside it', () => {
    const DOC = 'k57abcdefghjkmnpqrstvwxyz0123456';
    const sheet = () => copy()!.querySelector<HTMLElement>('.first-sheet');
    /** What stands on the page at this address, with its box and its paper. */
    const keep = (pathname: string, inside: string) => {
      history.replaceState(null, '', pathname);
      const shell = document.createElement('div');
      shell.innerHTML = inside;
      document.body.append(shell);
      for (const el of shell.querySelectorAll<HTMLElement>('[data-box]')) {
        const [left, top, width, height] = el.dataset.box!.split(' ').map(Number);
        el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
      }
      keepSheet(shell);
      shell.remove();
    };
    const PAPER = 'background-color: rgb(250, 248, 240); border-radius: 18px';
    beforeEach(() => Object.assign(window, { innerWidth: 1200, innerHeight: 800 }));

    test('where it lay on that kind of page, whichever doc it was', () => {
      keep(`/w/w1/docs/${DOC}`, `<main data-box="70 10 1120 780" style="${PAPER}"></main>`);
      drawFrame(`/w/w1/docs/${DOC.replace('k57', 'k58')}`);
      expect(sheet()!.style.inset).toBe('10px 10px 10px 70px');
      expect(sheet()!.style.borderRadius).toBe('18px');
    });

    test('where its paper lies under what scrolls, unless the page does without', () => {
      const page = (shown: string) =>
        `<div class="shell-paper" data-box="70 10 1120 780" style="display: ${shown}; ${PAPER}"></div><main data-box="70 10 1120 780" style="background-color: rgba(0, 0, 0, 0)"></main>`;
      keep('/w/w1/docs', page('block'));
      drawFrame('/w/w1/docs');
      expect(sheet()!.style.inset).toBe('10px 10px 10px 70px');
      dropFrame();
      keep('/w/w1/docs', page('none'));
      drawFrame('/w/w1/docs');
      expect(sheet()).toBeNull();
    });

    test('and none on a page it was not kept on, or one that lies on the ground', () => {
      keep('/w/w1/today', '<main data-box="70 0 1130 800" style="background-color: rgba(0, 0, 0, 0)"></main>');
      drawFrame('/w/w1/today');
      expect(sheet()).toBeNull();
      dropFrame();
      drawFrame('/w/w1/inbox');
      expect(sheet()).toBeNull();
    });

    test('and the sidebar still, when what was kept of it is broken', () => {
      localStorage.setItem('atlas.sheets', '{');
      drawFrame('/w/w1/today');
      expect(link('/w/w1/today')).not.toBeNull();
      expect(sheet()).toBeNull();
    });
  });

  test('stays while a workspace opens, once, and goes when the app has drawn', () => {
    drawFrame('/w/w1/today');
    const drawn = copy();
    const release = holdFrame('/w/w1/today');
    dropFrame();
    expect(copy()).toBe(drawn);
    expect(document.querySelectorAll('.first-frame')).toHaveLength(1);
    release();
    expect(copy()).toBeNull();
  });
});
