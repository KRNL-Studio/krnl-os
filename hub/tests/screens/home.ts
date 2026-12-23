/* The home page for a browser test: built as it ships (scripts/homePage.ts) and answered from memory with the site's own
   headers, so these tests need no core and no server. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import type { Page } from '@playwright/test';
import { build, type Rolldown } from 'vite';
import { homePage } from '../../scripts/homePage';
import { securityHeadersFor } from '../../shared/securityHeaders';
import { test as base } from './app';

const hub = path.resolve(import.meta.dirname, '../..');
const SITE = 'https://home.test';
const headers = securityHeadersFor('/');
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript',
  css: 'text/css',
  avif: 'image/avif',
  png: 'image/png',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  webmanifest: 'application/json',
  woff2: 'font/woff2',
};

type Files = Map<string, string | Uint8Array>;

async function built(): Promise<Files> {
  const { output } = (await build({
    root: hub,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'error',
    plugins: [react(), homePage()],
    resolve: { alias: { '@': path.join(hub, 'src') } },
    build: { write: false, rolldownOptions: { input: ['home.html', 'tests/screens/home/index.html'] } },
  })) as Rolldown.RolldownOutput;
  return new Map(output.map((file) => [`/${file.fileName}`, file.type === 'chunk' ? file.code : file.source]));
}

/** What the page has asked of the browser: read it with `asked(page)`. */
export type Asked = {
  /** Frames asked for, and prints drawn. */
  frames: number;
  draws: number;
  /** Graphics contexts made and still held. */
  contexts: number;
  held: number;
  /** Listeners on the window and the document that are still there. */
  listeners: number;
  /** Everything that moved without a person asking for it. */
  shift: number;
};

type Watched = { asked: Asked; contexts: WebGL2RenderingContext[] };

/** Runs before the page's own scripts. It counts, and lets a slow software renderer draw: the page itself refuses one. */
function watch() {
  const asked = { frames: 0, draws: 0, contexts: 0, held: 0, listeners: 0, shift: 0 };
  const contexts: WebGL2RenderingContext[] = [];
  Object.assign(window, { watched: { asked, contexts } });
  const { requestAnimationFrame } = window;
  window.requestAnimationFrame = (run) => {
    asked.frames++;
    return requestAnimationFrame.call(window, run);
  };
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: object) {
    const gl = getContext.call(this, kind as 'webgl2', { ...options, failIfMajorPerformanceCaveat: false });
    if (gl && kind === 'webgl2') {
      asked.contexts++;
      asked.held++;
      contexts.push(gl);
      // The page also goes by the name of the card.
      const { getParameter } = gl;
      gl.getParameter = (what) => (what === gl.RENDERER ? 'A graphics card' : getParameter.call(gl, what));
      this.addEventListener('webglcontextlost', () => asked.held--);
      this.addEventListener('webglcontextrestored', () => asked.held++);
    }
    return gl;
  } as typeof getContext;
  const { drawArrays } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.drawArrays = function (...args) {
    asked.draws++;
    return drawArrays.apply(this, args);
  };
  for (const target of [window, document]) {
    const kept = new Set<string>();
    const ids = new WeakMap<object, number>();
    let next = 0;
    const key = (name: string, run: unknown, options: unknown) => {
      const to = run as object;
      if (!ids.has(to)) ids.set(to, ++next);
      return `${name} ${ids.get(to)} ${typeof options === 'object' ? !!(options as AddEventListenerOptions)?.capture : !!options}`;
    };
    const { addEventListener, removeEventListener } = target;
    target.addEventListener = (name: string, run: EventListener, options?: AddEventListenerOptions) => {
      if (run && !kept.has(key(name, run, options))) {
        kept.add(key(name, run, options));
        asked.listeners++;
      }
      addEventListener.call(target, name, run, options);
    };
    target.removeEventListener = (name: string, run: EventListener, options?: AddEventListenerOptions) => {
      if (run && kept.delete(key(name, run, options))) asked.listeners--;
      removeEventListener.call(target, name, run, options);
    };
  }
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[])
      if (!entry.hadRecentInput) asked.shift += entry.value;
  }).observe({ type: 'layout-shift', buffered: true });
}

export const asked = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as { watched: Watched }).watched.asked }));

/** Take the graphics card away from the first print, or give it back. */
export const graphicsCard = (page: Page, there: boolean) =>
  page.evaluate((back) => {
    const w = window as unknown as { watched: Watched; card?: WEBGL_lose_context | null };
    w.card ??= w.watched.contexts[0].getExtension('WEBGL_lose_context');
    if (back) w.card!.restoreContext();
    else w.card!.loseContext();
  }, there);

type Home = {
  /** Open the finished page, or (`on`) the one with every promise on. */
  open(options?: { on?: boolean }): Promise<void>;
  /** Answer another page the same way. */
  serve(page: Page): Promise<unknown>;
};

export const test = base.extend<{ home: Home }, { files: Files }>({
  files: [async ({}, use) => use(await built()), { scope: 'worker' }],
  home: async ({ page, files }, use) => {
    const serve = (to: Page) =>
      to.route(`${SITE}/**`, async (route) => {
        const { pathname } = new URL(route.request().url());
        const name = pathname === '/' ? '/home.html' : pathname === '/on' ? '/tests/screens/home/index.html' : pathname;
        const file = files.get(name) ?? (await readFile(path.join(hub, 'public', name)).catch(() => undefined));
        if (file === undefined) return route.fulfill({ status: 404, body: '' });
        return route.fulfill({
          body: typeof file === 'string' ? file : Buffer.from(file),
          headers: { 'content-type': TYPES[name.split('.').pop()!] ?? 'application/octet-stream', ...headers },
        });
      });
    await serve(page);
    await page.addInitScript(watch);
    await use({ serve, open: async ({ on } = {}) => void (await page.goto(`${SITE}/${on ? 'on' : ''}`)) });
  },
});

export { expect } from './app';
