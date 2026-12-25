// @vitest-environment happy-dom
// Where the paper of a sheet lies: under what scrolls on it in Safari and the Mac app, and on the sheet itself everywhere else.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mixed } from '../src/theme/builtins';
import type { Own, Theme } from '../src/theme/contract';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The app as it starts in a browser that is Safari, or is not. */
async function started(safari: boolean) {
  vi.stubGlobal('CSS', { supports: (_: string, value: string) => safari && value === '-apple-system-body' });
  vi.resetModules();
  const { applyTheme } = await import('../src/theme/resolver');
  return (own?: Own) => {
    applyTheme(own ? ({ ...mixed, id: 'made-1', name: 'Made', own } as Theme) : mixed);
    return document.documentElement.hasAttribute('data-paper-under');
  };
}

describe('the paper of a sheet', () => {
  test('lies under it in Safari, which would keep a second picture of the sheet for it', async () => {
    const under = await started(true);
    expect(under()).toBe(true);
    // Letters and a picture leave every sheet its paper.
    expect(under({ letters: { words: 'serif', titles: 'mono' } })).toBe(true);
  });

  test('stays on the sheet where someone has styles of their own, and comes back under it without them', async () => {
    const under = await started(true);
    expect(under({ css: 'main { background: red }' })).toBe(false);
    expect(under()).toBe(true);
  });

  test('stays on the sheet in other browsers, which draw letters by it', async () => {
    const under = await started(false);
    expect(under()).toBe(false);
  });
});
