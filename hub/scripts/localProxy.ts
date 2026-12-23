import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Connect, Plugin, ProxyOptions } from 'vite';
import { requireCore, startCore } from './localCore';

const localOrigin = (port: number | undefined) => `http://127.0.0.1:${port}`;

// The dev proxy changes Host to the local core's address. Translate only
// this browser port's theme cookie and leave all other cookies alone.
export function coreCookies(cookies: string, port: number, target: string) {
  const key = 'krnl-theme-' + port + '=';
  return cookies
    .split(';')
    .map((c) => c.trim())
    .filter((c) => !c.startsWith('krnl-theme-') || c.startsWith(key))
    .map((c) => (c.startsWith(key) ? 'krnl-theme-' + new URL(target).port + '=' + c.slice(key.length) : c))
    .join('; ');
}

// Keep page links and uploads on one origin, even if a health check started the core on localhost.
const redirectPage: Connect.NextHandleFunction = (req, res, next) => {
  const port = req.socket.localPort;
  const page = req.headers['sec-fetch-mode'] === 'navigate' || req.headers.accept?.includes('text/html');
  if (req.method !== 'GET' || !req.url?.startsWith('/') || !page || req.headers.host !== `localhost:${port}`)
    return next();
  res.writeHead(307, { Location: localOrigin(port) + req.url });
  res.end();
};

// Only the dev server handles the local sign-in marker. A real device key or a
// presence pass travels unchanged. Never forward a launch token to the browser.
export function localProxy(): Plugin {
  // Each server this plugin serves, and how to stop the core it started.
  const stops: (() => Promise<void>)[] = [];
  function connect(server: import('vite').ViteDevServer['httpServer'], root: string) {
    requireCore();
    if (!server) throw new Error('Local sign-in needs a Vite HTTP server.');
    const verify = process.env.ATLAS_VERIFY === '1';
    const dir = path.resolve(root, verify ? '../.verify/data' : 'node_modules/.krnl-dev');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = path.join(dir, 'key');
    if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    // Vite can fall back to another port. Wait for its socket before giving the
    // core the browser origin for file links. HTTP and websocket requests share it.
    let ready: ReturnType<typeof startCore> | undefined;
    let core: Awaited<ReturnType<typeof startCore>>;
    const stop = async () =>
      void (await ready?.then(
        ({ stop }) => stop(),
        () => {},
      ));
    stops.push(stop);
    // The preview server closes no plugins, so its socket closing still stops the core.
    server.once('close', () => void stop());
    const api: ProxyOptions = {
      async bypass(req, res) {
        const origin = localOrigin(req.socket.localPort);
        ready ??= startCore(dir, readFileSync(key, 'utf8'), {
          KRNL_PUBLIC_ORIGIN: origin,
          ...(verify && {
            ...(process.env.ATLAS_VERIFY_SUPPORT === '1' && { ATLAS_VERIFY_SUPPORT: '1' }),
            ATLAS_DEVMODE_KEYS: process.env.ATLAS_DEVMODE_KEYS,
            ATLAS_MCP_DEV_ORIGIN: origin,
            ATLAS_RPC_LIMIT: process.env.ATLAS_RPC_LIMIT,
          }),
        });
        core = await ready;
        api.target = core.url;
        // The verify app needs the issuer the core sees after the proxy changes Host.
        if (verify && req.url === '/.well-known/devmode-jwks.json') res?.setHeader('X-Verify-Issuer', core.url);
      },
      changeOrigin: true,
      ws: true,
      configure(proxy) {
        function prepare(out: import('node:http').ClientRequest, req: import('node:http').IncomingMessage) {
          const { host, origin, authorization } = req.headers;
          // Keep the core's same-origin check across the port change, including websocket upgrades.
          if (host === '127.0.0.1:' + req.socket.localPort || host === 'localhost:' + req.socket.localPort) {
            if (req.headers.cookie && req.socket.localPort) {
              out.setHeader('cookie', coreCookies(req.headers.cookie, req.socket.localPort, core.url));
            }
            if (origin === 'http://' + host) out.setHeader('origin', core.url);
            if (!origin || origin === 'http://' + host) {
              const local = /^Bearer dev(?::([a-z]{1,20}))?$/.exec(authorization ?? '');
              if (local) {
                out.setHeader('authorization', 'Bearer ' + core.token);
                if (local[1]) out.setHeader('x-krnl-person', local[1]);
              }
            }
          }
        }
        proxy.on('proxyReq', prepare);
        proxy.on('proxyReqWs', prepare);
      },
    };
    return { '^/(api/|realtime/|\\.well-known/|healthz$)': api };
  }
  return {
    name: 'krnl-local-api',
    apply: 'serve',
    config: () => ({ server: { host: '127.0.0.1' }, preview: { host: '127.0.0.1' } }),
    configureServer(server) {
      server.middlewares.use(redirectPage);
      server.config.server.proxy = connect(server.httpServer, server.config.root);
    },
    configurePreviewServer(server) {
      server.middlewares.use(redirectPage);
      server.config.preview.proxy = connect(server.httpServer, server.config.root);
    },
    // Vite waits for this before `server.close()` resolves. The core has then exited and
    // writes nothing more to its folder, so the caller can remove it.
    async closeBundle() {
      await Promise.all(stops.map((stop) => stop()));
    },
  };
}
