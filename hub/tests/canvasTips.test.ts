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
