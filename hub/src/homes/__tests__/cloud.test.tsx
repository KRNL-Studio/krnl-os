// @vitest-environment happy-dom
// KRNL Cloud from the desktop app: signing in adds the account's running workspaces as Cloud homes whose
// keychain records name their workspace and hold no token; a Cloud home asks for the sign-in, not a token;
// Settings shows a Cloud home's plan and opens its billing on the dashboard; the workspace menu lists every
// home's workspaces with where they run; and an app without the commands offers none of it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ConvexReactClient } from '../../backend/client';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SettingsCloud } from '@/pages/SettingsCloud';
import { Welcome } from '@/pages/Welcome';
import { AddHomeDialog } from '../AddHomeDialog';
import { addCloudHomes, cloudAccess, whereDeleted, type CloudAccount } from '../cloud';
import { createHomeEnv, remoteAuth, type HomeEnv } from '../connection';
import { HISTORY_HOME, HomesContext } from '../context';
import { workspacesIn } from '../everywhere';
import { moveTargets } from '../move';
import { OtherHomeItems, useHomeChoices } from '../HomeSwitcher';
import { createHomeRegistry, HOMES_KEY, LOCAL_HOME, type HomeRegistry } from '../registry';
import { asDesktopWindow, fakeNative, type FakeNative } from './fakes';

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
vi.mock('convex/react', async (actual) => ({
  ...(await actual<object>()),
  useQuery: () => undefined,
  useMutation: () => async () => null,
}));

const ALPHA = '0b9d6a52-6c1e-4d0f-9a43-7f1d2c3b4a59';
const BRAVO = '1c8e7b63-7d2f-4e10-8b54-8a2e3d4c5b6a';
const PENDING = '2d9f8c74-8e30-4f21-9c65-9b3f4e5d6c7b';
const ACCOUNT: CloudAccount = {
  email: 'alice@example.com',
  dashboard: 'https://app.krnlcloud.example',
  workspaces: [
    {
      id: ALPHA,
      display_name: 'Acme',
      slug: 'acme',
      plan: 'team',
      status: 'ready',
      origin: 'https://acme.krnlcloud.example',
      billing_portal: true,
    },
    {
      id: BRAVO,
      display_name: 'Side project',
      slug: 'side',
      plan: 'personal',
      status: 'ready',
      origin: 'https://side.krnlcloud.example',
    },
    { id: PENDING, display_name: 'Waiting', slug: null, plan: 'personal', status: 'pending_checkout', origin: null },
  ],
};

let native: FakeNative;
let env: HomeEnv;
let registry: HomeRegistry;
let undoWindow: () => void;
let root: Root;
let host: HTMLDivElement;

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};
const render = (node: React.ReactNode) => act(() => root.render(node));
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
  await settle();
}
const commands = () => native.calls.map((c) => c.command);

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
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  native = fakeNative();
  undoWindow = asDesktopWindow(native);
  registry = createHomeRegistry(localStorage, { session: sessionStorage });
  env = createHomeEnv(native);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ results: [] })),
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  undoWindow();
  vi.unstubAllGlobals();
});

describe('Cloud homes in the registry', () => {
  test('a Cloud account home names one KRNL Cloud workspace and nothing else does', () => {
    const home = registry.add({
      name: 'Acme',
      hostType: 'cloud',
      endpointUrl: 'https://acme.krnlcloud.example',
      authMode: 'cloud',
      cloudWorkspace: ALPHA,
    });
    expect(home).toMatchObject({ authMode: 'cloud', cloudWorkspace: ALPHA });
    for (const bad of [
      { hostType: 'vps' as const, cloudWorkspace: ALPHA },
      { hostType: 'cloud' as const, cloudWorkspace: 'acme' },
      { hostType: 'cloud' as const, cloudWorkspace: undefined },
    ])
      expect(() =>
        registry.draft({ name: 'X', endpointUrl: 'https://x.krnlcloud.example', authMode: 'cloud', ...bad }),
      ).toThrow(/KRNL Cloud workspace/);

    // What is read back is checked: a workspace id on a token home, or a Cloud home without one, is dropped.
    const stored = JSON.parse(localStorage.getItem(HOMES_KEY)!);
    localStorage.setItem(
      HOMES_KEY,
      JSON.stringify([
        ...stored,
        {
          ...stored[0],
          id: 'home_b',
          authRef: 'ref_bbbbbbbbbb',
          endpointUrl: 'https://b.example.com',
          authMode: 'token',
          cloudWorkspace: ALPHA,
        },
        {
          ...stored[0],
          id: 'home_c',
          authRef: 'ref_cccccccccc',
          endpointUrl: 'https://c.example.com',
          cloudWorkspace: undefined,
        },
      ]),
    );
    const again = createHomeRegistry(localStorage, { session: sessionStorage });
    expect(again.list().map((h) => h.id)).toEqual([LOCAL_HOME.id, home.id]);
  });
});

describe('signing in to KRNL Cloud', () => {
  test("adds the account's running workspaces as Cloud homes kept with no token, once each", async () => {
    const first = await addCloudHomes(ACCOUNT, registry, env.vault);
    expect(first.error).toBeNull();
    expect(first.added.map((h) => [h.name, h.endpointUrl, h.cloudWorkspace])).toEqual([
      ['Acme', 'https://acme.krnlcloud.example', ALPHA],
      ['Side project', 'https://side.krnlcloud.example', BRAVO],
    ]);
    for (const h of first.added)
      expect(native.records.get(h.authRef!)).toEqual({ endpoint: h.endpointUrl, token: '', cloud: h.cloudWorkspace });
    // Nothing secret in the page's storage.
    expect(localStorage.getItem(HOMES_KEY)).not.toMatch(/krnlcd1|krnlgw1|token/);

    // Signing in again adds nothing, and keeps the listed homes' records (a sign-out may have left them).
    native.records.clear();
    const second = await addCloudHomes(ACCOUNT, registry, env.vault);
    expect(second.added).toEqual([]);
    expect(native.records.size).toBe(2);
  });

  test('a Cloud home asks for the KRNL Cloud sign-in, not a token, and opens once signed in', async () => {
    const [home] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    expect(await remoteAuth(home, env).check()).toEqual({
      status: 'needs-cloud',
      message: 'Sign in to KRNL Cloud on this device to open this home.',
    });
    native.cloudAccount = ACCOUNT;
    expect((await remoteAuth(home, env).check()).status).toBe('ready');
    native.records.clear();
    expect((await remoteAuth(home, env).check()).status).toBe('needs-cloud');
  });

  test('a Cloud home KRNL Cloud cannot reach, or that is not running, is offline and not signed out', async () => {
    const [home] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    native.cloudAccount = ACCOUNT;
    for (const [kind, message] of [
      ['unreachable', 'Could not reach KRNL Cloud.'],
      ['server', 'KRNL Cloud does not know this workspace, or it is not open now.'],
    ] as const) {
      native.health.set(home.endpointUrl, { ok: false, kind, message });
      expect(await remoteAuth(home, env).check()).toEqual({ status: 'offline', message });
    }
    // Only a refused sign-in asks for the sign-in again.
    native.health.set(home.endpointUrl, { ok: false, kind: 'auth', message: 'KRNL Cloud signed this device out.' });
    expect((await remoteAuth(home, env).check()).status).toBe('needs-cloud');
  });

  test('the sign-in button shows without asking KRNL Cloud anything', async () => {
    native.cloudAccount = ACCOUNT;
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeTruthy();
    expect(native.calls.filter((c) => c.command === 'cloud_account').map((c) => c.args)).toEqual([{ list: false }]);
    expect(native.cloudListings).toBe(0);
  });

  test('the Add home dialog signs in in the browser and opens the first workspace', async () => {
    native.cloudSignIn = ACCOUNT;
    const added = vi.fn();
    const open = vi.fn();
    render(<AddHomeDialog open onOpenChange={open} registry={registry} env={env} onAdded={added} />);
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    expect(commands()).toContain('cloud_sign_in');
    expect(native.calls.find((c) => c.command === 'cloud_sign_in')!.args).toEqual({ device: expect.any(String) });
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ cloudWorkspace: ALPHA }));
    expect(open).toHaveBeenCalledWith(false);
    expect(registry.list().filter((h) => h.authMode === 'cloud')).toHaveLength(2);
  });

  test('a sign-in that does not finish says so and adds nothing', async () => {
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} />);
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    expect(byText('The sign-in was cancelled.', '[role="alert"]')).toBeTruthy();
    expect(registry.list()).toHaveLength(1);
  });

  test('the first-run page offers the sign-in in the desktop app, and opens the Cloud home', async () => {
    native.cloudSignIn = ACCOUNT;
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
          <Welcome />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    const opened = registry.active();
    expect(opened).toMatchObject({ hostType: 'cloud', cloudWorkspace: ALPHA });
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe(opened.id);
  });

  test('an app built before KRNL Cloud sign-in offers none of it', async () => {
    native.cloudCommands = false;
    expect(await cloudAccess(native).account()).toBe('unavailable');
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    // The form to add a server by address is still there.
    expect(document.querySelector('#home-url')).toBeTruthy();
  });
});

describe('Settings', () => {
  const settings = (home = registry.active()) => {
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home, client }}>
          <SettingsCloud workspaceId="w1" />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
  };

  test('a Cloud home shows its plan and opens its billing on the dashboard', async () => {
    const [home] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    native.cloudAccount = ACCOUNT;
    settings(home);
    await settle();
    expect(document.querySelector('[data-testid="cloud-plan"]')?.textContent).toBe('Team · Running');
    await click(byText('Manage billing', 'button'));
    expect(native.calls.find((c) => c.command === 'cloud_open')!.args).toEqual({ page: 'billing', workspace: ALPHA });
    await click(byText('Open the dashboard', 'button'));
    expect(native.calls.filter((c) => c.command === 'cloud_open')[1].args).toEqual({
      page: 'dashboard',
      workspace: null,
    });
  });

  test('deleting a workspace says where it is deleted', () => {
    expect(whereDeleted('cloud')).toMatch(/deletes it on KRNL Cloud/);
    expect(whereDeleted('cloud')).not.toMatch(/this computer/);
    expect(whereDeleted('vps')).toMatch(/on the server this home runs on/);
    expect(whereDeleted('local')).toMatch(/from this computer only/);
  });

  test('Manage billing shows only for a workspace with a billing portal', async () => {
    const { added } = await addCloudHomes(ACCOUNT, registry, env.vault);
    native.cloudAccount = ACCOUNT;
    settings(added.find((h) => h.cloudWorkspace === BRAVO));
    await settle();
    expect(document.querySelector('[data-testid="cloud-plan"]')?.textContent).toBe('Personal · Running');
    expect(byText('Manage billing', 'button')).toBeUndefined();
    expect(byText('Open the dashboard', 'button')).toBeTruthy();
  });

  test("this computer's home says a move into KRNL Cloud is not open yet, and offers the sign-in", async () => {
    settings();
    await settle();
    const card = document.querySelector('[data-testid="cloud-move-card"]')!;
    expect(card.textContent).toMatch(/not open yet/);
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeTruthy();
  });

  test('an app without KRNL Cloud sign-in shows no KRNL Cloud section', async () => {
    native.cloudCommands = false;
    settings();
    await settle();
    expect(document.body.textContent).toBe('');
  });
});

/** The other homes' part of the sidebar's workspace menu, as Shell.tsx renders it with the menu open. */
function OtherHomes() {
  const choices = useHomeChoices();
  return choices ? <OtherHomeItems choices={choices} open /> : null;
}

describe('every home in the workspace menu', () => {
  test("lists the other homes' workspaces with where they run, and opens one in its home", async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: 'vps-admin-token-0123456789abcdefghij' });
    native.accepted.add('vps-admin-token-0123456789abcdefghij');
    const [cloud] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    native.cloudAccount = ACCOUNT;
    native.value = (endpoint, call) =>
      call.path === 'workspaces:mine'
        ? endpoint === vps.endpointUrl
          ? [{ _id: 'wvps', name: 'Ops', color: '#123456', role: 'owner' }]
          : endpoint === cloud.endpointUrl
            ? [{ _id: 'wcloud', name: 'Acme', color: '#654321', role: 'owner' }]
            : []
        : null;
    expect(await workspacesIn(vps, env)).toEqual([{ _id: 'wvps', name: 'Ops', color: '#123456' }]);

    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
        <DropdownMenu open>
          <DropdownMenuTrigger>menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <OtherHomes />
          </DropdownMenuContent>
        </DropdownMenu>
      </HomesContext.Provider>,
    );
    await settle();
    await settle();
    const groups = [...document.querySelectorAll<HTMLElement>('[data-home-workspaces]')];
    expect(groups.map((g) => g.dataset.homeWorkspaces)).toEqual(expect.arrayContaining([vps.id, cloud.id]));
    // Each home is a group named for it, with its host's icon, holding its workspaces.
    const group = (id: string) => groups.find((g) => g.dataset.homeWorkspaces === id)!;
    expect(group(vps.id).querySelector('[data-host="vps"]')).toBeTruthy();
    expect(group(vps.id).textContent).toContain('Work VPS');
    expect(group(cloud.id).querySelector('[data-host="cloud"]')).toBeTruthy();
    const ops = byText(/Ops$/, '[role="menuitem"]');
    expect(ops?.closest('[data-home-workspaces]')).toBe(group(vps.id));
    expect(byText(/Acme$/, '[role="menuitem"]')?.closest('[data-home-workspaces]')).toBe(group(cloud.id));
    // A home that cannot answer (another Cloud home with no workspaces here) is left out.
    await click(ops);
    expect(registry.active().id).toBe(vps.id);
    expect(location.pathname).toBe('/w/wvps/inbox');
  });
});

describe('moving this home', () => {
  test('a KRNL Cloud workspace is not offered as a place to move to: its core cannot take a move yet', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    await addCloudHomes(ACCOUNT, registry, env.vault);
    expect(moveTargets(registry.list())).toEqual([vps]);
  });
});
