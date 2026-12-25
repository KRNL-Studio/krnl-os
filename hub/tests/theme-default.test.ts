// @vitest-environment happy-dom
import { bundleScript } from '../scripts/devmodeBundle';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { light, mixed } from '../src/theme/builtins';
import { RISE_WINDOW_MS, watchRouteRise } from '../src/lib/rise';

// The pre-paint script and React share the shipped default and the explicit System pair.
const { code: script } = await bundleScript(join(__dirname, '../src/theme/start.ts'));

function runInit(saved: Record<string, string>, systemDark: boolean) {
  localStorage.clear();
  for (const [k, v] of Object.entries(saved)) localStorage.setItem(k, v);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-color-scheme: dark)' && systemDark }));
  document.documentElement.className = '';
  new Function(script)();
  return { dark: document.documentElement.classList.contains('dark') };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.className = '';
});

describe('theme before first paint', () => {
  it.each([true, false])('paints Mixed by default with systemDark=%s', (systemDark) => {
    for (const saved of [{}, { 'atlas.theme': 'mixed' }]) {
      expect(runInit(saved, systemDark).dark).toBe(false);
      const css = document.getElementById('krnl-theme')!.textContent;
      expect(css).toContain(mixed.values.frame.surfaces.bg);
      expect(css).toContain(mixed.values.page.surfaces.bg);
    }
  });

  it('starts the app on its ground, and every other page on paper', () => {
    history.replaceState(null, '', '/w/acme/today');
    runInit({}, false);
    expect(document.documentElement.hasAttribute('data-frame')).toBe(true);
    history.replaceState(null, '', '/login');
    runInit({}, false);
    expect(document.documentElement.hasAttribute('data-frame')).toBe(false);
  });

  // The desktop's smoke test caught the paper in a window that had only just opened (#83).
  it('starts the desktop app on its ground, on the page it opens with too, and a browser there on paper', () => {
    const root = document.documentElement;
    history.replaceState(null, '', '/');
    runInit({}, false);
    expect(root.hasAttribute('data-frame')).toBe(false);
    vi.stubGlobal('__KRNL_LOCAL__', { platform: 'linux' });
    runInit({}, false);
    expect(root.hasAttribute('data-frame')).toBe(true);
    // The public documents are paper wherever they are read.
    history.replaceState(null, '', '/terms');
    runInit({}, false);
    expect(root.hasAttribute('data-frame')).toBe(false);
    root.removeAttribute('style');
    delete root.dataset.desktop;
    delete root.dataset.platform;
  });

  it('keeps an explicit choice and the atlas.theme key', () => {
    expect(runInit({ 'atlas.theme': 'light' }, true).dark).toBe(false);
    expect(runInit({ 'atlas.theme': 'dark' }, false).dark).toBe(true);
    expect(runInit({ 'atlas.theme': 'system' }, true).dark).toBe(true);
    runInit({ 'atlas.theme': 'system' }, false);
    expect(document.documentElement.dataset.themeId).toBe(light.id);
  });

  it('paints a theme as it is now, and never one that is gone', () => {
    runInit({ 'atlas.theme': 'removed' }, false);
    expect(document.documentElement.dataset.themeId).toBe(mixed.id);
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
