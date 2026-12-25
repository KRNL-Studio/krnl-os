import { light, dark, shipped, type Registry } from './builtins';
import {
  artOf,
  isArtChoice,
  isMotion,
  isTheme,
  readTheme,
  spaceFor,
  isDensity,
  themeId,
  type AppearanceChoice,
  type Theme,
} from './contract';
import { colourChannels } from './serverColours';
import { plainLook, readLook, saveLook, withLook, type Look } from './look';
import { rules, sizes } from './variables';
import type { ConvexReactClient } from '../backend/client';
import type { Backdrop } from '../world/backdrop';
import { world, type World } from './world';

export const KEY = 'atlas.theme';

function choice(value: string | null, registry: Registry) {
  if (value === 'system') return value;
  return registry.themes.find((t) => t.id === value)?.id ?? registry.defaultChoice;
}

export function readChoice(registry = shipped): string {
  try {
    return choice(localStorage.getItem(KEY), registry);
  } catch {
    return registry.defaultChoice;
  }
}

export function saveChoice(value: string, registry = shipped): string {
  const next = choice(value, registry);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* A private window can still keep its choice for this visit. */
  }
  return next;
}

export const DEVICE = 'atlas.theme.device.v2';
export const LAST = 'atlas.theme.last.v2';

export function builtin(
  id: string,
  density: AppearanceChoice['density'] = 'regular',
  registry = shipped,
): AppearanceChoice {
  const selected = choice(id, registry);
  const entry = registry.themes.find((t) => t.id === selected);
  return {
    themeId: entry?.id ?? registry.system.light,
    mode: selected === 'mixed' ? 'mixed' : (entry?.appearance ?? 'system'),
    density,
  };
}

export function readPreference(raw: unknown): AppearanceChoice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { themeId: id, mode, density, motion, art, custom } = raw as Partial<AppearanceChoice>;
  if (
    !themeId(id) ||
    !isDensity(density) ||
    (motion !== undefined && !isMotion(motion)) ||
    (art !== undefined && !isArtChoice(art)) ||
    (mode !== 'light' && mode !== 'dark' && mode !== 'system' && mode !== 'mixed')
  )
    return;
  const pref = { themeId: id, mode, density, ...(motion && { motion }), ...(art && { art }) } satisfies AppearanceChoice;
  if (Object.keys(raw).length !== Object.keys(pref).length + Number(custom !== undefined)) return;
  if (custom === undefined) return pref;
  const theme = readTheme(custom);
  if (theme?.id === id) return { ...pref, custom: theme };
}

// Desktop loopback ports have separate web storage. Use the last profile
// choice only until this origin has a value of its own.
type DesktopWindow = Window & {
  __KRNL_LOCAL__?: unknown;
  __KRNL_THEME__?: { device: boolean; preference: unknown };
  __TAURI_INTERNALS__?: { invoke(command: string, args: Record<string, unknown>): Promise<unknown> };
};

function desktopChoice(device: boolean) {
  const desktop = window as DesktopWindow;
  const hint = desktop.__KRNL_THEME__;
  if (desktop.__KRNL_LOCAL__ && hint?.device === device) return readPreference(hint.preference);
}

export function readDevice(registry = shipped) {
  try {
    const raw = localStorage.getItem(DEVICE);
    if (raw) return readPreference(JSON.parse(raw));
    const old = localStorage.getItem(KEY);
    if (old && choice(old, registry) === old) return builtin(old, 'regular', registry);
  } catch {
    /* Storage may be unavailable. */
  }
}

export function saveDevice(value?: AppearanceChoice) {
  delete (window as DesktopWindow).__KRNL_THEME__;
  try {
    if (value) {
      localStorage.setItem(DEVICE, JSON.stringify(value));
      saveChoice(value.mode === 'system' ? 'system' : value.themeId);
    } else {
      localStorage.removeItem(KEY);
      localStorage.removeItem(DEVICE);
    }
  } catch {
    /* Keep the choice for this visit. */
  }
}

// Only the last effective account choice is needed for a cold start. Retain the
// mode so a system change or an updated built-in takes effect before React starts.
export function cacheAccount(workspaceId: string, value: AppearanceChoice) {
  try {
    localStorage.setItem(LAST, JSON.stringify({ workspaceId, value }));
  } catch {
    /* Private window. */
  }
}

export function forgetAccountTheme() {
  delete (window as DesktopWindow).__KRNL_THEME__;
  try {
    localStorage.removeItem(LAST);
    if (readDevice()?.custom) saveDevice();
    const device = readDevice();
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    remember(resolveTheme({ device, systemDark }), !device || device.mode === 'system', device, !!device);
  } catch {
    /* Storage may be unavailable. */
  }
}

export function readAccount() {
  try {
    const cached = JSON.parse(localStorage.getItem(LAST) ?? 'null') as { workspaceId: string; value: unknown } | null;
    if (!cached) return desktopChoice(false);
    const workspaceId = /^\/w\/([^/]+)/.exec(location.pathname)?.[1];
    if (!workspaceId || cached.workspaceId === workspaceId) return readPreference(cached.value);
  } catch {
    /* Ignore a broken cache or disabled storage. */
  }
}

type Layer = Theme | AppearanceChoice;
type Layers = {
  registry?: Registry;
  workspace?: Layer;
  personal?: Layer | string;
  systemDark: boolean;
  device?: Layer;
};

export function resolveTheme({ registry = shipped, workspace, personal, systemDark, device }: Layers): Theme {
  const selected = device ?? personal ?? workspace ?? registry.defaultChoice;
  if (typeof selected !== 'string' && 'version' in selected) return selected;
  const pref = typeof selected === 'string' ? builtin(selected, 'regular', registry) : selected;
  const mode = pref.mode === 'system' ? (systemDark ? 'dark' : 'light') : pref.mode;
  const find = (id?: string) => registry.themes.find((t) => t.id === id);
  const base = pref.custom ?? find(pref.themeId);
  const pair = find(base?.pair);
  const theme =
    mode === 'mixed'
      ? (pref.custom ?? find('mixed') ?? light)
      : base?.appearance === mode
        ? base
        : pair?.appearance === mode
          ? pair
          : (find(registry.system[mode]) ?? (mode === 'dark' ? dark : light));
  if (!pref.motion && !pref.art && pref.density === theme.values.space.density) return theme;
  return {
    ...theme,
    ...(pref.art && { art: { ...artOf(theme), ...pref.art } }),
    values: { ...theme.values, space: spaceFor(pref.density), motion: pref.motion ?? theme.values.motion },
  };
}

export function paintOnStart(systemDark: boolean, registry = shipped): Theme {
  // Copy only an explicit device override to a new port. Its account cache
  // may be filled later, and must not displace that override on reload.
  const override = desktopChoice(true);
  if (override && !readDevice(registry) && !readAccount()) saveDevice(override);
  const theme = resolveTheme({ device: readDevice(registry), personal: readAccount(), registry, systemDark });
  const made = world(theme, colour);
  paint(made, dress(made));
  return theme;
}

/** Safari and the Mac app keep a picture of the words on a sheet that scrolls, and a second one, as large as the sheet, for paper that
 *  the sheet has itself. Other browsers read opaque paper as leave to draw letters more sharply, so there it stays where it is. */
const TWO_PICTURES = typeof CSS !== 'undefined' && !!CSS.supports?.('font', '-apple-system-body');

let painted: Theme | undefined;
/** The colours of a theme are a style sheet. Someone's own text size and corners go on the page itself: to write the sheet again would
 *  match every element to its rules again, at each step of a slider. */
function paint({ theme: made }: World, { theme }: World) {
  const root = document.documentElement;
  root.dataset.themeId = theme.id;
  root.toggleAttribute('data-theme-still', theme.values.motion.still);
  root.dataset.density = theme.values.space.density;
  root.dataset.side = look.side;
  root.dataset.rail = look.words ? 'words' : 'icons';
  root.dataset.art = artOf(theme).print;
  // Someone's own styles may give a sheet other paper, so there it keeps its own.
  root.toggleAttribute('data-paper-under', TWO_PICTURES && !theme.own?.css && !theme.own?.rules);
  root.classList.toggle('dark', theme.appearance === 'dark');
  root.style.colorScheme = theme.appearance;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.values.frame.surfaces.bg);
  for (const [key, value] of Object.entries(sizes(theme.values))) {
    if (theme === made) root.style.removeProperty(key);
    else if (root.style.getPropertyValue(key) !== value) root.style.setProperty(key, value);
  }
  let sheet = document.getElementById('krnl-theme');
  if (sheet && painted === made) return;
  if (!isTheme(made)) throw new TypeError('Invalid theme');
  painted = made;
  if (!sheet) {
    sheet = document.createElement('style');
    sheet.id = 'krnl-theme';
    document.head.append(sheet);
  }
  const css = Object.entries(rules(made))
    .map(
      ([selector, vars]) =>
        selector +
        '{' +
        Object.entries(vars)
          .map(([key, value]) => key + ':' + value)
          .join(';') +
        '}',
    )
    .join('\n');
  if (sheet.textContent !== css) sheet.textContent = css;
}

const WORLDS = 'atlas.worlds';

/** The colour of the project in the address, as it was when it was last open here. */
function colourOnStart(): string | null {
  try {
    const id = /^\/w\/[^/]+\/p\/([^/]+)/.exec(location.pathname)?.[1];
    const known = id && (JSON.parse(localStorage.getItem(WORLDS) ?? '{}') as Record<string, unknown>)[id];
    return typeof known === 'string' ? known : null;
  } catch {
    return null;
  }
}

/** Keep every project's colour, so opening one from a link paints its world at once. */
export function rememberWorlds(projects: readonly { _id: string; color: string }[]) {
  try {
    localStorage.setItem(WORLDS, JSON.stringify(Object.fromEntries(projects.map((p) => [p._id, p.color]))));
  } catch {
    /* The page still works without storage. */
  }
}

let look = readLook();
let colour = colourOnStart();
/** What the app wears, before this person's look and the project it is showing. made/wear.ts tries one on. */
export const wearing: {
  chosen?: Theme;
  /** A theme that is being made, or looked at before it is kept. It is on show in place of the chosen one, and nothing remembers it. */
  tried?: Theme;
  /** What hangs a picture in place of the drawing. It comes with made/wear.ts, for the first theme that needs any of it. */
  Backdrop?: typeof Backdrop;
  /** The client of whoever is signed in. */
  client?: Pick<ConvexReactClient, 'action' | 'mutation' | 'isClosed'>;
} = {};
let current: Theme | undefined;
const listeners = new Set<() => void>();
export const tell = () => listeners.forEach((fn) => fn());

export const activeLook = () => look;
export function setLook(next: Partial<Look>) {
  look = { ...look, ...next };
  saveLook(look);
  // The side of the sidebar is not part of a theme, so say so even when the theme is as it was.
  if (!show()) tell();
}

/** Paint the world of a project from its colour, or the theme's own with null. */
export function enterWorld(next: string | null) {
  if (next === colour) return;
  colour = next;
  show();
}

const dressed = new WeakMap<World, { look: Look; world: World }>();
/** In this person's text size and corners. They come last, as no colour depends on them: a slider moves without mixing any again. A
 *  theme that is being made has sizes of its own, which are what it is made with. */
function dress(made: World): World {
  const on = wearing.tried ? plainLook : look;
  let found = dressed.get(made);
  if (found?.look !== on) dressed.set(made, (found = { look: on, world: { ...made, theme: withLook(made.theme, on) } }));
  return found.world;
}

/** What is on show, or what a project of another colour would look like in the same theme. */
export function activeWorld(of: string | null = colour): World {
  return dress(world(wearing.tried ?? wearing.chosen ?? activeTheme(), of));
}

/** Paint what the app wears, and say so if it is not what was on show. */
export function show() {
  const on = wearing.tried ?? wearing.chosen;
  if (!on) return false;
  const made = world(on, colour);
  const { theme } = dress(made);
  paint(made, dress(made));
  if (current && JSON.stringify(current) === JSON.stringify(theme)) return false;
  current = theme;
  tell();
  return true;
}
export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function activeTheme(doc: Document = document) {
  const root = doc.documentElement;
  const fallback = root.classList.contains('dark') ? dark : light;
  const theme =
    doc === document && current?.id === root.dataset.themeId
      ? current
      : shipped.themes.find((t) => t.id === root.dataset.themeId);
  return theme?.appearance === fallback.appearance ? theme : fallback;
}
// Script-free pages can read a host and port specific cookie. A built-in
// needs only its id. Custom colours are numeric and carry no identifiers.
function remember(theme: Theme, system: boolean, preference?: AppearanceChoice, device = false) {
  const custom = preference?.custom;
  const registered = shipped.themes.find((entry) => entry.id === theme.id);
  const id = !registered || custom?.id === theme.id ? shipped.system[theme.appearance] : registered.id;
  const palette = custom && (system || custom.id === theme.id) ? colourChannels(custom) : undefined;
  const desktop = window as DesktopWindow;
  if (desktop.__KRNL_LOCAL__) {
    const choice = { system, id, ...(preference && { preference, device }), ...(palette && { palette }) };
    void desktop.__TAURI_INTERNALS__?.invoke('remember_theme', { choice }).catch(() => {});
  }
  try {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    const value = palette && custom ? `${system ? 'auto-' : ''}${custom.appearance}.${palette}` : id;
    document.cookie = `krnl-theme-${location.port || 0}=${value}; Path=/; Max-Age=${system && !palette ? 0 : 31536000}; SameSite=Lax${secure}`;
  } catch {
    // With cookies disabled, script-free pages follow the device.
  }
}

export function applyTheme(theme: Theme, system = false, preference?: AppearanceChoice, device = false) {
  wearing.chosen = theme;
  remember(theme, system, preference, device);
  show();
}
