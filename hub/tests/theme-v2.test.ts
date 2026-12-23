// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { dark, light, mixed, shipped } from '../src/theme/builtins';
import { artOf, motionPresets, isTheme, quietArt, readTheme, spaceFor, type ArtChoice, type Density } from '../src/theme/contract';
import { checkContrast } from '../src/theme/contrast';
import {
  applyTheme,
  builtin,
  cacheAccount,
  forgetAccountTheme,
  readAccount,
  readDevice,
  paintOnStart,
  readPreference,
  resolveTheme,
  saveDevice,
} from '../src/theme/resolver';
import { prefersReducedMotion } from '../src/lib/motion';
import { variables } from '../src/theme/variables';
import cases from './fixtures/theme-cases.json';
import legacy from './fixtures/theme-v1.json';
import linen from './fixtures/theme-v2.json';

afterEach(() => localStorage.clear());

it('reads the same version 1 and version 2 files as the core', () => {
  expect(isTheme(legacy)).toBe(true);
  expect(readTheme(legacy)).toEqual(linen);
  expect(readTheme(linen)).toEqual(linen);
  expect(readTheme({ ...legacy, values: light.values })).toBeNull();
  expect(readTheme({ ...linen, values: legacy.values })).toBeNull();
});
it.each(cases)('checks %s with %s against the shared contract', (path, replacement, valid) => {
  const theme = structuredClone(linen);
  const keys = String(path).slice(1).split('/');
  const field = keys.pop()!;
  const parent = keys.reduce<Record<string, unknown>>((v, k) => v[k] as Record<string, unknown>, theme);
  parent[field] = replacement;
  // The core refuses a field it does not know. The app shows the rest, as a theme may come from a later one.
  expect(isTheme(theme)).toBe(valid || path === '/extra');
});
it.each(shipped.themes)('falls short only on the decorative line in $name', (theme) => {
  const result = checkContrast(theme);
  expect(result.map((f) => f.pair)).toEqual(['frame.line/bg', 'page.line/bg']);
  expect(result.every((f) => f.ratio >= 1 && f.ratio < f.minimum)).toBe(true);
});
it('reports the region, role, surface and measured contrast after compositing', () => {
  const theme = structuredClone(mixed);
  theme.values.frame.text.faint = theme.values.frame.surfaces.raised;
  theme.values.page.text.fg = theme.values.page.surfaces.floating;
  theme.values.page.controls.selected = 'rgb(0 0 0 / 0.5)';
  const result = checkContrast(theme);
  expect(result).toContainEqual({ pair: 'frame.icon/raised', minimum: 3, ratio: 1 });
  expect(result).toContainEqual({ pair: 'page.fg/floating', minimum: 4.5, ratio: 1 });
  expect(result).toContainEqual({ pair: 'page.display/floating', minimum: 3, ratio: 1 });
  expect(result.find((f) => f.pair === 'page.fg/selected/bg')?.ratio).toBeCloseTo(3.9);
});
it('takes shadow geometry and colour independently from each surface', () => {
  const theme = structuredClone(mixed);
  // Graphite floats on its own ground, edge only. Paper casts the same shadow as the white page.
  const shadow = (vars: Record<string, string>) => vars['--elev-popover'];
  expect(shadow(variables(theme, 'frame'))).toBe(shadow(variables(dark, 'frame')));
  expect(shadow(variables(theme))).toBe(shadow(variables(light)));
  theme.values.depth.page.shade = { x: -2, y: 4, blur: 10, spread: -1, colour: '#123456' };
  expect(variables(theme)['--elev-float']).toContain('-2px 4px 10px -1px #123456');
});
it.each(['compact', 'regular', 'comfortable'] as Density[])('applies %s across all four layers', (density) => {
  const workspace = builtin('mixed', density);
  const personal = builtin('system', density);
  const device = builtin('light', density);
  const defaults = { systemDark: true };
  expect(resolveTheme(defaults)).toBe(mixed);
  expect(resolveTheme({ ...defaults, workspace }).id).toBe('mixed');
  expect(resolveTheme({ ...defaults, workspace, personal }).id).toBe('dark');
  const theme = resolveTheme({ ...defaults, workspace, personal, device });
  expect(theme.id).toBe('light');
  expect(theme.values.space).toEqual(spaceFor(density));
  expect(isTheme(theme)).toBe(true);
});
it('paints the cached custom choice before the network and leaves an agreeing sheet alone', () => {
  const choice = readPreference({ themeId: 'linen', mode: 'light', density: 'comfortable', custom: legacy })!;
  cacheAccount('test', choice);
  paintOnStart(true);
  expect(document.documentElement.dataset.themeId).toBe('linen');
  expect(document.documentElement.dataset.density).toBe('comfortable');
  const sheet = document.querySelector('#krnl-theme')!;
  const text = sheet.firstChild;
  applyTheme(resolveTheme({ personal: choice, systemDark: true }));
  expect(sheet.firstChild).toBe(text);
  saveDevice(builtin('mixed', 'compact'));
  paintOnStart(true);
  expect(document.documentElement.dataset.themeId).toBe('mixed');
  expect(document.documentElement.dataset.density).toBe('compact');
  saveDevice();
  paintOnStart(true);
  expect(document.documentElement.dataset.themeId).toBe('linen');
});

it.each([
  ['calm', '80ms', '120ms', '160ms', '280ms', '440ms', '2px', '20px', '0.99'],
  ['standard', '100ms', '150ms', '200ms', '350ms', '550ms', '4px', '40px', '0.98'],
  ['lively', '115ms', '172.5ms', '230ms', '402.5ms', '632.5ms', '5px', '50px', '0.975'],
  ['still', '0.01ms', '0.01ms', '0.01ms', '0.01ms', '0.01ms', '0px', '0px', '1'],
] as const)('renders the %s preset', (key, fast, base, slow, long, fold, rise, sheet, pop) => {
  const personal = { ...builtin('mixed'), motion: motionPresets[key] };
  const theme = resolveTheme({ personal, systemDark: false });
  const vars = variables(theme);
  expect(vars).toMatchObject({
    '--dur-fast': fast,
    '--dur-base': base,
    '--dur-slow': slow,
    '--dur-long': long,
    '--dur-fold': fold,
    '--dist-rise': rise,
    '--dist-sheet': sheet,
    '--scale-pop': pop,
  });
  expect(vars).not.toHaveProperty('--dur-pulse');
  applyTheme(theme);
  expect(prefersReducedMotion()).toBe(key === 'still');
  applyTheme(light);
});
it('caps durations and allows fades without travel', () => {
  const theme = structuredClone(dark);
  theme.values.motion = { tempo: 1.5, distance: 0, still: false };
  expect(variables(theme)).toMatchObject({
    '--dur-slow': '250ms',
    '--dur-base': '225ms',
    '--dur-long': '450ms',
    '--dur-fold': '700ms',
    '--dist-rise': '0px',
    '--dist-sheet': '0px',
    '--scale-pop': '1',
  });
});
it('upgrades a version 1 preference and rejects invalid overrides', () => {
  const value = { ...builtin('light'), themeId: 'linen', custom: legacy };
  const personal = readPreference(value);
  expect(resolveTheme({ personal, systemDark: true }).values.motion).toEqual(motionPresets.standard);
  expect(readPreference({ ...value, motion: { ...motionPresets.standard, tempo: 2 } })).toBeUndefined();
  expect(readPreference({ ...value, extra: true })).toBeUndefined();
});

it('drops private values at sign out and keeps a built-in device choice', () => {
  const pref = readPreference({ themeId: 'linen', mode: 'light', density: 'compact', custom: legacy })!;
  saveDevice(pref);
  cacheAccount('home', pref);
  expect(readAccount()).toEqual(pref);
  expect(readDevice()).toEqual(pref);
  forgetAccountTheme();
  expect(readAccount()).toBeUndefined();
  expect(readDevice()).toBeUndefined();
  saveDevice(builtin('dark'));
  forgetAccountTheme();
  expect(readDevice()).toEqual(builtin('dark'));
});

it('checks the ink on status badges and outline badges', () => {
  const theme = structuredClone(dark);
  theme.values.page.actions.strong = theme.values.page.controls.divider;
  theme.values.frame.data.category2Ink = theme.values.frame.surfaces.card;
  const failed = checkContrast(theme).map((f) => f.pair);
  expect(failed).toContain('page.todo/divider');
  expect(failed).toContain('frame.category2Ink/card');
});

describe('how much art there is', () => {
  const at = (id: string, art?: ArtChoice) => resolveTheme({ personal: { ...builtin(id), ...(art && { art }) }, systemDark: false });
  it('is Quiet for a theme that says nothing, however old it is', () => {
    expect(artOf(readTheme(linen)!)).toEqual(quietArt);
    expect(artOf(readTheme(legacy)!)).toEqual(quietArt);
    expect(quietArt.print).toBe('quiet');
  });
  it('is Quiet in the theme everyone starts with, and off in Plain, light and dark', () => {
    expect(artOf(resolveTheme({ systemDark: false })).print).toBe('quiet');
    for (const id of ['plain', 'plain-dark']) expect(artOf(at(id))).toMatchObject({ print: 'off', colours: 'off' });
    expect(resolveTheme({ personal: { ...builtin('plain'), mode: 'system' }, systemDark: true }).id).toBe('plain-dark');
  });
  it('goes by what a person turned up or down, on any theme', () => {
    expect(artOf(at('mixed', { print: 'full' }))).toEqual({ ...quietArt, print: 'full' });
    expect(artOf(at('plain', { print: 'quiet' }))).toEqual({ print: 'quiet', colours: 'off', drawing: 'krnl' });
    expect(isTheme(at('dark', { colours: 'quiet' }))).toBe(true);
    expect(readPreference({ ...builtin('mixed'), art: { print: 'loud' } })).toBeUndefined();
  });
  it('is on the page before anything is drawn', () => {
    applyTheme(at('plain'));
    expect(document.documentElement.dataset.art).toBe('off');
    applyTheme(at('mixed'));
    expect(document.documentElement.dataset.art).toBe('quiet');
  });
});
