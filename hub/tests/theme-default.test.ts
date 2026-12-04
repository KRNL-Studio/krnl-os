// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RISE_WINDOW_MS, watchRouteRise } from '../src/lib/rise';

/*
 * Dark is the hero look (docs/design/kernel-ui-spec.md): a device with no saved theme follows the system instead
 * of opening light, and public/theme-init.js decides that before the first paint by the same rule as
 * src/lib/theme.tsx. It also sets data-texture from atlas.texture for the cold-start screen.
 */
const script = readFileSync(join(__dirname, '../public/theme-init.js'), 'utf8');

function runInit(saved: Record<string, string>, systemDark: boolean) {
  localStorage.clear();
  for (const [k, v] of Object.entries(saved)) localStorage.setItem(k, v);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-color-scheme: dark)' && systemDark }));
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-texture');
  new Function(script)();
  return {
    dark: document.documentElement.classList.contains('dark'),
    texture: document.documentElement.getAttribute('data-texture'),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.className = '';
});

describe('theme before first paint', () => {
  it('follows the system when nothing is saved', () => {
    expect(runInit({}, true).dark).toBe(true);
    expect(runInit({}, false).dark).toBe(false);
  });

  it('keeps an explicit choice and the atlas.theme key', () => {
    expect(runInit({ 'atlas.theme': 'light' }, true).dark).toBe(false);
    expect(runInit({ 'atlas.theme': 'dark' }, false).dark).toBe(true);
    expect(runInit({ 'atlas.theme': 'system' }, true).dark).toBe(true);
  });

  it('sets the texture from atlas.texture, dither until someone picks', () => {
    expect(runInit({}, false).texture).toBe('dither');
    expect(runInit({ 'atlas.texture': 'none' }, false).texture).toBe('none');
    expect(runInit({ 'atlas.texture': 'grain' }, false).texture).toBe('grain');
    expect(runInit({ 'atlas.texture': 'bogus' }, false).texture).toBe('dither');
  });
});

describe('content rises once per route visit', () => {
  it('marks the root after a path change and clears it, but not for a change of query alone', () => {
    vi.useFakeTimers();
    const root = document.documentElement;
    const stop = watchRouteRise(window);
    try {
      expect(root.hasAttribute('data-rise')).toBe(true);
      vi.advanceTimersByTime(RISE_WINDOW_MS);
      expect(root.hasAttribute('data-rise')).toBe(false);

      history.replaceState(null, '', `${location.pathname}?tab=2`);
      expect(root.hasAttribute('data-rise')).toBe(false);

      history.pushState(null, '', '/w/demo/inbox');
      expect(root.hasAttribute('data-rise')).toBe(true);
      vi.advanceTimersByTime(RISE_WINDOW_MS);
      expect(root.hasAttribute('data-rise')).toBe(false);
    } finally {
      stop();
    }
  });
});
