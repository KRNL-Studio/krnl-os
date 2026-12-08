import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/*
 * The board's controls name themselves with data-tip and tips.js draws the hint (docs/design/kernel-ui-spec.md 7).
 * A title would show the browser's own slow, unstyled box next to it, so none is left.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

type Parsed = { words: string; keys: string[] };
function loadTips(): { parse: (text: string) => Parsed } {
  const noop = () => {};
  const context = {
    window: {} as Record<string, unknown>,
    document: { addEventListener: noop },
    addEventListener: noop,
    performance: { now: () => 0 },
    setTimeout: noop,
    clearTimeout: noop,
  };
  vm.runInNewContext(read('../public/canvas/tips.js'), context);
  return context.window.Tips as { parse: (text: string) => Parsed };
}

describe('a hint over a board control', () => {
  const { parse } = loadTips();

  it('shows a trailing key as key caps, the Mac way and the other way', () => {
    expect(parse('Zoom in (⌘ =)')).toEqual({ words: 'Zoom in', keys: ['⌘', '='] });
    expect(parse('Redo (Shift+Ctrl+Z)')).toEqual({ words: 'Redo', keys: ['Shift', 'Ctrl', 'Z'] });
    expect(parse('Note (N)')).toEqual({ words: 'Note', keys: ['N'] });
    expect(parse('Stop presenting (esc)')).toEqual({ words: 'Stop presenting', keys: ['Esc'] });
  });

  it('keeps words in brackets that are not keys as words', () => {
    expect(parse('Diamond (decision)')).toEqual({ words: 'Diamond (decision)', keys: [] });
    expect(parse('Comments')).toEqual({ words: 'Comments', keys: [] });
  });
});

type Place = (v: { width: number; side: number; tools: number; status: number }) => { left: number; raised: boolean };
function loadDock(): { place: Place } {
  const noop = () => {};
  const context = {
    window: {} as Record<string, unknown>,
    document: { readyState: 'complete', body: {}, getElementById: () => null },
    addEventListener: noop,
    requestAnimationFrame: () => 1,
    MutationObserver: class {
      observe() {}
    },
  };
  vm.runInNewContext(read('../public/canvas/dock.js'), context);
  return context.window.Dock as { place: Place };
}

describe('where the tool bar docks', () => {
  const { place } = loadDock();

  it('sits centred under the canvas when the view bar leaves room', () => {
    expect(place({ width: 1600, side: 0, tools: 400, status: 300 })).toEqual({ left: 600, raised: false });
  });

  it('slides left of the view bar, 8 px clear, when the middle would touch it', () => {
    // The view bar starts at 1192 - 12 - 486 = 694, so the tool bar ends at 686.
    expect(place({ width: 1192, side: 0, tools: 404, status: 486 })).toEqual({ left: 282, raised: false });
  });

  it('rises above the view bar, centred in what the inspector leaves, when both do not fit in a line', () => {
    expect(place({ width: 1192, side: 320, tools: 404, status: 486 })).toEqual({ left: 234, raised: true });
  });

  it('keeps to the middle when the view bar is hidden', () => {
    expect(place({ width: 1000, side: 0, tools: 400, status: 0 })).toEqual({ left: 300, raised: false });
  });
});

describe("the board's controls", () => {
  it('carry data-tip, never a title', () => {
    for (const file of ['index.html', 'app.js', 'present.js', 'selbar.js']) {
      const text = read(`../public/canvas/${file}`);
      expect(text, file).not.toMatch(/ title="/);
      expect(text, file).not.toMatch(/\.title = /);
    }
  });

  it('load the hint and the dock after the bar over a card', () => {
    const html = read('../public/canvas/index.html');
    const at = (src: string) => html.indexOf(`<script src="${src}"`);
    expect(at('tips.js')).toBeGreaterThan(at('selbar.js'));
    expect(at('dock.js')).toBeGreaterThan(at('selbar.js'));
  });
});
