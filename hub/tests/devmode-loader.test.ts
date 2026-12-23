// The hosted loader (/devmode.js, src/devmode/embed/loader.ts), built the way the site serves it and run against a
// small stand-in for the page. KOB-42: a hash-only move to #krnl after dev mode was closed did nothing, and an
// overlay file that did not arrive was remembered, so asking again did nothing either. The same cases in a real
// browser: .claude/skills/verify/features/devmode/open.mjs with DEVMODE_LOADER=hosted.
import path from 'node:path';
import vm from 'node:vm';
import { beforeAll, describe, expect, test } from 'vitest';
import { bundleScript } from '../scripts/devmodeBundle';

const SITE = 'abcdefghijklmnop1234';
const OS = 'https://os.krnl.test';
let code = '';
beforeAll(async () => {
  ({ code } = await bundleScript(path.join(import.meta.dirname, '../src/devmode/embed/loader.ts')));
});

type Fake = { src?: string; async?: boolean; removed?: boolean; onerror?: () => void; remove(): void };
type Config = { site: string; base: string; toggle?: (on?: boolean) => void };

/** A page that includes the snippet, with nothing in this tab's storage unless `stored` is given. */
function page({ hash = '', stored }: { hash?: string; stored?: string } = {}) {
  const scripts: Fake[] = [];
  const storage = new Map<string, string>(stored ? [['krnl.devmode', stored]] : []);
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const location = { hash };
  const g: Record<string, unknown> = {
    location,
    URL,
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
    document: {
      currentScript: { src: `${OS}/devmode.js`, dataset: { site: SITE } },
      createElement: () => {
        const s: Fake = { remove: () => void (s.removed = true) };
        return s;
      },
      head: { appendChild: (s: Fake) => void scripts.push(s) },
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => void listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  };
  g.window = g;
  vm.runInNewContext(code, g);
  const fire = (type: string, e: unknown = {}) => (listeners.get(type) ?? []).forEach((fn) => fn(e));
  return {
    scripts,
    storage,
    config: () => g.__krnlDevmode as Config | undefined,
    moveTo: (to: string) => {
      location.hash = to;
      fire('hashchange');
    },
    shortcut: () => fire('keydown', { altKey: true, shiftKey: true, metaKey: false, ctrlKey: false, code: 'KeyK', preventDefault() {} }),
    /** The overlay starting: it leaves `toggle` on the config the loader gave it. */
    overlayStarts: () => {
      const calls: (boolean | undefined)[] = [];
      (g.__krnlDevmode as Config).toggle = (on) => void calls.push(on);
      return calls;
    },
  };
}

describe('the hosted loader', () => {
  test('adds the overlay on #krnl, and remembers it for the tab', () => {
    const p = page({ hash: '#krnl' });
    expect(p.scripts).toMatchObject([{ src: `${OS}/devmode-overlay.js`, async: true }]);
    expect(p.config()).toMatchObject({ site: SITE, base: OS });
    expect(p.storage.get('krnl.devmode')).toBe(SITE);
  });

  test('adds nothing and writes nothing until it is asked', () => {
    const p = page();
    p.moveTo('#other');
    expect(p.scripts).toHaveLength(0);
    expect(p.storage.size).toBe(0);
    expect(p.config()).toBeUndefined();
  });

  test('shows dev mode when the address changes to #krnl, also after it was closed', () => {
    const p = page();
    p.moveTo('#krnl');
    expect(p.scripts).toHaveLength(1);
    const calls = p.overlayStarts();
    p.moveTo('#elsewhere');
    p.moveTo('#krnl');
    // Always "show", never "flip": the address cannot close dev mode.
    expect(calls).toEqual([true]);
    expect(p.scripts).toHaveLength(1);
  });

  test('the shortcut opens it, and then flips it', () => {
    const p = page();
    p.shortcut();
    expect(p.scripts).toHaveLength(1);
    const calls = p.overlayStarts();
    p.shortcut();
    p.shortcut();
    expect(calls).toEqual([undefined, undefined]);
    expect(p.scripts).toHaveLength(1);
  });

  test('asking again while the file is still arriving adds no second one', () => {
    const p = page();
    p.shortcut();
    p.moveTo('#krnl');
    p.shortcut();
    expect(p.scripts).toHaveLength(1);
  });

  test('forgets an overlay file that did not arrive, so asking again tries again', () => {
    const p = page();
    p.shortcut();
    expect(p.storage.get('krnl.devmode')).toBe(SITE);
    p.scripts[0]!.onerror?.();
    expect(p.scripts[0]!.removed).toBe(true);
    expect(p.storage.has('krnl.devmode')).toBe(false);
    expect(p.config()).toBeUndefined();
    p.moveTo('#krnl');
    expect(p.scripts).toHaveLength(2);
    expect(p.config()).toMatchObject({ site: SITE, base: OS });
  });

  test('opens on a page of a tab that had it open, and not for another site', () => {
    expect(page({ stored: SITE }).scripts).toHaveLength(1);
    expect(page({ stored: 'zzzzzzzzzzzzzzzzzzzz' }).scripts).toHaveLength(0);
  });
});
