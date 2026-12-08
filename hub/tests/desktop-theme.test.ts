// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { syncDesktopTheme } from '../src/lib/desktopTheme';
import { ThemeProvider, useTheme } from '../src/lib/theme';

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

test('a desktop window follows the saved theme changes from a second window', async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Appearance() {
    const { theme } = useTheme();
    return createElement('output', null, theme);
  }
  const otherWindow = (value: string, oldValue: string) => {
    // The two webviews share localStorage. The writing webview receives no storage event.
    localStorage.setItem('atlas.theme', value);
    window.dispatchEvent(new StorageEvent('storage', { key: 'atlas.theme', oldValue, newValue: value, storageArea: localStorage }));
  };
  try {
    await act(() => root.render(createElement(ThemeProvider, null, createElement(Appearance))));
    // Nothing saved yet: the window follows the system, and the native window is told to as well.
    expect(host.textContent).toBe('system');
    expect(invoke).toHaveBeenLastCalledWith('plugin:app|set_app_theme', { theme: null });
    await act(() => otherWindow('dark', 'system'));
    expect(host.textContent).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(invoke).toHaveBeenLastCalledWith('plugin:app|set_app_theme', { theme: 'dark' });
    await act(() => otherWindow('system', 'dark'));
    expect(host.textContent).toBe('system');
    expect(invoke).toHaveBeenLastCalledWith('plugin:app|set_app_theme', { theme: null });
  } finally {
    await act(() => root.unmount());
    host.remove();
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    document.documentElement.style.removeProperty('color-scheme');
  }
});
