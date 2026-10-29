// `npm run dev`: serve /api from the Vite dev server, through the same handler Vercel runs.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import type { Plugin } from 'vite';
import { securityHeadersFor } from '../shared/securityHeaders.ts';
import { VERSION, bundleScript, layout } from './devmodeBundle.ts';

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
  return new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body });
}

type Handler = typeof import('./handler');

/** /api and the sign-in endpoints, run through `handle` as Vercel's function runs them. */
function apiMiddleware(load: () => Promise<Handler>) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith('/api/') && !req.url?.startsWith('/.well-known/oauth-') && !req.url?.startsWith('/.well-known/devmode-jwks.json')) return next();
    void (async () => {
      try {
        const { handle } = await load();
        const later: Promise<unknown>[] = [];
        const response = await handle(await toRequest(req), { waitUntil: (p) => later.push(p), remoteAddress: req.socket.remoteAddress });
        res.statusCode = response.status;
        response.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(Buffer.from(await response.arrayBuffer()));
        await Promise.allSettled(later);
      } catch (e) {
        console.error(e);
        res.statusCode = 500;
        res.end('Server error');
      }
    })();
  };
}

export function atlasApi(): Plugin {
  return {
    name: 'atlas-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(apiMiddleware(() => server.ssrLoadModule('/server/handler.ts') as Promise<Handler>));
    },
    // `vite preview` serves the built app, and /api from source as above, so the app a person gets can
    // be timed with a backend (the verify skill's `up --built`, KOB-83). Only the server code is loaded
    // this way; the browser gets the bundle.
    async configurePreviewServer(server) {
      const { createServer } = await import('vite');
      const source = await createServer({
        root: server.config.root,
        configFile: false,
        envDir: false,
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, watch: null },
        // It never serves a page, so it has no browser dependencies to look for.
        optimizeDeps: { noDiscovery: true, entries: [] },
      });
      server.httpServer.once('close', () => void source.close());
      server.middlewares.use(apiMiddleware(() => source.ssrLoadModule('/server/handler.ts') as Promise<Handler>));
    },
  };
}

/* Dev mode's scripts (docs/devmode.md), each one self-contained file at the site root: the loader
   apps include, the overlay it loads, and the script of KRNL OS's frame. Built on request by the dev
   server, and into dist/ by `vite build`. The versioned overlays (`/devmode/v/<version>/overlay.js`)
   are not built: they are committed files, which `vite build` copies from public/ and this server
   sends as they are, with the year-long cache that an unchanging file can have. */
const DEVMODE_SCRIPTS: Record<string, string> = {
  'devmode.js': 'src/devmode/embed/loader.ts',
  'devmode-overlay.js': 'src/devmode/embed/overlay.ts',
  'devmode-frame.js': 'src/devmode/embed/frame.ts',
};

/** vercel.json sends the same for /devmode/v/*. */
export const PINNED_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const PINNED_OVERLAY = /^\/devmode\/v\/([^/]+)\/overlay\.js$/;

export function devmodeScripts(): Plugin {
  let root = process.cwd();
  return {
    name: 'atlas-devmode-scripts',
    configResolved(config) {
      root = config.root;
    },
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const pathname = (req.url ?? '').split('?')[0];
        const pinned = PINNED_OVERLAY.exec(pathname)?.[1];
        if (pinned !== undefined) {
          const file = VERSION.test(pinned) ? layout(root).file(pinned) : '';
          if (!file || !fs.existsSync(file)) {
            res.statusCode = 404;
            return void res.end('No such dev mode version');
          }
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.setHeader('cache-control', PINNED_CACHE_CONTROL);
          // The page adds it with crossorigin="anonymous", which needs this. Vercel sends it for every static file.
          res.setHeader('access-control-allow-origin', '*');
          return void res.end(fs.readFileSync(file));
        }
        const entry = DEVMODE_SCRIPTS[pathname.slice(1)];
        if (!entry) return next();
        bundleScript(path.resolve(root, entry)).then(
          ({ code }) => {
            res.setHeader('content-type', 'text/javascript; charset=utf-8');
            res.setHeader('cache-control', 'no-store');
            res.end(code);
          },
          (e: unknown) => {
            console.error(e);
            res.statusCode = 500;
            res.end('Dev mode script failed to build');
          },
        );
      });
    },
    async generateBundle() {
      for (const [fileName, entry] of Object.entries(DEVMODE_SCRIPTS)) this.emitFile({ type: 'asset', fileName, source: (await bundleScript(path.resolve(root, entry))).code });
    },
  };
}

/* The verify skill's dev server sends the headers vercel.json sends in production (shared/securityHeaders.ts),
   so a page checked there meets the Content-Security-Policy it will meet live. Two things differ, and
   only because a dev server is not a build: React's refresh preamble is an inline script on every page,
   so its hash is allowed, and Vite's hot-reload socket is a connection to this server. */
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;

export function securityHeaders(): Plugin {
  return {
    name: 'atlas-security-headers',
    apply: 'serve',
    configureServer(server) {
      let hashes: Promise<string[]> | null = null;
      const inlineScriptHashes = () =>
        (hashes ??= server.transformIndexHtml('/', '<!doctype html><html><head></head><body></body></html>').then((html) =>
          [...html.matchAll(INLINE_SCRIPT)].map((m) => `sha256-${createHash('sha256').update(m[1]).digest('base64')}`),
        ));
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => {
        const pathname = (req.url ?? '/').split('?')[0];
        inlineScriptHashes().then(
          (scriptHashes) => {
            const headers = securityHeadersFor(pathname, { scriptHashes, connect: req.headers.host ? [`ws://${req.headers.host}`] : [] });
            for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
            next();
          },
          (e: unknown) => next(e),
        );
      });
    },
    // A build has no inline script and no hot-reload socket: the headers are production's as they are.
    configurePreviewServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        for (const [key, value] of Object.entries(securityHeadersFor((req.url ?? '/').split('?')[0]))) res.setHeader(key, value);
        next();
      });
    },
  };
}

/* The board canvas is plain files in public/canvas, loaded by its index.html. Each was cached on its
   own and refreshed in the background, so the first board opened after a deploy could run the last
   deploy's scripts in this deploy's page (KOB-151). The build names each file by its contents
   (`app.js?v=…`); vercel.json caches a named file for good and checks the page on every load, so a
   page and its scripts always come from the same deploy. */
export const CANVAS_ASSET = /(<(?:script|link)\b[^>]*?\s(?:src|href)=")([\w.-]+\.(?:js|css))(")/g;

/** Name every script and stylesheet `index.html` loads by its contents. A file it names that is
    not there fails the build. */
export function stampCanvas(dir: string) {
  const page = path.join(dir, 'index.html');
  const html = fs.readFileSync(page, 'utf8');
  const stamped = html.replace(CANVAS_ASSET, (_, before: string, name: string, after: string) => {
    const version = createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex').slice(0, 12);
    return `${before}${name}?v=${version}${after}`;
  });
  fs.writeFileSync(page, stamped);
}

export function canvasVersions(): Plugin {
  let dir = '';
  return {
    name: 'atlas-canvas-versions',
    apply: 'build',
    configResolved(config) {
      dir = path.resolve(config.root, config.build.outDir, 'canvas');
    },
    closeBundle() {
      stampCanvas(dir);
    },
  };
}
