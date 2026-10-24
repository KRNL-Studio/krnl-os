// `npm run dev`: serve /api from the Vite dev server, through the same handler Vercel runs.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';
import { securityHeadersFor } from '../shared/securityHeaders.ts';

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
  return new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body });
}

export function atlasApi(): Plugin {
  return {
    name: 'atlas-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (!req.url?.startsWith('/api/') && !req.url?.startsWith('/.well-known/oauth-') && !req.url?.startsWith('/.well-known/devmode-jwks.json')) return next();
        void (async () => {
        try {
          const { handle } = (await server.ssrLoadModule('/server/handler.ts')) as typeof import('./handler');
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
      });
    },
  };
}

/* Dev mode's scripts (docs/devmode.md), each one self-contained file at the site root: the loader
   apps include, the overlay it loads, and the script of KRNL OS's frame. Built on request by the dev
   server, and into dist/ by `vite build`. */
const DEVMODE_SCRIPTS: Record<string, string> = {
  'devmode.js': 'src/devmode/embed/loader.ts',
  'devmode-overlay.js': 'src/devmode/embed/overlay.ts',
  'devmode-frame.js': 'src/devmode/embed/frame.ts',
};

async function bundleScript(entry: string) {
  const out = await build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', target: 'es2020', minify: true, legalComments: 'none', logLevel: 'silent' });
  return out.outputFiles[0].text;
}

export function devmodeScripts(): Plugin {
  let root = process.cwd();
  return {
    name: 'atlas-devmode-scripts',
    configResolved(config) {
      root = config.root;
    },
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const entry = DEVMODE_SCRIPTS[(req.url ?? '').split('?')[0].slice(1)];
        if (!entry) return next();
        bundleScript(path.resolve(root, entry)).then(
          (js) => {
            res.setHeader('content-type', 'text/javascript; charset=utf-8');
            res.setHeader('cache-control', 'no-store');
            res.end(js);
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
      for (const [fileName, entry] of Object.entries(DEVMODE_SCRIPTS)) this.emitFile({ type: 'asset', fileName, source: await bundleScript(path.resolve(root, entry)) });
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
  };
}
