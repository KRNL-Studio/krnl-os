import { workDensity } from '../theme/density';
import { activeTheme, subscribeTheme } from '../theme/resolver';
import { mixed, light, dark } from '../theme/builtins';
import { useEffect, useSyncExternalStore } from 'react';
import { inDesktopWindow } from './locality';

/**
 * The desktop window's own title bar (docs/design/kernel-ui-spec.md 4.1). On a Mac the window has no title bar of
 * its own: the page draws under the traffic lights, so the sidebar's title row keeps 80 px clear for them and is a
 * drag region. Linux and Windows keep the system's decorations, and a browser has none of this.
 *
 * The core says which system it runs on in `__KRNL_LOCAL__.platform` (krnl-desktop main.rs); theme-init.js copies it
 * to `data-platform` and `data-desktop` on <html> before the first paint.
 */
export type Platform = 'macos' | 'linux' | 'windows';

type Local = { platform?: string; windowLabel?: string };
type Internals = { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
type DesktopGlobals = Window & { __KRNL_LOCAL__?: Local; __TAURI_INTERNALS__?: Internals };

/** The system the desktop window runs on, or null in a browser. An older core that does not say is taken as no Mac,
 *  so nothing is reserved for lights that may not be there. */
export function desktopPlatform(): Platform | null {
  if (!inDesktopWindow()) return null;
  const p = (window as DesktopGlobals).__KRNL_LOCAL__?.platform;
  return p === 'macos' || p === 'linux' || p === 'windows' ? p : 'linux';
}

/** Whether the page draws under the Mac's traffic lights: the desktop window on a Mac, not in full screen. */
export function underTrafficLights(platform: Platform | null, fullscreen: boolean): boolean {
  return platform === 'macos' && !fullscreen;
}

/** The title row's height and the room kept for the lights, in CSS px (spec 4.1, 2.7). */
export function titleRow(platform: Platform | null, fullscreen: boolean): { height: 52 | typeof workDensity.metrics.header; lights: 80 | 0 } {
  return underTrafficLights(platform, fullscreen) ? { height: 52, lights: 80 } : { height: workDensity.metrics.header, lights: 0 };
}

/** The window ground, so a resize or a late paint never shows another colour (spec 4.6). */
export const CHROME = { mixed: mixed.values.frame.surfaces.bg, light: light.values.frame.surfaces.bg, dark: dark.values.frame.surfaces.bg } as const;

function invoke(command: string, args?: Record<string, unknown>): Promise<unknown> | null {
  if (!inDesktopWindow()) return null;
  const internals = (window as DesktopGlobals).__TAURI_INTERNALS__;
  if (typeof internals?.invoke !== 'function') return null;
  return internals.invoke(command, args);
}

/* Full screen, read from the window after each resize: the lights leave with the title bar in full screen. */
let fullscreen = false;
const listeners = new Set<() => void>();
let watching = false;

function setFullscreen(next: boolean) {
  if (next === fullscreen) return;
  fullscreen = next;
  document.documentElement.toggleAttribute('data-fullscreen', next);
  for (const l of listeners) l();
}

/** Ask the window whether it is in full screen now. Exported for tests. */
export async function readFullscreen(): Promise<void> {
  const asked = invoke('plugin:window|is_fullscreen');
  if (!asked) return;
  try {
    setFullscreen((await asked) === true);
  } catch {
    // An older core grants no such command: keep the reservation, which is right outside full screen.
  }
}

function watch() {
  if (watching || desktopPlatform() !== 'macos') return;
  watching = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    // Entering full screen animates through several sizes; ask once it settles.
    timer = setTimeout(() => void readFullscreen(), 120);
  });
  void readFullscreen();
}

function subscribe(listener: () => void) {
  watch();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The window's platform and full-screen state, for the title row and the header. */
export function useTitleBar(): { platform: Platform | null; fullscreen: boolean; height: 52 | typeof workDensity.metrics.header; lights: 80 | 0 } {
  const platform = desktopPlatform();
  const full = useSyncExternalStore(subscribe, () => fullscreen, () => false);
  return { platform, fullscreen: full, ...titleRow(platform, full) };
}

/** Keep the native window's ground on the chrome colour of the theme in use, so a resize never flashes. */
export function useWindowGround() {
  useEffect(() => {
    if (!inDesktopWindow()) return;
    let last = '';
    const sync = () => {
      const colour = activeTheme().values.frame.surfaces.bg;
      if (colour === last) return;
      last = colour;
      void invoke('plugin:window|set_background_color', { value: colour })?.catch(() => {});
    };
    sync();
    return subscribeTheme(sync);
  }, []);
}

/** Only for tests: forget the full-screen state. */
export function resetTitleBarForTests() {
  fullscreen = false;
  watching = false;
  listeners.clear();
  document.documentElement.removeAttribute('data-fullscreen');
}
