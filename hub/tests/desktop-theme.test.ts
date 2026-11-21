// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { syncDesktopTheme } from '../src/lib/desktopTheme';

afterEach(() => vi.unstubAllGlobals());

test('desktop Light and Dark set the native appearance, and System clears it', async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  syncDesktopTheme('dark');
  expect(invoke).not.toHaveBeenCalled();

  vi.stubGlobal('__KRNL_LOCAL__', {});
  await syncDesktopTheme('dark');
  await syncDesktopTheme('light');
  await syncDesktopTheme('system');
  expect(invoke.mock.calls).toEqual([
    ['plugin:app|set_app_theme', { theme: 'dark' }],
    ['plugin:app|set_app_theme', { theme: 'light' }],
    ['plugin:app|set_app_theme', { theme: null }],
  ]);
});
