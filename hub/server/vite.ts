// `npm run dev`: serve /api from the Vite dev server, through the same handler Vercel runs.
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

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
