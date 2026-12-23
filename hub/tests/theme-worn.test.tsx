// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { List } from '../src/components/ui/list-row';
import { PlainRow } from '../src/inbox/PlainRow';
import { mixed } from '../src/theme/builtins';
import type { Own, Theme } from '../src/theme/contract';
import { ThemeProvider, useTheme } from '../src/lib/theme';
import { tryOn, wear } from '../src/theme/made/wear';
import { applyTheme, DEVICE } from '../src/theme/resolver';
import { DRAFT, wearAgain, WORN } from '../src/theme/worn';
import { forgetPerson } from '../src/auth/forget';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const own: Own = { css: '.card { position: fixed; padding: 2px }', letters: { words: 'serif', titles: 'mono' } };
const made: Theme = { ...mixed, id: 'made-1', name: 'Made', own };
const sheet = (id: string) => document.getElementById(id) as HTMLStyleElement | null;
const choose = (theme: Theme) => {
  applyTheme(theme);
  wear();
};
const worn = () => expect(sheet('krnl-own-css')?.textContent).toBe(own.css);
const off = () => expect([sheet('krnl-own')?.textContent, sheet('krnl-own-css')?.textContent]).toEqual(['', '']);

let root: Root;
beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById('app')!);
});
afterEach(() => {
  act(() => root.unmount());
  choose(mixed);
  off();
});

describe('what a maker added', () => {
  it('goes on after every other sheet, and is off again with the theme', () => {
    choose(made);
    worn();
    expect(document.documentElement.lastElementChild).toBe(sheet('krnl-own-css'));
    expect(sheet('krnl-own')!.textContent).toContain('ui-serif');
    choose(mixed);
    off();
    expect(localStorage.getItem(WORN)).toBeNull();
  });
  it('gives a headline the room its letters need, and a guarded place its own', () => {
    choose({ ...made, own: { letters: own.letters } });
    expect(sheet('krnl-own')?.textContent).toMatch(/^:root\{.*--title-each:0\.54\}\n\[data-guard\],\.side-panel\{.*--title-tight:1;--shell-heading-spacing:-0\.045em;--title-wide:1;--title-each:0;/);
  });
  it('is there in the first frame of the next visit, for the same theme only', () => {
    choose(made);
    worn();
    const kept = localStorage.getItem(WORN)!;
    choose(mixed);
    off();
    localStorage.setItem(WORN, kept);
    wearAgain({ ...made, id: 'made-2' });
    off();
    wearAgain(made);
    expect(sheet('krnl-own-css')!.textContent).toBe(own.css);
  });
  it('is not kept while a theme is only being tried, and what was there comes back', () => {
    choose(mixed);
    tryOn(made);
    worn();
    expect(localStorage.getItem(WORN)).toBeNull();
    expect(document.documentElement.dataset.themeId).toBe('made-1');
    tryOn(null);
    expect(document.documentElement.dataset.themeId).toBe('mixed');
    off();
  });
  it('comes with the choice of it, and goes with the choice of another', async () => {
    localStorage.setItem(DEVICE, JSON.stringify({ themeId: made.id, mode: 'mixed', density: 'regular', custom: made }));
    let pick = (_: string) => {};
    const Choice = () => ((pick = useTheme().setTheme), null);
    act(() =>
      root.render(
        <ThemeProvider>
          <Choice />
        </ThemeProvider>,
      ),
    );
    await vi.waitFor(worn);
    act(() => pick('mixed'));
    await vi.waitFor(off);
  });
  it('goes when someone signs out', async () => {
    choose(made);
    worn();
    localStorage.setItem(DRAFT, '{}');
    const gone = vi.fn(async () => true);
    vi.stubGlobal('caches', { delete: gone });
    await forgetPerson();
    expect([localStorage.getItem(WORN), localStorage.getItem(DRAFT)]).toEqual([null, null]);
    expect(gone).toHaveBeenCalledWith('krnl-theme-pictures');
  });
});

describe('a guarded place', () => {
  const Page = ({ asks }: { asks: boolean }) => (
    <main>
      <p>Words</p>
      {asks && (
        <section data-guard>
          <button type="button">Allow</button>
        </section>
      )}
    </main>
  );
  it('switches someone’s own CSS off while it is on the page, and only then', async () => {
    choose(made);
    worn();
    act(() => root.render(<Page asks />));
    // One turn of the queue, and no frame can be drawn before it.
    await Promise.resolve();
    expect(sheet('krnl-own-css')!.media).toBe('not all');
    act(() => root.render(<Page asks={false} />));
    await Promise.resolve();
    expect(sheet('krnl-own-css')!.media).toBe('all');
  });
  it('is a row that waits for an answer, and no other', () => {
    act(() =>
      root.render(
        <List label="Inbox">
          <PlainRow title="A run" small="Asks first" face={null} waiting onOpen={() => {}} />
          <PlainRow title="A note" small="Yesterday" face={null} onOpen={() => {}} />
        </List>,
      ),
    );
    expect([...document.querySelectorAll('[data-guard]')].map((row) => row.textContent)).toEqual([expect.stringContaining('A run')]);
  });
  it('keeps it off when the CSS arrives later', () => {
    act(() => root.render(<Page asks />));
    choose(made);
    worn();
    expect(sheet('krnl-own-css')!.media).toBe('not all');
  });
});
