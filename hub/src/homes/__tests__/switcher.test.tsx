// @vitest-environment happy-dom
// The sidebar's homes: the switcher lists Local, VPS and Cloud homes with their badges and status, opens
// another home, adds one with a tested connection (its token kept out of localStorage), renames and removes
// one (forgetting its token), and HomesRoot opens each home on a client of its own.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useConvex } from '../../backend/react';
import type { ConvexReactClient } from '../../backend/client';
import { createHomeEnv, type HomeEnv } from '../connection';
import { HomesContext } from '../context';
import { HomesRoot } from '../HomesRoot';
import { HomeSwitcher } from '../HomeSwitcher';
import { createHomeRegistry, HOMES_KEY, type HomeRegistry } from '../registry';
import type { HomeVault } from '../vault';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    channel() {
      return { on: () => ({}), subscribe: () => {} };
    }
    setAuth() {
      return Promise.resolve();
    }
    removeChannel() {
      return Promise.resolve();
    }
    disconnect() {
      return Promise.resolve();
    }
  },
}));

const TOKEN = 'vps-admin-token-0123456789abcdefghij';
let root: Root;
let host: HTMLDivElement;
let registry: HomeRegistry;
let env: HomeEnv;
let forgotten: string[];

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function render(node: React.ReactNode) {
  act(() => root.render(node));
}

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

async function type(el: Element | undefined | null, value: string) {
  const input = el as HTMLInputElement;
  expect(input, 'input').toBeTruthy();
  await act(async () => {
    // As a person types: React reads the value the element's own setter was given.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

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
  vi.stubEnv('VITE_KRNL_HOMES', '1');
  localStorage.clear();
  registry = createHomeRegistry(localStorage);
  env = createHomeEnv(null);
  forgotten = [];
  const vault = env.vault;
  const watched: HomeVault = {
    kind: vault.kind,
    save: (home, token) => vault.save(home, token),
    has: (ref) => vault.has(ref),
    forget: async (ref: string) => {
      forgotten.push(ref);
      await vault.forget(ref);
    },
  };
  env.vault = watched;
  // Every remote home answers its health check.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/healthz')) return Response.json({ ok: true });
      if (url.endsWith('/api/realtime-token')) return Response.json({ pass: null });
      return Response.json({ results: [] });
    }),
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function Switcher({ client }: { client: ConvexReactClient }) {
  return (
    <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
      <HomeSwitcher />
    </HomesContext.Provider>
  );
}

describe('the sidebar switcher', () => {
  test('lists Local, VPS and Cloud homes with badges and status, and opens the one chosen', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    registry.add({ name: 'KRNL Cloud', hostType: 'cloud', endpointUrl: 'https://me.krnl.cloud', authMode: 'workos' });
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(<Switcher client={client} />);
    await settle();
    const trigger = document.querySelector('[data-testid="home-switcher"]')!;
    expect(trigger.getAttribute('aria-label')).toBe('Home: Local. Switch home');
    expect(trigger.querySelector('[data-host="local"]')?.textContent).toBe('Local');
    expect(trigger.querySelector('[data-status="online"]')).toBeTruthy();

    await click(trigger);
    const items = [...document.querySelectorAll<HTMLElement>('[data-home]')];
    expect(items.map((i) => i.querySelector('[data-host]')?.textContent)).toEqual(['Local', 'VPS', 'Cloud']);
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Local'),
      expect.stringContaining('Work VPS'),
      expect.stringContaining('KRNL Cloud'),
    ]);
    // Remote homes were asked whether they answer.
    expect((globalThis.fetch as any).mock.calls.map((c: unknown[]) => String(c[0]))).toEqual(
      expect.arrayContaining(['https://vps.example.com/healthz', 'https://me.krnl.cloud/healthz']),
    );
    await settle();
    expect(document.querySelector('[data-home="' + vps.id + '"] [data-status="online"]')).toBeTruthy();

    history.replaceState(null, '', '/w/local-workspace/inbox');
    await click(items[1]);
    expect(registry.active().id).toBe(vps.id);
    // The routes named the Local home's workspace: the new home starts at its root.
    expect(location.pathname).toBe('/');
  });

  test('is not shown in a build without homes', async () => {
    vi.stubEnv('VITE_KRNL_HOMES', '');
    render(<Switcher client={{} as ConvexReactClient} />);
    expect(document.querySelector('[data-testid="home-switcher"]')).toBeNull();
  });
});

describe('Add remote home', () => {
  async function openAdd() {
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Add remote home \(VPS \/ Cloud\)/, '[role="menuitem"]'));
    expect(byText('Add remote home', 'h2')).toBeTruthy();
  }

  test('refuses plain http, tests the connection, and keeps the token out of localStorage', async () => {
    await openAdd();
    await type(document.getElementById('home-name'), 'ROG VPS');
    await type(document.getElementById('home-url'), 'http://vps.example.com');
    await click(byText('Test connection', 'button'));
    expect(document.getElementById('home-url-error')?.textContent).toMatch(/https/);
    expect(
      (globalThis.fetch as any).mock.calls.filter((c: unknown[]) => String(c[0]).includes('vps.example.com')),
    ).toHaveLength(0);

    await type(document.getElementById('home-url'), 'https://vps.example.com/');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Test connection', 'button'));
    await settle();
    const status = document.querySelector('[data-probe]');
    expect(status?.getAttribute('data-probe')).toBe('ok');
    expect(status?.textContent).toMatch(/accepted this token/);
    const asked = (globalThis.fetch as any).mock.calls.map((c: [string, RequestInit]) => [
      String(c[0]),
      new Headers(c[1]?.headers).get('authorization'),
    ]);
    expect(asked).toEqual(
      expect.arrayContaining([
        ['https://vps.example.com/healthz', null],
        ['https://vps.example.com/api/realtime-token', `Bearer ${TOKEN}`],
      ]),
    );

    await click(byText('Add home', 'button'));
    await settle();
    const added = registry.list()[1];
    expect(added).toMatchObject({
      name: 'ROG VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    expect(registry.active().id).toBe(added.id);
    expect(await env.vault.has(added.authRef!)).toBe(true);
    for (let i = 0; i < localStorage.length; i++)
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain(TOKEN);
    expect(localStorage.getItem(HOMES_KEY)).toContain('https://vps.example.com');
  });

  test('says clearly when the server cannot be reached or refuses the token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://down.example.com')) throw new TypeError('Failed to fetch');
        if (url.endsWith('/healthz')) return Response.json({ ok: true });
        if (url.endsWith('/api/realtime-token'))
          return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: init ? 401 : 401 });
        return Response.json({});
      }),
    );
    await openAdd();
    await type(document.getElementById('home-url'), 'https://down.example.com');
    await click(byText('Test connection', 'button'));
    await settle();
    expect(document.querySelector('[data-probe]')?.getAttribute('data-probe')).toBe('unreachable');
    expect(document.querySelector('[data-probe]')?.textContent).toMatch(/Could not reach/);

    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Test connection', 'button'));
    await settle();
    expect(document.querySelector('[data-probe]')?.getAttribute('data-probe')).toBe('auth');
    expect(document.querySelector('[data-probe]')?.textContent).toBe('The server refused this token.');
  });
});

describe('Manage homes', () => {
  test('renames a remote home, removes it with its token, and never offers to remove Local', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    await env.vault.save(vps, TOKEN);
    registry.setActive(vps.id);
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    const local = document.querySelector('li[data-home="local"]')!;
    expect(local.textContent).toContain('This device');
    expect([...local.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Remove');

    const row = () => document.querySelector(`li[data-home="${vps.id}"]`)!;
    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Rename'));
    await type(row().querySelector('input'), 'ROG');
    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Save'));
    expect(registry.get(vps.id)?.name).toBe('ROG');

    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Remove'));
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(forgotten).toEqual([vps.authRef]);
    expect(await env.vault.has(vps.authRef!)).toBe(false);
    expect(registry.list().map((h) => h.id)).toEqual(['local']);
    expect(registry.active().id).toBe('local');
  });
});

describe('HomesRoot', () => {
  test('opens each home on a client of its own, closes the last one, and asks for a token it does not have', async () => {
    const seen: ConvexReactClient[] = [];
    function Probe() {
      const client = useConvex();
      if (!seen.includes(client)) seen.push(client);
      return <p data-testid="app">{client.homeId}</p>;
    }
    // One object, as the app's own sign-in keeps: a new token getter each render would sign in again in a loop.
    const localAuth = { isLoading: false, user: { id: 'me' }, getAccessToken: async () => 'local-launch-token' };
    const useLocalAuth = () => localAuth;
    render(
      <HomesRoot useLocalAuth={useLocalAuth} registry={registry} env={env}>
        <Probe />
      </HomesRoot>,
    );
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');
    const local = seen[0];

    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    await act(async () => registry.setActive(vps.id));
    await settle();
    // No token on this page yet: the gate asks for one, and the app is not shown.
    expect(document.querySelector('[data-home-gate="needs-token"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="app"]')).toBeNull();
    expect(local.isClosed).toBe(true);

    await type(document.getElementById('gate-token'), TOKEN);
    await click(byText('Connect', 'button'));
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(vps.id);
    const remote = seen.slice(-1)[0];
    expect(remote).not.toBe(local);
    expect(remote.transport.origin).toBe('https://vps.example.com');

    await act(async () => registry.setActive('local'));
    await settle();
    expect(remote.isClosed).toBe(true);
    const back = seen.slice(-1)[0];
    expect(back).not.toBe(local);
    expect(back.homeId).toBe('local');
    expect(back.isClosed).toBe(false);
  });
});
