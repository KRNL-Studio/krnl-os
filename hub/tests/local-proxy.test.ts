import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A core that takes a while to exit, as krnl-serve does while it closes its database.
const core = vi.hoisted(() => ({ started: 0, stopped: 0 }));
vi.mock('../scripts/localCore', () => ({
  requireCore: () => {},
  startCore: async () => {
    core.started += 1;
    return {
      url: 'http://127.0.0.1:9',
      token: 'synthetic',
      stop: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        core.stopped += 1;
      },
    };
  },
}));

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

test('closing the dev server waits for the local core to stop (#687)', async () => {
  const { createServer } = await import('vite');
  const { localProxy } = await import('../scripts/localProxy');
  root = mkdtempSync(path.join(tmpdir(), 'krnl-proxy-stop-'));
  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins: [localProxy()],
    server: { port: 0, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('Missing Vite port');
  // The first API request starts the core. Nothing listens at the synthetic address, so the reply is an error.
  await fetch('http://127.0.0.1:' + address.port + '/healthz').then((reply) => reply.arrayBuffer(), () => {});
  expect(core.started).toBe(1);
  await server.close();
  // The caller removes the core's folder next. The core must have exited by now.
  expect(core.stopped).toBeGreaterThanOrEqual(1);
});

test('the core receives only the theme for this browser port', async () => {
  const { coreCookies } = await import('../scripts/localProxy');
  const cookies = 'other=one; krnl-theme-5678=light; krnl-theme-1234=mixed; view=grid';
  expect(coreCookies(cookies, 1234, 'http://127.0.0.1:5678')).toBe('other=one; krnl-theme-5678=mixed; view=grid');
  expect(coreCookies(cookies, 9999, 'http://127.0.0.1:5678')).toBe('other=one; view=grid');
});
