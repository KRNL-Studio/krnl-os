import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin, ProxyOptions } from 'vite';
import { startCore } from './localCore';

// Only the dev server handles the local sign-in marker. A real device key or a
// presence pass travels unchanged. Never forward a launch token to the browser.
export function localProxy(): Plugin {
  async function connect(server: import('vite').ViteDevServer['httpServer']) {
    const verify = process.env.ATLAS_VERIFY === '1';
    const dir = path.resolve(import.meta.dirname, verify ? '../../.verify/data' : '../node_modules/.krnl-dev');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = path.join(dir, 'key');
    if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    const settings = verify
      ? { ATLAS_DEVMODE_KEYS: process.env.ATLAS_DEVMODE_KEYS, ATLAS_PUBLIC_URL: process.env.ATLAS_PUBLIC_URL }
      : {};
    const { url, token, stop } = await startCore(dir, readFileSync(key, 'utf8'), settings);
    server?.once('close', () => void stop());
    const api: ProxyOptions = {
      target: url,
      changeOrigin: true,
      ws: true,
      configure(proxy) {
        function prepare(out: import('node:http').ClientRequest, req: import('node:http').IncomingMessage) {
          const { host, origin, authorization } = req.headers;
          // Keep the core's same-origin check across the port change, including websocket upgrades.
          if (host === '127.0.0.1:' + req.socket.localPort || host === 'localhost:' + req.socket.localPort) {
            if (origin === 'http://' + host) out.setHeader('origin', url);
            if (!origin || origin === 'http://' + host) {
              const local = /^Bearer dev(?::([a-z]{1,20}))?$/.exec(authorization ?? '');
              if (local) {
                out.setHeader('authorization', 'Bearer ' + token);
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
    async configureServer(server) {
      server.config.server.proxy = await connect(server.httpServer);
    },
    async configurePreviewServer(server) {
      server.config.preview.proxy = await connect(server.httpServer);
    },
  };
}
