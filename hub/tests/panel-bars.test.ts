// @vitest-environment happy-dom
// Going offline added the offline bar above the page without taking its height out of it: a page that fills the
// panel (chat, an issue, a board) kept its full height, so everything moved down 32 px and the panel's foot cut off
// the chat composer. The bars now set --panel-bars on the panel and --shell-h leaves that room out.
import { act, createElement as h, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { OfflineBar } from '../src/shell/OfflineBar';
import { PANEL_BARS, PanelBarsEnd } from '../src/shell/PanelBars';
import { stubSizes } from './sizes';

const read = (file: string) => readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');

describe('the marker after the bars', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let online = true;
  let barHeight = 32;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubSizes(vi);
    online = true;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    // happy-dom lays nothing out: each element before the marker is a bar `barHeight` px tall.
    barHeight = 32;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      let top = 0;
      if (this !== host) for (let el = this.previousElementSibling; el; el = el.previousElementSibling) top += barHeight;
      return DOMRect.fromRect({ x: 0, y: top, width: 100, height: 0 });
    });
    host = document.createElement('main');
    host.setAttribute('data-slot', 'sidebar-inset');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const bars = () => host.style.getPropertyValue(PANEL_BARS);
  const page = () => h(Fragment, null, h(OfflineBar), h(PanelBarsEnd), h('div', { 'data-page': '' }));

  test('takes the offline bar out of the page while it shows', async () => {
    await act(async () => root.render(page()));
    expect(host.querySelector('[data-slot="offline-bar"]')).toBeNull();
    expect(bars()).toBe('');

    online = false;
    await act(async () => void window.dispatchEvent(new Event('offline')));
    expect(host.querySelector('[data-slot="offline-bar"]')).not.toBeNull();
    await vi.waitFor(() => expect(bars()).toBe('32px'));

    online = true;
    await act(async () => void window.dispatchEvent(new Event('online')));
    await vi.waitFor(() => expect(bars()).toBe(''));
  });

  test('rounds a bar of a fractional height up, so the page is never a fraction too tall', async () => {
    // Rounded down, a 32.4 px bar left the page 0.4 px taller than the room under it, and a second scroll bar showed.
    barHeight = 32.4;
    online = false;
    await act(async () => root.render(page()));
    await vi.waitFor(() => expect(bars()).toBe('33px'));
  });

  test('counts a second bar too, and clears the panel when it goes', async () => {
    online = false;
    const two = h(Fragment, null, h(OfflineBar), h('div', { role: 'status' }, 'The core is not answering'), h(PanelBarsEnd));
    await act(async () => root.render(two));
    await vi.waitFor(() => expect(bars()).toBe('64px'));
    act(() => root.render(h('div')));
    expect(bars()).toBe('');
  });
});

describe('the panel and its pages', () => {
  test('--shell-h is the window less the cover, the gaps, a phone\'s bar and the bars over the page', () => {
    const css = read('src/shell/frame.css');
    const [desktop, phone] = [...css.matchAll(/--shell-h:\s*calc\(([^;]*)\);/g)].map((m) => m[1]);
    for (const part of ['--visual-h, 100dvh', '--phone-bar, 0px', '--cover', '--sheet-top', '--panel-bars, 0px']) {
      expect(desktop).toContain(`var(${part})`);
      expect(phone).toContain(`var(${part})`);
    }
    // A phone's sheet runs down to the bar, so it has no gap under it to leave out.
    expect(desktop).toContain('var(--sheet-gap)');
    expect(phone).not.toContain('var(--sheet-gap)');
  });

  test('the shell puts the marker after every bar and before the page', () => {
    const shell = read('src/shell/Shell.tsx');
    const at = (s: string) => shell.indexOf(s);
    // The two connection states used to overlap while the bars updated independently.
    expect(shell).toContain('online ? <NotAnsweringBar /> : <OfflineBar />');
    // Each bar is there, once, so the order below means something.
    for (const bar of ['<OfflineBar />', '<NotAnsweringBar />', '<ClosingBanner />', '<PanelBarsEnd />']) expect(shell.split(bar).length, bar).toBe(2);
    expect(at('<PanelBarsEnd />')).toBeGreaterThan(at('<OfflineBar />'));
    // The home not answering is a bar too: without it in the count, the page under it ran past the panel's foot.
    expect(at('<PanelBarsEnd />')).toBeGreaterThan(at('<NotAnsweringBar />'));
    expect(at('<PanelBarsEnd />')).toBeGreaterThan(at('<ClosingBanner />'));
    expect(at('<PanelBarsEnd />')).toBeLessThan(at('<Outlet />'));
  });
});
