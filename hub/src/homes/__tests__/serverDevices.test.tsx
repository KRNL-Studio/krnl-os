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

// Every question before a removal is answered yes; what was asked is kept.
const asked: string[] = [];
vi.mock('@/lib/confirm', () => ({
  confirmAction: (ask: { title: string }) => {
    asked.push(ask.title);
    return Promise.resolve(true);
  },
}));

const { SettingsServerDevices } = await import('@/pages/SettingsServerDevices');

const settle = () => act(async () => await new Promise((r) => setTimeout(r, 0)));

const byText = (text: string | RegExp, selector = '*') =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) =>
    typeof text === 'string' ? el.textContent?.trim() === text : text.test(el.textContent ?? ''),
  );

async function click(el: Element | undefined | null) {
  expect(el, 'element to click').toBeTruthy();
  await act(async () => {
    (el as HTMLElement).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    (el as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    (el as HTMLElement).dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
    (el as HTMLElement).dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    (el as HTMLElement).click();
  });
  await settle();
}

/** The row's "⋯", then one of its items (the menu every row has, spec 3.1). */
async function choose(row: string, item: string) {
  const found = [...document.querySelectorAll<HTMLElement>('[role="row"]')].find((r) => r.textContent?.includes(row));
  expect(found, `row ${row}`).toBeTruthy();
  const more = found!.querySelector<HTMLButtonElement>('[data-slot=row-menu] button');
  await act(async () => {
    more!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    more!.click();
  });
  await settle();
  await click(byText(item, '[role="menuitem"]'));
}

async function type(el: Element | undefined | null, value: string) {
  const input = el as HTMLInputElement;
  expect(input, 'input').toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const ana = { id: 'token|ana', name: 'Ana', email: 'ana@example.com', admin: false };

/** A server with one device and one waiting invite, as its admin sees it. */
function serverWithOneOfEach() {
  answers.set('/api/admin/devices', {
    status: 200,
    body: { devices: [{ id: 'dev_0123456789abcdef', device: 'Ana laptop', user: ana, createdAt: 1, lastUsedAt: 1 }] },
  });
  answers.set('/api/admin/invites', {
    status: 200,
    body: {
      invites: [{ id: 'inv_0123456789abcdef', user: ana, note: '', createdAt: 1, expiresAt: Date.now() + 3_600_000 }],
    },
  });
}

const posted = () =>
  sent.filter((s) => s.init?.method === 'POST').map((s) => JSON.parse(s.init?.body as string) as unknown);

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  answers.clear();
  sent.length = 0;
  asked.length = 0;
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
    expect(host.querySelector('[data-testid="server-invites"]')?.textContent).toContain('Ana (ana@example.com)');
    expect(new Headers(sent[0].init?.headers).get('authorization')).toBe('Bearer access-token');
  });

  test('Revoke and Withdraw ask first, send a DELETE to the right path and load the lists again', async () => {
    serverWithOneOfEach();
    answers.set('/api/admin/devices/dev_0123456789abcdef', { status: 200, body: { ok: true, withdrawn: 0 } });
    answers.set('/api/admin/invites/inv_0123456789abcdef', { status: 200, body: { ok: true } });
    await show();

    sent.length = 0;
    await choose('Ana laptop', 'Revoke');
    await settle();
    expect(asked).toEqual(['Revoke Ana laptop?']);
    expect(sent[0]).toMatchObject({ path: '/api/admin/devices/dev_0123456789abcdef', init: { method: 'DELETE' } });
    expect(
      sent
        .slice(1)
        .map((s) => s.path)
        .sort(),
    ).toEqual(['/api/admin/devices', '/api/admin/invites']);

    sent.length = 0;
    await choose('Runs out', 'Withdraw');
    await settle();
    expect(asked[1]).toBe('Withdraw this invite?');
    expect(sent[0]).toMatchObject({ path: '/api/admin/invites/inv_0123456789abcdef', init: { method: 'DELETE' } });
    expect(
      sent
        .slice(1)
        .map((s) => s.path)
        .sort(),
    ).toEqual(['/api/admin/devices', '/api/admin/invites']);
  });

  test('an invite for another device of mine sends forSelf and shows the link once, with Copy', async () => {
    serverWithOneOfEach();
    const link = 'https://krnl.example.com/auth/invite#krnli1.secret-code';
    answers.set('/api/admin/invites', {
      status: 200,
      body: { invites: [], code: 'krnli1.secret-code', link, user: ana, expiresAt: Date.now() + 86_400_000 },
    });
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (t: string) => (copied.push(t), Promise.resolve()) },
    });
    await show();
    await click(byText(/Invite a device/, 'button'));
    await click(byText('Make invite', 'button'));
    await settle();
    expect(posted()).toEqual([{ forSelf: true, expiresInSecs: 86_400 }]);
    expect(byText('Invite ready')).toBeTruthy();
    expect((document.querySelector('#invite-link') as HTMLInputElement).value).toBe(link);
    await click(byText(/Copy/, 'button'));
    expect(copied).toEqual([link]);

    // Done closes it: the link is not shown again, and the lists are read again.
    sent.length = 0;
    await click(byText('Done', 'button'));
    await settle();
    expect(document.querySelector('#invite-link')).toBeNull();
    expect(sent.map((s) => s.path)).toContain('/api/admin/devices');
  });

  test('an invite for someone else sends their name, email and admin, and the admin box says what it grants', async () => {
    serverWithOneOfEach();
    await show();
    await click(byText(/Invite a device/, 'button'));
    await click(document.querySelector('#invite-other'));
    expect(document.querySelector('label[for="invite-admin"]')?.textContent).toMatch(
      /Admin of this server: can invite and revoke devices, and pause the server for a move/,
    );

    // No email: refused here, nothing sent.
    await click(byText('Make invite', 'button'));
    expect(byText(/Enter the email/, '[role="alert"]')).toBeTruthy();
    expect(posted()).toEqual([]);

    // The server refuses: its own words are shown, and the form stays.
    answers.set('/api/admin/invites', {
      status: 409,
      body: { ok: false, error: 'too_many_invites', errorMessage: 'Too many invites are waiting to be used.' },
    });
    await type(document.querySelector('#invite-name'), 'Bo');
    await type(document.querySelector('#invite-email'), ' bo@example.com ');
    await click(document.querySelector('#invite-admin'));
    await click(byText('Make invite', 'button'));
    await settle();
    expect(posted()).toEqual([{ email: 'bo@example.com', name: 'Bo', admin: true, expiresInSecs: 86_400 }]);
    expect(byText('Too many invites are waiting to be used.', '[role="alert"]')).toBeTruthy();
    expect(byText('Make invite', 'button')).toBeTruthy();
  });
});
