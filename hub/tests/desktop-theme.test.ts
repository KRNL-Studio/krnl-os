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
    // Mixed uses the page appearance for the native window.
    expect(host.textContent).toBe('mixed');
    expect(invoke).toHaveBeenLastCalledWith('plugin:app|set_app_theme', { theme: 'light' });
    await act(() => otherWindow('system', 'mixed'));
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

test('a change to System reaches the shell even when the resolved colour stays the same', async () => {
  const { applyTheme } = await import('../src/theme/resolver');
  const { mixed, light } = await import('../src/theme/builtins');
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  vi.stubGlobal('__KRNL_LOCAL__', {});
  applyTheme(mixed);
  applyTheme(light);
  applyTheme(light, true);
  expect(invoke.mock.calls).toEqual([
    ['remember_theme', { choice: { system: false, id: 'mixed' } }],
    ['remember_theme', { choice: { system: false, id: 'light' } }],
    ['remember_theme', { choice: { system: true, id: 'light' } }],
  ]);
});

test('script-free pages receive only the built-in id until the person chooses System', async () => {
  const { applyTheme } = await import('../src/theme/resolver');
  const { mixed, light } = await import('../src/theme/builtins');
  const cookie = vi.spyOn(document, 'cookie', 'set');
  try {
    applyTheme(mixed);
    applyTheme(light, true);
    expect(cookie.mock.calls[0][0]).toContain(`krnl-theme-${location.port || 0}=mixed; Path=/; Max-Age=31536000;`);
    expect(cookie.mock.calls[1][0]).toContain('Max-Age=0;');
  } finally {
    cookie.mockRestore();
  }
});

test('Linux keeps the GTK preference that WebKit uses for System', () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  vi.stubGlobal('__KRNL_LOCAL__', { platform: 'linux' });
  syncDesktopTheme('light');
  syncDesktopTheme('dark');
  syncDesktopTheme('system');
  expect(invoke).not.toHaveBeenCalled();
});

test('workspace, account and device paints agree before React and on native and script-free pages', async () => {
  const { builtin, paintOnStart, readAccount, readDevice } = await import('../src/theme/resolver');
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cookie = vi.spyOn(document, 'cookie', 'set');
  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useTheme>;
  function Picker() {
    state = useTheme();
    return null;
  }
  const check = (id: string, device = false) => {
    expect(document.documentElement.dataset.themeId).toBe(id);
    expect(invoke).toHaveBeenCalledWith('remember_theme', {
      choice: { system: false, id, device, preference: builtin(id, 'compact') },
    });
    expect(cookie.mock.calls.at(-1)?.[0]).toContain(`krnl-theme-${location.port || 0}=${id};`);
    const css = document.querySelector('#krnl-theme')!.textContent;
    document.documentElement.removeAttribute('data-theme-id');
    paintOnStart(id !== 'dark');
    expect(document.documentElement.dataset.themeId).toBe(id);
    expect(document.querySelector('#krnl-theme')!.textContent).toBe(css);
    invoke.mockClear();
  };
  localStorage.clear();
  try {
    await act(() => root.render(createElement(ThemeProvider, null, createElement(Picker))));
    const home = { workspaceId: 'studio', workspace: builtin('mixed', 'compact') };
    await act(() => state.setAccount(home));
    check('mixed');
    await act(() => state.setAccount({ ...home, personal: builtin('dark', 'compact') }));
    check('dark');
    await act(() => state.setDeviceOnly(true));
    await act(() => state.setTheme('light'));
    check('light', true);
    expect(readAccount()).toEqual(builtin('dark', 'compact'));
    await act(() => state.setDeviceOnly(false));
    check('dark');
    expect(readDevice()).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    cookie.mockRestore();
    localStorage.clear();
  }
});

test('a change of desktop port keeps an inherited choice below the account and device', async () => {
  const { builtin, cacheAccount, paintOnStart, readDevice, saveDevice } = await import('../src/theme/resolver');
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('__KRNL_THEME__', { device: false, preference: builtin('mixed') });
  try {
    paintOnStart(false);
    expect(document.documentElement.dataset.themeId).toBe('mixed');
    expect(readDevice()).toBeUndefined();
    cacheAccount('studio', builtin('dark'));
    paintOnStart(false);
    expect(document.documentElement.dataset.themeId).toBe('dark');
    saveDevice(builtin('light'));
    paintOnStart(true);
    expect(document.documentElement.dataset.themeId).toBe('light');
  } finally {
    localStorage.clear();
  }
});

test('a custom theme shares only numeric colour channels with script-free pages', async () => {
  const { applyTheme, builtin, forgetAccountTheme } = await import('../src/theme/resolver');
  const { mixed } = await import('../src/theme/builtins');
  const { serverColours } = await import('../src/theme/serverColours');
  const custom = { ...mixed, id: 'personal', name: 'Personal' };
  const cookie = vi.spyOn(document, 'cookie', 'set');
  try {
    applyTheme(custom, false, { ...builtin('mixed'), themeId: custom.id, custom });
    const value = cookie.mock.calls.at(-1)![0].split(';')[0].split('=')[1];
    expect(value).toMatch(/^light\.[a-f0-9]+$/);
    const colours = value.split('.')[1];
    expect(colours.length).toBe(Object.keys(serverColours).length * 10);
    const frame = Object.keys(serverColours).indexOf('canvas') * 10;
    expect(colours.slice(frame, frame + 6)).toBe(custom.values.frame.surfaces.bg.slice(1));
    forgetAccountTheme();
    expect(cookie.mock.calls.at(-1)![0]).toContain('Max-Age=0;');
  } finally {
    cookie.mockRestore();
    localStorage.clear();
  }
});

test('an explicit device override survives the first account response on a new port', async () => {
  const { builtin, cacheAccount, paintOnStart, readDevice } = await import('../src/theme/resolver');
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('__KRNL_THEME__', { device: true, preference: builtin('light') });
  try {
    paintOnStart(true);
    cacheAccount('studio', builtin('dark'));
    paintOnStart(true);
    expect(readDevice()).toEqual(builtin('light'));
    expect(document.documentElement.dataset.themeId).toBe('light');
  } finally {
    localStorage.clear();
  }
});
