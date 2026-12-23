// @vitest-environment happy-dom
import { declarations, theme as fixed } from './themeDeclarations';
import { compile } from 'tailwindcss';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme } from '../src/lib/theme';
import { Button } from '../src/components/ui/button';
import { readTheme } from '../src/components/intelligent-ui/widgetBridge';
import { dark, light, shipped } from '../src/theme/builtins';
import { isTheme, spaceFor } from '../src/theme/contract';
import { checkContrast } from '../src/theme/contrast';
import { applyTheme, resolveTheme, subscribeTheme, readChoice, saveChoice, paintOnStart } from '../src/theme/resolver';
import { variables } from '../src/theme/variables';
import baseline from './fixtures/theme-e6dfcd5c.json';

// Every @theme, :root and .dark variable from e6dfcd5c, with references expanded.
// Include the static grid, motion and aliases that Tailwind reads from index.css.
describe.each(shipped.themes)('$id', (theme) => {
  it('still resolves every historical variable', () => {
    const tokens = { ...fixed, ...variables(theme) };
    function expand(v: string): string {
      return v.replace(/var\((--[\w-]+)\)/g, (_, k: string) => expand(tokens[k]));
    }
    for (const [name, value] of Object.entries(baseline[theme.appearance])) {
      const resolved = expand(tokens[name]);
      expect(resolved, name).toBeTruthy();
      if (/^--(h-|dur-|ease-|font-)/.test(name)) expect(resolved, name).toBe(value);
    }
  });
  it('keeps menu text and focus legible on the floating frame surface', () => {
    const { frame } = theme.values;
    const surface = { ...frame, surfaces: { ...frame.surfaces, bg: frame.surfaces.floating } };
    expect(checkContrast(surface).map(({ pair }) => pair)).toEqual(['line/bg']);
  });
  it('round trips as version 2 JSON', () => expect(isTheme(JSON.parse(JSON.stringify(theme)))).toBe(true));
  it.each(['frame', 'page'] as const)('meets text and control contrast on %s', (surface) => {
    // The line is a decorative divider. Interactive boundaries use border or input.
    const palette = theme.values[surface];
    expect(checkContrast(palette).map(({ pair }) => pair)).toEqual(['line/bg']);
  });
});

it.each([
  'url(https://example.com)',
  'var(--ink)',
  'calc(1px)',
  'red',
  'currentColor',
  '#123456; color:red',
  'rgb(256 0 0 / 1)',
  'rgb(0 0 0 / 1.2)',
  '</style>',
  42,
  null,
])('rejects unsafe colour %s', (value) => {
  const theme = structuredClone(light);
  Object.assign(theme.values.frame.text, { fg: value });
  expect(isTheme(theme)).toBe(false);
});
it('requires complete palettes, known fields, bounded dimensions and bundled faces', () => {
  const { values } = light;
  for (const patch of [
    { version: 3 },
    { id: 'bad id' },
    { id: 'system' },
    { name: 'url(bad)' },
    { appearance: 'system' },
    { pair: light.id },
    { values: { page: values.page } },
    ...[
      { frame: values.page.text },
      { shape: { ...values.shape, control: -1 } },
      { shape: { ...values.shape, panel: 33 } },
      { type: { ...values.type, body: Infinity } },
      { type: { ...values.type, sans: 'Arial' } },
      { type: { ...values.type, body: '13px' } },
    ].map((change) => ({ values: { ...values, ...change } })),
  ])
    expect(isTheme({ ...light, ...patch })).toBe(false);
});

it('applies shipped, workspace, personal and device layers in order', () => {
  const defaults = { systemDark: true, registry: { ...shipped, defaultChoice: light.id } };
  const workspace = { ...defaults, workspace: dark };
  const personal = { ...workspace, personal: light };
  expect(resolveTheme(defaults)).toBe(light);
  expect(resolveTheme(workspace)).toBe(dark);
  expect(resolveTheme(personal)).toBe(light);
  expect(resolveTheme({ ...personal, device: dark })).toBe(dark);
  expect(resolveTheme({ ...workspace, personal: 'system', systemDark: false })).toBe(light);
  expect(resolveTheme({ ...workspace, personal: 'system', systemDark: true })).toBe(dark);
  expect(resolveTheme({ ...workspace, personal: 'light', systemDark: true })).toBe(light);
});
it('publishes changed values once, including a change within one appearance', () => {
  applyTheme(light);
  const fn = vi.fn();
  const stop = subscribeTheme(fn);
  const changed = structuredClone(light);
  changed.values.page.text.fg = '#123456';
  applyTheme(changed);
  expect(readTheme().tokens['--foreground']).toBe('#123456');
  applyTheme(changed);
  applyTheme(dark);
  stop();
  applyTheme(light);
  expect(fn).toHaveBeenCalledTimes(2);
});
it('keeps the widget font fallbacks and historical radii', () => {
  applyTheme(dark);
  expect(readTheme().tokens).toMatchObject({
    '--radius-md': '7px',
    '--radius-xl': '10px',
    '--text-md': '0.9375rem',
    '--font-sans': "'Geist Variable', 'Geist', ui-sans-serif, system-ui, sans-serif",
  });
});
it('a shared button reads the closest surface in a mixed theme', async () => {
  const mixed = { ...light, values: { ...light.values, frame: dark.values.frame } };
  const compiler = await compile('@theme inline {' + declarations + '} @tailwind utilities;');
  const utilities = document.head.appendChild(document.createElement('style'));
  utilities.textContent = compiler.build(['bg-foreground', 'text-background']);
  applyTheme(mixed);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(() =>
      root.render(
        <div data-surface="frame">
          <Button>Frame</Button>
          <div data-surface="page">
            <Button>Page</Button>
          </div>
        </div>,
      ),
    );
    const [a, b] = host.querySelectorAll('button');
    expect(a.classList.contains('bg-foreground')).toBe(true);
    expect(getComputedStyle(a).color).toBe(dark.values.frame.surfaces.bg);
    expect(getComputedStyle(b).color).toBe(light.values.page.surfaces.bg);
    expect(getComputedStyle(a).backgroundColor).toBe(dark.values.frame.text.fg);
    expect(getComputedStyle(b).backgroundColor).toBe(light.values.page.text.fg);
    expect(getComputedStyle(document.documentElement).getPropertyValue('--sidebar')).toBe(
      dark.values.frame.surfaces.bg,
    );
  } finally {
    await act(() => root.unmount());
    host.remove();
    utilities.remove();
    vi.unstubAllGlobals();
    applyTheme(light);
  }
});

it('chooses, stores and paints a third registered theme without new settings logic', () => {
  const third = { ...light, id: 'third', values: { ...light.values, frame: dark.values.frame } };
  const registry = {
    themes: [light, dark, third],
    defaultChoice: third.id,
    system: { light: third.id, dark: dark.id },
  };
  saveChoice('third', registry);
  expect(localStorage.getItem('atlas.theme')).toBe('third');
  const personal = readChoice(registry);
  expect(resolveTheme({ registry, personal, systemDark: true })).toBe(third);
  paintOnStart(true, registry);
  const root = getComputedStyle(document.documentElement);
  expect(root.getPropertyValue('--sidebar')).toBe(dark.values.frame.surfaces.bg);
  expect(root.getPropertyValue('--background')).toBe(light.values.page.surfaces.bg);
  expect(resolveTheme({ registry, personal: 'system', systemDark: false })).toBe(third);
  expect(resolveTheme({ registry, personal: 'removed', systemDark: true })).toBe(third);
  expect(readChoice()).toBe(shipped.defaultChoice);
  expect(saveChoice('removed')).toBe(shipped.defaultChoice);
  localStorage.clear();
});

it('follows system changes until a registered id is chosen in the provider', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  const previous = shipped.themes;
  const third = { ...light, id: 'extra', values: { ...light.values, frame: dark.values.frame } };
  shipped.themes = [...previous, third];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => media);
  localStorage.clear();
  saveChoice('system');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  function Picker() {
    const { theme, setTheme } = useTheme();
    return <Button onClick={() => setTheme(third.id)}>{theme}</Button>;
  }
  const switchDevice = (matches: boolean) => {
    media.matches = matches;
    media.dispatchEvent(new Event('change'));
  };
  try {
    await act(() =>
      root.render(
        <ThemeProvider>
          <Picker />
        </ThemeProvider>,
      ),
    );
    expect(readTheme().mode).toBe('light');
    await act(() => switchDevice(true));
    expect(readTheme().mode).toBe('dark');
    await act(() => host.querySelector('button')!.click());
    expect(host.textContent).toBe('extra');
    expect(readChoice()).toBe('extra');
    expect(readTheme().mode).toBe('light');
    await act(() => switchDevice(false));
    await act(() => switchDevice(true));
    expect(readTheme().mode).toBe('light');
  } finally {
    await act(() => root.unmount());
    host.remove();
    shipped.themes = previous;
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});

describe.each(shipped.themes)('density in $id', (theme) => {
  it.each(['frame', 'page'] as const)('shares the same work, window and touch steps on the %s', (surface) => {
    const vars = variables(theme, surface);
    const px = (key: string) => Number.parseFloat(vars['--' + key]) * 16;
    expect(['header', 'footer', 'row', 'detail', 'button', 'hit', 'tile'].map((role) => px('work-' + role))).toEqual([
      48, 36, 40, 52, 32, 32, 28,
    ]);
    expect(['nav', 'status', 'lane-gap', 'keycap-height', 'join', 'corner'].map((role) => px('work-' + role))).toEqual([
      32, 16, 12, 18, 12, 9,
    ]);
    expect(vars['--work-label-weight']).toBe('530');
    expect(px('work-page') + px('work-join')).toBe(22);
    expect(['2xs', 'xs', 'sm', 'base', 'md', 'xl'].map((step) => px('text-' + step))).toEqual([11, 12, 13, 14, 17, 22]);
    expect([px('window-header'), px('window-title'), px('window-section')]).toEqual([58, 34, 22]);
    expect([px('phone-hit'), px('phone-body'), px('phone-body-line')]).toEqual([48, 16, 24]);
  });
});
it('moves work rows and controls with the density and keeps the touch steps', () => {
  const px = (density: 'compact' | 'regular' | 'comfortable', key: string) =>
    Number.parseFloat(variables({ ...light, values: { ...light.values, space: spaceFor(density) } })['--' + key]) * 16;
  for (const [key, regular] of [
    ['work-row', 40],
    ['work-detail', 52],
    ['work-button', 32],
    ['window-row', 36],
  ] as const) {
    expect(px('compact', key), key).toBe(regular - 4);
    expect(px('regular', key), key).toBe(regular);
    expect(px('comfortable', key), key).toBe(regular + 4);
  }
  expect(px('compact', 'phone-hit')).toBe(48);
  expect(px('compact', 'work-header')).toBe(px('comfortable', 'work-header'));
});
it('keeps the cached paint while loading and sends quick changes to the account', async () => {
  const { builtin, cacheAccount, readDevice } = await import('../src/theme/resolver');
  const saved = builtin('dark', 'compact');
  const save = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let state!: ReturnType<typeof useTheme>;
  function Picker() {
    state = useTheme();
    return null;
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  localStorage.clear();
  cacheAccount('studio', saved);
  try {
    await act(() =>
      root.render(
        <ThemeProvider>
          <Picker />
        </ThemeProvider>,
      ),
    );
    const sheet = document.getElementById('krnl-theme')!.firstChild;
    await act(() => state.setAccount({ workspaceId: 'studio', loading: true, save }));
    expect(state.choice).toEqual(saved);
    await act(() => state.setDensity('comfortable'));
    expect(save).toHaveBeenCalledWith(builtin('dark', 'comfortable'));
    expect(readDevice()).toBeUndefined();
    await act(() => state.setAccount({ workspaceId: 'studio', personal: saved, workspace: builtin('light'), save }));
    expect(state.source).toBe('personal');
    expect(document.getElementById('krnl-theme')!.firstChild).toBe(sheet);
    await act(() => state.setDeviceOnly(true));
    await act(() => state.setTheme('mixed'));
    expect(state.source).toBe('device');
    expect(readDevice()).toEqual(builtin('mixed', 'compact'));
    expect(save).toHaveBeenCalledTimes(1);
    await act(() => state.setDeviceOnly(false));
    expect(state.choice).toEqual(saved);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});
