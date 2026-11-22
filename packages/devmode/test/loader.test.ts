import fs from 'node:fs';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loaderOptions } from '../scripts/loader-options.mjs';
import { startDevmode } from '../src/loader.js';
import { OVERLAY_INTEGRITY, OVERLAY_ORIGIN, OVERLAY_PATH } from '../src/pinned.js';

// The loader only needs a few browser parts, so a small stand-in tests its decisions without a browser.
// The behaviour in a real browser (redirects, the shortcut after a navigation, a refused file) is in the verify
// skill: .claude/skills/verify/features/devmode/open.mjs.
const SITE = 'abcdefghijklmnop1234';
type Fake = { src?: string; integrity?: string; crossOrigin?: string; removed?: boolean; onload?: () => void; onerror?: () => void; remove(): void };
type Handler = (e: unknown) => void;

let scripts: Fake[];
let storage: Map<string, string>;
let listeners: Map<string, Set<Handler>>;
const g = globalThis as Record<string, unknown>;
const NAMES = ['window', 'location', 'sessionStorage', 'document', 'addEventListener', 'removeEventListener', '__krnlDevmode'];

beforeEach(() => {
  scripts = [];
  storage = new Map();
  listeners = new Map();
  g.window = globalThis;
  g.location = { hash: '' };
  g.sessionStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  g.document = {
    createElement: () => {
      const s: Fake = { remove: () => void (s.removed = true) };
      return s;
    },
    head: { append: (s: Fake) => void scripts.push(s) },
  };
  g.addEventListener = (type: string, fn: Handler) => void listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));
  g.removeEventListener = (type: string, fn: Handler) => void listeners.get(type)?.delete(fn);
});
afterEach(() => {
  startDevmode({ site: '' })(); // stops whatever a test started
  for (const n of NAMES) delete g[n];
});

const fire = (type: string, e: unknown = {}) => [...(listeners.get(type) ?? [])].forEach((fn) => fn(e));
const key = (over: Record<string, unknown> = {}) => {
  const e = { altKey: true, shiftKey: true, metaKey: false, ctrlKey: false, code: 'KeyK', prevented: false, preventDefault() { this.prevented = true; }, ...over };
  fire('keydown', e);
  return e;
};
const page = () => g.__krnlDevmode as { site: string; base: string; build?: string; mount?: string; toggle?: (on?: boolean) => void } | undefined;
/** The overlay starting: it leaves `toggle` on the config the loader gave it and the script's load event fires. */
const overlayStarts = () => {
  const calls: (boolean | undefined)[] = [];
  page()!.toggle = (on) => void calls.push(on);
  scripts.at(-1)!.onload?.();
  return calls;
};

describe('the loader, until dev mode is asked for', () => {
  it('adds nothing to the page and writes nothing', () => {
    startDevmode({ site: SITE });
    expect(scripts).toHaveLength(0);
    expect(storage.size).toBe(0);
    expect(page()).toBeUndefined();
    expect([...listeners.keys()].sort()).toEqual(['hashchange', 'keydown']);
  });

  it('does nothing without a window, and for a site or origin that cannot be right', () => {
    for (const n of NAMES) delete g[n];
    expect(() => startDevmode({ site: SITE })()).not.toThrow();
    g.window = globalThis;
    g.addEventListener = () => expect.unreachable('it listened');
    for (const bad of [{ site: 'x' }, { site: 'ABCDEFGHIJKLMNOP1234' }, { site: SITE, origin: 'https://os.krnl.studio/api' }, { site: SITE, origin: 'javascript:alert(1)' }, { site: SITE, origin: '//os.krnl.studio' }]) {
      expect(() => startDevmode(bad)).not.toThrow();
    }
  });
});

describe('opening dev mode', () => {
  it('adds the one pinned file with its hash, from the address #krnl', () => {
    g.location = { hash: '#krnl' };
    startDevmode({ site: SITE, build: 'abc1234', mount: '/m' });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatchObject({ src: OVERLAY_ORIGIN + OVERLAY_PATH, integrity: OVERLAY_INTEGRITY, crossOrigin: 'anonymous' });
    expect(OVERLAY_INTEGRITY).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);
    expect(page()).toEqual({ site: SITE, base: OVERLAY_ORIGIN, build: 'abc1234', mount: '/m' });
    expect(storage.get('krnl.devmode')).toBe(SITE);
  });

  it('keeps the member endpoint separate from the pinned overlay', () => {
    g.location = { hash: '#krnl' };
    startDevmode({ site: SITE, memberOrigin: 'https://home.example.test' });
    expect(scripts[0]).toMatchObject({ src: OVERLAY_ORIGIN + OVERLAY_PATH, integrity: OVERLAY_INTEGRITY, crossOrigin: 'anonymous' });
    expect(page()).toMatchObject({ site: SITE, base: 'https://home.example.test', member: true });
  });

  it('refuses invalid member origins without falling back to the hosted app', () => {
    g.location = { hash: '#krnl' };
    for (const memberOrigin of ['http://home.example.test', 'https://home.example.test/', 'https://user@home.example.test', 'null']) {
      startDevmode({ site: SITE, memberOrigin });
      expect(scripts).toHaveLength(0);
      expect(page()).toBeUndefined();
    }
  });

  it('reads #krnl among other parts of the hash, and not inside a word', () => {
    for (const [hash, opens] of [['#a&krnl', true], ['#krnl&b', true], ['#krnl', true], ['#krnlx', false], ['#xkrnl', false], ['#krnl=1', false]] as const) {
      g.location = { hash };
      startDevmode({ site: SITE });
      expect(scripts.length > 0, hash).toBe(opens);
      delete g.__krnlDevmode;
      scripts = [];
      storage.clear();
    }
  });

  it('opens when this tab had it open, on a page that dropped the hash', () => {
    storage.set('krnl.devmode', SITE);
    startDevmode({ site: SITE });
    expect(scripts).toHaveLength(1);
  });

  it('does not open for another site\'s memory', () => {
    storage.set('krnl.devmode', 'zzzzzzzzzzzzzzzzzzzz');
    startDevmode({ site: SITE });
    expect(scripts).toHaveLength(0);
  });

  it('opens when the address changes to #krnl, and shows it again if it was closed', () => {
    startDevmode({ site: SITE });
    g.location = { hash: '#krnl' };
    fire('hashchange');
    expect(scripts).toHaveLength(1);
    const calls = overlayStarts();
    g.location = { hash: '#other' };
    fire('hashchange');
    g.location = { hash: '#krnl' };
    fire('hashchange');
    // Always "show", never "flip": a hash cannot close dev mode.
    expect(calls).toEqual([true]);
    expect(scripts).toHaveLength(1);
  });

  it('opens on Alt+Shift+K, and the same keys again flip it', () => {
    startDevmode({ site: SITE });
    const first = key();
    expect(first.prevented).toBe(true);
    expect(scripts).toHaveLength(1);
    const calls = overlayStarts();
    key();
    key();
    expect(calls).toEqual([undefined, undefined]);
    expect(scripts).toHaveLength(1);
  });

  it('leaves every other key to the app', () => {
    startDevmode({ site: SITE });
    for (const over of [{ altKey: false }, { shiftKey: false }, { metaKey: true }, { ctrlKey: true }, { code: 'KeyP' }]) {
      expect(key(over).prevented).toBe(false);
    }
    expect(scripts).toHaveLength(0);
  });

  it('asks again while the file is still arriving without adding a second', () => {
    startDevmode({ site: SITE });
    key();
    key();
    g.location = { hash: '#krnl' };
    fire('hashchange');
    expect(scripts).toHaveLength(1);
  });

  it('takes another KRNL OS as an origin, with the same hash', () => {
    g.location = { hash: '#krnl' };
    startDevmode({ site: SITE, origin: 'http://127.0.0.1:5428' });
    expect(scripts[0]).toMatchObject({ src: `http://127.0.0.1:5428${OVERLAY_PATH}`, integrity: OVERLAY_INTEGRITY });
    expect(page()?.base).toBe('http://127.0.0.1:5428');
  });
});

describe('when the file does not arrive', () => {
  it('forgets it all when the browser refuses the file, so the next ask tries again', () => {
    startDevmode({ site: SITE });
    key();
    expect(storage.get('krnl.devmode')).toBe(SITE);
    scripts[0].onerror?.();
    expect(scripts[0].removed).toBe(true);
    expect(storage.has('krnl.devmode')).toBe(false);
    expect(page()).toBeUndefined();
    key();
    expect(scripts).toHaveLength(2);
  });

  it('forgets it when the file ran but dev mode did not start', () => {
    // As when the overlay finds a <krnl-devmode> already on the page: it does not start, so it leaves no toggle.
    startDevmode({ site: SITE });
    key();
    scripts[0].onload?.();
    expect(page()).toBeUndefined();
    expect(storage.size).toBe(0);
    key();
    expect(scripts).toHaveLength(2);
  });
});

describe('listening', () => {
  it('starting again replaces the listeners rather than doubling them', () => {
    startDevmode({ site: SITE });
    startDevmode({ site: SITE });
    expect(listeners.get('keydown')?.size).toBe(1);
    key();
    expect(scripts).toHaveLength(1);
  });

  it('stops when told to', () => {
    const stop = startDevmode({ site: SITE });
    stop();
    expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
  });

  it('starting again keeps an open dev mode and shows it', () => {
    g.location = { hash: '#krnl' };
    startDevmode({ site: SITE });
    const calls = overlayStarts();
    startDevmode({ site: SITE });
    expect(scripts).toHaveLength(1);
    expect(calls).toEqual([true]);
  });
});

describe('what the loader may touch', () => {
  // "It reads nothing from the page and sends nothing": its only reads are the address's hash, its own
  // sessionStorage key and, for the script, its own data attributes. A tripwire for accidents, read from the
  // source with comments left out: it is not a proof, since a name built from pieces would pass.
  const code = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const FORBIDDEN =
    /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|indexedDB|cookie|referrer|title|body|querySelector\w*|getElement\w*|innerHTML|outerHTML|innerText|textContent|navigator|history|eval|importScripts|Worker)\b|new Function|import\(/;

  it('names none of the usual ways to read the page or send anything', () => {
    for (const file of ['loader.ts', 'script.ts']) expect(code(file).match(FORBIDDEN)?.[0], file).toBeUndefined();
  });
});

describe('the prebuilt script', () => {
  it('is one classic script with the pinned constants, and nothing that loads or runs other code', async () => {
    const { outputFiles } = await build({ ...loaderOptions, write: false, outdir: 'out' });
    const code = outputFiles?.[0]?.text ?? '';
    expect(code).not.toBe('');
    expect(code).toContain(OVERLAY_INTEGRITY);
    expect(code).toContain(OVERLAY_PATH);
    expect(code).not.toMatch(/^\s*(import|export)\b/m);
    expect(code).not.toMatch(/\b(eval|importScripts|XMLHttpRequest|fetch|sendBeacon|WebSocket|localStorage|cookie)\b|new Function|import\(/);
  });
});
