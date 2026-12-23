// Assets and headers shared by local development and the UI build.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import type { Plugin } from 'vite';
import { securityHeadersFor } from '../shared/securityHeaders.ts';
import { VERSION, bundleScript, layout } from './devmodeBundle.ts';
import { startingScripts, swap, text } from './homePage.ts';

/* The pre-paint theme script and dev mode scripts (docs/devmode.md), each one self-contained file at the site root: the loader
   apps include, the overlay it loads, and the script of KRNL OS's frame. Built on request by the dev
   server, and into dist/ by `vite build`. The versioned overlays (`/devmode/v/<version>/overlay.js`)
   are not built: they are committed files, which `vite build` copies from public/ and this server
   sends as they are, with the year-long cache that an unchanging file can have. */
const ROOT_SCRIPTS: Record<string, string> = {
  'theme-init.js': 'src/theme/start.ts',
  'devmode.js': 'src/devmode/embed/loader.ts',
  'devmode-overlay.js': 'src/devmode/embed/overlay.ts',
  'devmode-frame.js': 'src/devmode/embed/frame.ts',
};

/** Versioned files never change. */
export const PINNED_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const PINNED_OVERLAY = /^\/devmode\/v\/([^/]+)\/overlay\.js$/;

export function devmodeScripts(): Plugin {
  let root = process.cwd();
  const scripts = (dist?: string) => (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = (req.url ?? '').split('?')[0];
    const pinned = PINNED_OVERLAY.exec(pathname)?.[1];
    if (pinned !== undefined) {
      const file = VERSION.test(pinned) && (dist ? path.join(dist, 'devmode/v', pinned, 'overlay.js') : layout(root).file(pinned));
      if (!file || !fs.existsSync(file)) {
        res.statusCode = 404;
        return void res.end('No such dev mode version');
      }
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.setHeader('cache-control', PINNED_CACHE_CONTROL);
      res.setHeader('access-control-allow-origin', '*');
      return void res.end(fs.readFileSync(file));
    }
    // Preview serves the root scripts from the build.
    if (dist) return next();
    const entry = ROOT_SCRIPTS[pathname.slice(1)];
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
        res.end('Script failed to build');
      },
    );
  };
  return {
    name: 'atlas-devmode-scripts',
    configResolved(config) {
      root = config.root;
    },
    configurePreviewServer(server) {
      server.middlewares.use(scripts(path.resolve(root, server.config.build.outDir)));
    },
    configureServer(server) {
      server.middlewares.use(scripts());
    },
    async generateBundle() {
      for (const [fileName, entry] of Object.entries(ROOT_SCRIPTS)) this.emitFile({ type: 'asset', fileName, source: (await bundleScript(path.resolve(root, entry))).code });
    },
  };
}

/* Every request before the first frame is a wait, and on a slow route a long one. So the app's page asks for the files `boot` needs
   along with the script that would ask for them, and the theme's script goes by a name made from its contents, which a browser keeps
   for good. `/theme-init.js` stays for the core's own sign-in page. */
export function startFiles(): Plugin {
  let root = process.cwd();
  return {
    name: 'krnl-start-files',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      root = config.root;
    },
    async generateBundle(_, bundle) {
      const page = bundle['index.html'];
      if (page?.type !== 'asset') return;
      const { code } = await bundleScript(path.resolve(root, ROOT_SCRIPTS['theme-init.js']));
      const theme = `assets/theme-init-${createHash('sha256').update(code).digest('hex').slice(0, 8)}.js`;
      this.emitFile({ type: 'asset', fileName: theme, source: code });
      const html = swap(text(page), 'src="/theme-init.js"', () => `src="/${theme}"`);
      const boot = startingScripts(bundle, '/src/boot.tsx');
      if (!boot.length) this.error('index.html: the files boot starts with are not in the build');
      const styles = new Set(boot.flatMap((file) => [...(file.viteMetadata?.importedCss ?? [])]));
      const links = [
        ...boot.map((file) => ['modulepreload', file.fileName]),
        // A style sheet the page has is one the script does not stop for.
        ...[...styles].map((file) => ['stylesheet', file]),
      ].filter(([, file]) => !html.includes(file));
      page.source = swap(html, '</head>', () => `${links.map(([rel, file]) => `  <link rel="${rel}" crossorigin href="/${file}">\n  `).join('')}</head>`);
    },
  };
}

/* The verify skill's dev server sends the local headers (shared/securityHeaders.ts),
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
   (`app.js?v=…`); the core caches a named file for good and checks the page on every load, so a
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
