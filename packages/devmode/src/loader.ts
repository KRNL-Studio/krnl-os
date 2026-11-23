/* The dev mode loader: part of your app, so the code that runs for every visitor is the version you chose.
   It reads nothing from the page and sends nothing. Until someone opens dev mode (#krnl in the address, or
   Alt+Shift+K, Option+Shift+K on a Mac) it only listens for that shortcut and for the address changing.
   Then it adds the overlay: one file that never changes, with its hash, so the browser runs those bytes or nothing. */
import { OVERLAY_INTEGRITY, OVERLAY_ORIGIN, OVERLAY_PATH } from './pinned.js';

export type DevmodeOptions = {
  /** Your site's id, from KRNL OS: the project's Dev mode page. */
  site: string;
  /** Shown on pins: the build or commit this page came from. */
  build?: string;
  /** Where your app serves the handler. Default `/krnl-devmode`. */
  mount?: string;
  /** Another KRNL OS, such as a test instance. The overlay is checked against the same hash. */
  origin?: string;
  /** The member device's public HTTPS origin. The pinned overlay still loads from `origin`. */
  memberOrigin?: string;
};
/** What the overlay reads when it starts; it adds `toggle` once it is running. */
type Page = { site: string; base: string; member?: true; build?: string; mount?: string; toggle?: (on?: boolean) => void };

const KEY = 'krnl.devmode';
const asked = () => /(^|[#&])krnl(&|$)/.test(location.hash);
let stopLast = () => {};

/** Listens for the ways to open dev mode. Returns a function that stops listening. */
function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

export function startDevmode({ site, build, mount, origin = OVERLAY_ORIGIN, memberOrigin }: DevmodeOptions): () => void {
  stopLast();
  if (typeof window === 'undefined' || !/^[a-z0-9]{16,40}$/.test(site) || !/^https?:\/\/[^/?#\s]+$/.test(origin)) return () => {};
  if (memberOrigin !== undefined && !isHttpsOrigin(memberOrigin)) return () => {};
  const w = window as Window & { __krnlDevmode?: Page };
  // Open in this tab: the overlay forgets it when closed from its bar. The loader writes it when asked, so a
  // page that redirects before the overlay arrives (and drops #krnl) still opens it. Private windows may
  // refuse storage: dev mode then lasts until the page changes.
  const memory = (use: (s: Storage) => string | null | void) => {
    try {
      return use(sessionStorage);
    } catch {
      return null;
    }
  };
  const remember = (on: boolean) => memory((s) => (on ? s.setItem(KEY, site) : s.removeItem(KEY)));
  // The address only ever opens dev mode. The shortcut (`flip`) also closes it.
  const open = (flip = false) => {
    const running = w.__krnlDevmode;
    if (running) return running.toggle?.(flip ? undefined : true); // no toggle yet: still loading
    remember(true);
    const page: Page = (w.__krnlDevmode = memberOrigin
      ? { site, base: memberOrigin, member: true, build, mount }
      : { site, base: origin, build, mount });
    const script = document.createElement('script');
    script.src = origin + OVERLAY_PATH;
    script.integrity = OVERLAY_INTEGRITY;
    script.crossOrigin = 'anonymous';
    // A file the browser refused, or one that did not start: forget it all, so the next ask tries again.
    const fail = () => {
      script.remove();
      if (w.__krnlDevmode === page) delete w.__krnlDevmode;
      remember(false);
    };
    script.onload = () => {
      if (!page.toggle) fail();
    };
    script.onerror = fail;
    document.head.append(script);
  };
  const onHash = () => asked() && open();
  const onKey = (e: KeyboardEvent) => {
    if (!e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey || e.code !== 'KeyK') return;
    e.preventDefault();
    open(true);
  };
  if (memory((s) => s.getItem(KEY)) === site || asked()) open();
  addEventListener('hashchange', onHash);
  addEventListener('keydown', onKey, true);
  return (stopLast = () => {
    removeEventListener('hashchange', onHash);
    removeEventListener('keydown', onKey, true);
    stopLast = () => {};
  });
}
