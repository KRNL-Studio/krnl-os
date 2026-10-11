// `npm run dev`: serve /api from the Vite dev server, through the same handler Vercel runs.
import type { IncomingMessage, ServerResponse } from 'node:http';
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
        if (!req.url?.startsWith('/api/') && !req.url?.startsWith('/.well-known/oauth-')) return next();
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
