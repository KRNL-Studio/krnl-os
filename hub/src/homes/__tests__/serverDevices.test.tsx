// @vitest-environment happy-dom
// Settings, Devices, on a self-hosted server: shown only where the server answers its admin routes, and gone
// (nothing drawn) on this computer's own core, KRNL Cloud, an older server or for someone who is not its admin.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const answers = new Map<string, { status: number; body: unknown }>();
const sent: { path: string; init?: RequestInit }[] = [];

// As the real hook's, the token reader is the same function on every render.
const auth = { getAccessToken: () => Promise.resolve('access-token') };
vi.mock('@/auth', () => ({ useAuth: () => auth }));
vi.mock('@/homes/active', () => ({
  activeHomeClient: () => null,
  activeHomeOrigin: () => null,
  fetchOn: (_client: unknown, path: string, init?: RequestInit) => {
    sent.push({ path, init });
    const a = answers.get(path) ?? { status: 404, body: { error: 'not_found' } };
    return Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status }));
  },
}));

const { SettingsServerDevices } = await import('@/pages/SettingsServerDevices');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  answers.clear();
  sent.length = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show() {
  await act(async () => {
    root.render(<SettingsServerDevices />);
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('Settings, devices on this server', () => {
  test('draws nothing where the server has no invites or the caller is not its admin', async () => {
    await show();
    expect(host.textContent).toBe('');
    answers.set('/api/admin/devices', { status: 401, body: { error: 'unauthenticated' } });
    answers.set('/api/admin/invites', { status: 401, body: { error: 'unauthenticated' } });
    await show();
    expect(host.textContent).toBe('');
  });

  test("lists an admin's devices and waiting invites, signed as the person", async () => {
    const user = { id: 'token|ana', name: 'Ana', email: 'ana@example.com', admin: false };
    answers.set('/api/admin/devices', {
      status: 200,
      body: {
        devices: [
          { id: 'dev_0123456789abcdef', device: 'KRNL OS desktop on macOS', user, createdAt: 1, lastUsedAt: null },
        ],
      },
    });
    answers.set('/api/admin/invites', {
      status: 200,
      body: {
        invites: [{ id: 'inv_0123456789abcdef', user, note: '', createdAt: 1, expiresAt: Date.now() + 3_600_000 }],
      },
    });
    await show();
    expect(host.querySelector('[data-testid="server-devices"]')?.textContent).toContain('KRNL OS desktop on macOS');
    expect(host.querySelector('[data-testid="server-devices"]')?.textContent).toContain('Ana (ana@example.com)');
    expect(host.querySelector('[data-testid="server-invites"]')?.textContent).toContain('Withdraw');
    expect(new Headers(sent[0].init?.headers).get('authorization')).toBe('Bearer access-token');
  });
});
