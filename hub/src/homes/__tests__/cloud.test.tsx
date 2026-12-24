// @vitest-environment happy-dom
// KRNL Cloud from the desktop app: signing in adds the account's running workspaces as Cloud homes whose
// keychain records name their workspace and hold no token; a Cloud home asks for the sign-in, not a token;
// Settings shows a Cloud home's plan and opens its billing on the dashboard; the workspace menu lists every
// home's workspaces with where they run; and an app without the commands offers none of it. Nor does any page
// offer the sign-in while the dashboard does not answer; first run offers a server instead, always.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ConvexReactClient } from '../../backend/client';
import { chatDraftKey, writeChatDraft } from '@/chat/drafts';
import { Button } from '@/components/ui/button';
import { SettingsCloud } from '@/pages/SettingsCloud';
import { JOIN_ON_CLOUD, WorkspaceMenu } from '@/shell/WorkspaceMenu';
import type { WorkspaceData } from '@/shell/workspace';
import { SpacesContext } from '@/spaces/context';
import { rememberDesktopPlace } from '@/lib/desktopNavigation';
import { isMac } from '@/lib/keys';
import { NewWorkspace } from '@/start/NewWorkspace';
import { AddHomeDialog } from '../AddHomeDialog';
import {
  addCloudHomes,
  CLOUD_CHECK_MS,
  CLOUD_DASHBOARD,
  cloudAccess,
  cloudAnswered,
  cloudAnswers,
  whereDeleted,
  type CloudAccount,
} from '../cloud';
import { CloudSignIn } from '../CloudSignIn';
import { createHomeEnv, remoteAuth, type HomeEnv } from '../connection';
import { HISTORY_HOME, HomesContext } from '../context';
import { workspacesIn } from '../everywhere';
import { canMove, moveTargets } from '../move';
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
// The first-run page's import card reads the signed-in person; this suite is about the Cloud sign-in beside it.
vi.mock('@/export/ImportCard', () => ({ ImportCard: () => null }));
vi.mock('@/export/importer', async (actual) => ({ ...(await actual<object>()), useCanImport: () => false }));
vi.mock('convex/react', async (actual) => ({
  ...(await actual<object>()),
  useQuery: () => undefined,
  useMutation: () => async () => null,
}));

const ALPHA = '0b9d6a52-6c1e-4d0f-9a43-7f1d2c3b4a59';
const BRAVO = '1c8e7b63-7d2f-4e10-8b54-8a2e3d4c5b6a';
const LOCAL = isMac ? 'this Mac' : 'this computer';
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
const dashboardChecks = () =>
  native.calls.filter((c) => c.command === 'remote_home_probe' && /app\.krnlcloud\./.test(c.args.endpoint));
async function type(el: Element | undefined | null, value: string) {
  const input = el as HTMLInputElement;
  expect(input, 'input').toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const DOWN = { ok: false, kind: 'unreachable', message: 'Could not reach the server.' };
const welcome = () => {
  const client = { close: async () => {} } as unknown as ConvexReactClient;
  return render(
    <MemoryRouter>
      <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
        <NewWorkspace />
      </HomesContext.Provider>
    </MemoryRouter>,
  );
};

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

  test('reopening the dialog shows the saved account without listing workspaces or asking for another sign-in', async () => {
    native.cloudAccount = ACCOUNT;
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    expect(byText('Signed in as alice@example.com')).toBeTruthy();
    expect(byText('Check again', 'button')).toBeTruthy();
    expect(byText('You have no workspace on KRNL Cloud yet.')).toBeUndefined();
    // Only this device's keychain is read: every account question leaves the listing out.
    const accountCalls = native.calls.filter((c) => c.command === 'cloud_account').map((c) => c.args);
    expect(accountCalls.length).toBeGreaterThan(0);
    expect(accountCalls.every((a) => a.list === false)).toBe(true);
    expect(native.cloudListings).toBe(0);
    // Its health check, with no token: the same test a home gets.
    expect(dashboardChecks().map((c) => c.args)).toEqual([
      { endpoint: 'https://app.krnlcloud.example', token: null, authRef: null },
    ]);
  });

  test('the Add home dialog signs in in the browser and opens the first workspace', async () => {
    native.cloudSignIn = ACCOUNT;
    const added = vi.fn();
    const open = vi.fn();
    render(<AddHomeDialog open onOpenChange={open} registry={registry} env={env} onAdded={added} host="cloud" />);
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    expect(commands()).toContain('cloud_sign_in');
    expect(native.calls.find((c) => c.command === 'cloud_sign_in')!.args).toEqual({ device: expect.any(String) });
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ cloudWorkspace: ALPHA }));
    expect(open).toHaveBeenCalledWith(false);
    expect(registry.list().filter((h) => h.authMode === 'cloud')).toHaveLength(2);
  });

  test('a sign-in that does not finish says so and adds nothing', async () => {
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    expect(byText('The sign-in was cancelled.', '[role="alert"]')).toBeTruthy();
    expect(registry.list()).toHaveLength(1);
  });

  test('first run offers KRNL Cloud behind Connect to a server, and opens the Cloud home it signs in to', async () => {
    native.cloudSignIn = ACCOUNT;
    welcome();
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    await click(byText('Connect to a server', 'button'));
    await click(document.getElementById('home-host'));
    await click(byText('KRNL Cloud', '[role="option"]'));
    expect(dashboardChecks().map((c) => c.args.endpoint)).toEqual([CLOUD_DASHBOARD]);
    await click(byText('Sign in to KRNL Cloud', 'button'));
    const opened = registry.active();
    expect(opened).toMatchObject({ hostType: 'cloud', cloudWorkspace: ALPHA });
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe(opened.id);
  });

  test('an app built before KRNL Cloud sign-in offers none of it, and asks KRNL Cloud nothing', async () => {
    native.cloudCommands = false;
    expect(await cloudAccess(native).account()).toBe('unavailable');
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    expect(document.getElementById('home-host')).toBeNull();
    expect(dashboardChecks()).toHaveLength(0);
    // The form to add a server by address is still there.
    expect(document.querySelector('#home-url')).toBeTruthy();
  });
});

describe('KRNL Cloud is asked nothing until the person chooses it', () => {
  test('first run, Settings here and the add dialog on a server send KRNL Cloud nothing', async () => {
    welcome();
    await settle();
    expect(document.body.textContent).not.toMatch(/KRNL Cloud/);
    await click(byText('Connect to a server', 'button'));
    expect(byText('Add a remote home', 'h2')).toBeTruthy();
    // KRNL Cloud is a host to choose, but not chosen: its dashboard is not asked, and no sign-in is offered.
    expect(document.getElementById('home-host')).toBeTruthy();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    await act(async () => root.unmount());
    document.body.innerHTML = '';

    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
          <SettingsCloud workspaceId="w1" />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    expect(document.body.textContent).toBe('');
    expect(dashboardChecks()).toHaveLength(0);
    expect(native.cloudListings).toBe(0);
  });

  test("choosing KRNL Cloud asks the release build's dashboard, and the sign-in shows when it answers", async () => {
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    expect(dashboardChecks().map((c) => c.args.endpoint)).toEqual([CLOUD_DASHBOARD]);
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeTruthy();
  });

  test('when it does not answer, the dialog says so, offers no sign-in and adds nothing as KRNL Cloud', async () => {
    native.health.set(CLOUD_DASHBOARD, DOWN);
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    expect(document.querySelector('[data-testid="cloud-closed"]')?.textContent).toMatch(/does not answer right now/);
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    // A server added by address here would be labelled KRNL Cloud: the form waits for VPS to be chosen.
    expect(document.querySelector('#home-url')).toBeNull();
    expect(byText('Add home', 'button')).toBeUndefined();
  });

  test('while KRNL Cloud is asked, the dialog says it is checking, and shows no form yet', async () => {
    native.holdProbes = true;
    render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" />);
    await settle();
    expect(document.querySelector('[data-testid="cloud-checking"]')?.textContent).toBe(
      'Checking that KRNL Cloud is open',
    );
    expect(document.querySelector('#home-url')).toBeNull();
    native.holdProbes = false;
    await act(async () => native.held.splice(0).forEach((go) => go()));
    await settle();
    expect(document.querySelector('[data-testid="cloud-checking"]')).toBeNull();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeTruthy();
  });

  test('closing the dialog while the browser is out calls the sign-in off', async () => {
    let finish: () => void = () => {};
    const invoke = native.invoke.bind(native);
    native.invoke = (async (command: string, args?: Record<string, unknown>) => {
      if (command === 'cloud_sign_in') {
        native.calls.push({ command, args: args ?? {} });
        await new Promise<void>((r) => (finish = r));
        throw new Error('The sign-in was cancelled.');
      }
      if (command === 'cloud_sign_in_cancel') {
        native.calls.push({ command, args: args ?? {} });
        finish();
        return undefined;
      }
      return invoke(command, args);
    }) as unknown as typeof native.invoke;
    let open = true;
    const dialog = () => (
      <AddHomeDialog open={open} onOpenChange={(o) => (open = o)} registry={registry} env={env} host="cloud" />
    );
    render(dialog());
    await settle();
    await click(byText('Sign in to KRNL Cloud', 'button'));
    expect(commands()).toContain('cloud_sign_in');
    expect(commands()).not.toContain('cloud_sign_in_cancel');
    open = false;
    render(dialog());
    await settle();
    expect(commands()).toContain('cloud_sign_in_cancel');
    expect(registry.list()).toHaveLength(1);
  });

  test('a device signed in already still sees its account here and can sign out, with no sign-in offered', async () => {
    native.cloudAccount = ACCOUNT;
    native.health.set(ACCOUNT.dashboard, DOWN);
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
          <SettingsCloud workspaceId="w1" />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    expect(document.querySelector('[data-testid="cloud-move-card"]')?.textContent).toMatch(/alice@example\.com/);
    expect(document.querySelector('[data-testid="cloud-move-card"]')?.textContent).toMatch(/not open yet/);
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    expect(dashboardChecks()).toHaveLength(0);
    // Only the account this device keeps is shown: KRNL Cloud is not asked for its workspaces either.
    expect(native.cloudListings).toBe(0);
    await click(byText('Sign out of KRNL Cloud', 'button'));
    expect(commands()).toContain('cloud_sign_out');
  });

  test('signing out of KRNL Cloud takes the messages half written in each Cloud home, and no other home\'s', async () => {
    native.cloudAccount = ACCOUNT;
    const { added } = await addCloudHomes(ACCOUNT, registry, env.vault);
    expect(added).toHaveLength(2);
    const vps = registry.add({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const drafts = [LOCAL_HOME, vps, ...added].map((h) => chatDraftKey(h.id, 'm1', 'c1'));
    for (const key of drafts) writeChatDraft(key, { text: 'Half written', question: false, mentions: [], unsent: [] });
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: registry.active(), client: {} as ConvexReactClient }}>
          <SettingsCloud workspaceId="w1" />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    await click(byText('Sign out of KRNL Cloud', 'button'));
    expect(drafts.map((key) => localStorage.getItem(key) !== null)).toEqual([true, true, false, false]);
  });

  test('the sign-in itself asks KRNL Cloud nothing until it is pressed', async () => {
    native.health.set(CLOUD_DASHBOARD, DOWN);
    render(<CloudSignIn registry={registry} env={env} />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeTruthy();
    expect(dashboardChecks()).toHaveLength(0);
    // An app without the commands still offers nothing.
    await act(async () => root.unmount());
    root = createRoot(host);
    const old = fakeNative();
    old.cloudCommands = false;
    render(<CloudSignIn registry={registry} env={createHomeEnv(old)} />);
    await settle();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
  });

  test('an app without the commands never asks the dashboard', async () => {
    native.cloudCommands = false;
    expect(await cloudAnswers(native)).toBe(false);
    expect(dashboardChecks()).toHaveLength(0);
  });

  test('one answer is kept for a minute, then the dashboard is asked again', async () => {
    native.health.set(CLOUD_DASHBOARD, DOWN);
    const first = cloudAnswers(native, 1_000);
    // Nothing to show at once until the answer has come; then a page can show it without waiting.
    expect(cloudAnswered(native, 1_000)).toBeUndefined();
    expect(await first).toBe(false);
    expect(cloudAnswered(native, 1_000)).toBe(false);
    expect(cloudAnswered(native, 1_000 + CLOUD_CHECK_MS)).toBeUndefined();
    expect(await cloudAnswers(native, 1_000 + CLOUD_CHECK_MS - 1)).toBe(false);
    expect(dashboardChecks()).toHaveLength(1);
    native.health.delete(CLOUD_DASHBOARD);
    expect(await cloudAnswers(native, 1_000 + CLOUD_CHECK_MS)).toBe(true);
    expect(dashboardChecks()).toHaveLength(2);
  });
});

describe('first run in the desktop app', () => {
  test('Connect to a server opens Add remote home, and the home it adds opens', async () => {
    welcome();
    await settle();
    await click(byText('Connect to a server', 'button'));
    expect(byText('Add a remote home', 'h2')).toBeTruthy();
    expect(document.getElementById('home-host')).toBeTruthy();
    expect(document.querySelector('[role="dialog"] [data-testid="cloud-sign-in"]')).toBeNull();
    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'Work VPS');
    await type(document.getElementById('home-token'), 'vps-admin-token-0123456789abcdefghij');
    await click(byText('Add home', 'button'));
    const opened = registry.active();
    expect(opened).toMatchObject({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com' });
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe(opened.id);
    expect(native.records.get(opened.authRef!)?.token).toBe('vps-admin-token-0123456789abcdefghij');
  });

  test('a remote home has no first-run choices of homes', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: vps, client }}>
          <NewWorkspace />
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    expect(document.querySelector('[data-testid="welcome-homes"]')).toBeNull();
    expect(dashboardChecks()).toHaveLength(0);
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
    expect(whereDeleted('local')).toMatch(/from this (Mac|computer) only/);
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

  test("this computer's home shows nothing of KRNL Cloud to a device not signed in to it", async () => {
    settings();
    await settle();
    expect(document.querySelector('[data-testid="cloud-move-card"]')).toBeNull();
    expect(dashboardChecks()).toHaveLength(0);
  });

  test('an app without KRNL Cloud sign-in shows no KRNL Cloud section', async () => {
    native.cloudCommands = false;
    settings();
    await settle();
    expect(document.body.textContent).toBe('');
  });
});

describe('every home in the workspace menu', () => {
  /** The rows as a person reads them. A tile's letter is a picture. */
  const read = (el: Element) => {
    const copy = el.cloneNode(true) as Element;
    copy.querySelectorAll('[aria-hidden]').forEach((part) => part.remove());
    return copy.textContent.trim();
  };
  const rows = (within: ParentNode = document) => [...within.querySelectorAll('[role^="menuitem"]')].map(read);
  const row = (name: string) => [...document.querySelectorAll('[role^="menuitem"]')].find((el) => read(el) === name);
  const switchTo = () => {
    const heading = (group: Element) => document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent;
    const list = [...document.querySelectorAll('[role="group"]')].find((group) => heading(group) === 'Switch to');
    return list ? rows(list) : [];
  };
  const open = async (over: { data?: object; kind?: 'personal' | 'team'; before?: () => void } = {}) => {
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    const data = { workspace: { _id: 'w1', name: 'Studio' }, me: { role: 'owner', name: 'Alice' }, projects: [], ...over.data } as unknown as WorkspaceData;
    render(
      <MemoryRouter>
        <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
          <SpacesContext.Provider value={{ others: [], kind: over.kind, closely: () => () => {} }}>
            <WorkspaceMenu data={data} trigger={<Button />}>
              Studio
            </WorkspaceMenu>
          </SpacesContext.Provider>
        </HomesContext.Provider>
      </MemoryRouter>,
    );
    await settle();
    // What happens once the sidebar is there and before its menu opens.
    over.before?.();
    await click(document.querySelector('button'));
  };
  const server = (name: string, host = name.toLowerCase().replace(/\W+/g, '-')) => {
    const home = registry.add({ name, hostType: 'vps', endpointUrl: `https://${host}.example.com`, authMode: 'token' });
    native.records.set(home.authRef!, { endpoint: home.endpointUrl, token: 'vps-admin-token-0123456789abcdefghij' });
    native.accepted.add('vps-admin-token-0123456789abcdefghij');
    return home;
  };

  test('lists each place once, with where it is, and opens a workspace in its home', async () => {
    const vps = server('Work VPS');
    const empty = server('Spare box');
    const [acme, side] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    native.cloudAccount = ACCOUNT;
    const there: Record<string, object[]> = {
      [vps.endpointUrl]: [
        { _id: 'wvps', name: 'Ops', role: 'owner' },
        { _id: 'wvps2', name: 'Archive', role: 'owner' },
      ],
      [acme.endpointUrl]: [{ _id: 'wcloud', name: 'Acme', role: 'owner' }],
      [side.endpointUrl]: [{ _id: 'wside', name: 'Side project', role: 'owner' }],
      [empty.endpointUrl]: [],
    };
    native.value = (endpoint, call) => (call.path === 'workspaces:mine' ? there[endpoint] : null);
    expect(await workspacesIn(vps, env)).toEqual([
      { _id: 'wvps', name: 'Ops' },
      { _id: 'wvps2', name: 'Archive' },
    ]);

    await open({ kind: 'personal' });
    expect(rows()).toEqual([
      `Studio Personal, on ${LOCAL}`,
      // A server goes by its name, as there may be several. One with no workspace to show is a row itself.
      'Acme Cloud',
      'Side project Cloud',
      'Ops Work VPS',
      'Archive Work VPS',
      'Spare box Server',
      'Add…',
      'Manage homes',
    ]);
    expect(document.querySelector('[role="menuitemradio"]')!.getAttribute('aria-checked')).toBe('true');
    // Whether each answers is not said while they do.
    expect(document.querySelector('[data-status]')).toBeNull();
    await click(row('Archive Work VPS'));
    expect(registry.active().id).toBe(vps.id);
    expect(location.pathname).toBe('/w/wvps2/today');
  });

  // Found by the review: a home had a row of its own that went back to the page it was left on, and has none now.
  test.each([
    ['Ops', '/w/wvps/docs/d1?view=wide#plan'],
    ['Archive', '/w/wvps2/today'],
  ])('going back to a home opens the page it was left on, where that is in the workspace chosen (%s)', async (name, place) => {
    const vps = server('Work VPS');
    rememberDesktopPlace('/w/wvps/docs/d1?view=wide#plan', vps.id);
    native.value = (_, call) =>
      call.path === 'workspaces:mine'
        ? [
            { _id: 'wvps', name: 'Ops', role: 'owner' },
            { _id: 'wvps2', name: 'Archive', role: 'owner' },
          ]
        : null;
    await open();
    await click(row(`${name} Work VPS`));
    expect(location.pathname + location.search + location.hash).toBe(place);
  });

  // Found by the review: its workspaces stayed in the menu as if they could be opened.
  test('a home that stops answering after it has said what it holds says so the next time the menu opens', async () => {
    const vps = server('Work VPS');
    native.value = (_, call) => (call.path === 'workspaces:mine' ? [{ _id: 'wvps', name: 'Ops', role: 'owner' }] : null);
    await open();
    expect(switchTo()).toEqual(['Ops Work VPS']);
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await settle();
    expect(rows()).toEqual([]);
    native.health.set(vps.endpointUrl, DOWN);
    // The question for its workspaces is still out: a home that is gone can take long to fail.
    native.holdFetches = true;
    await click(document.querySelector('button'));
    await settle();
    expect(switchTo()).toEqual(['Work VPS Not answering']);
  });

  test('a home that does not answer keeps its row and says so, and a slow one holds up no other', async () => {
    const vps = server('Work VPS');
    const down = server('Spare box');
    native.value = (endpoint, call) => {
      if (endpoint === down.endpointUrl) throw new Error('unreachable');
      return call.path === 'workspaces:mine' ? [{ _id: 'wvps', name: 'Ops', role: 'owner' }] : null;
    };
    native.holdFetches = true;
    await open({ before: () => native.health.set(down.endpointUrl, DOWN) });
    expect(switchTo()).toEqual(['Work VPS Server', 'Spare box Not answering']);
    // The keyboard is on a home's row when its answer comes, and stays there.
    const waiting = row('Work VPS Server') as HTMLElement;
    await act(async () => waiting.focus());
    native.holdFetches = false;
    await act(async () => native.heldFetches.splice(0).forEach((go) => go()));
    await settle();
    await settle();
    expect(switchTo()).toEqual(['Ops Work VPS', 'Spare box Not answering']);
    expect(document.activeElement).toBe(row('Ops Work VPS'));
    await click(row('Spare box Not answering'));
    expect(registry.active().id).toBe(down.id);
    expect(vps.id).not.toBe(down.id);
  });

  test('Add… holds the ways to get another place', async () => {
    await open();
    // Nowhere to go yet, so there is no list of places. Only its own person opens a workspace on this computer.
    expect(rows()).toEqual([`Studio On ${LOCAL}`, 'Add…', 'Manage homes']);
    await click(row('Add…'));
    expect(rows().slice(3)).toEqual(['Create a workspace', 'Add a remote home']);
    await click(row('Add a remote home'));
    await vi.waitFor(async () => {
      await settle();
      expect(byText('Add a remote home', 'h2')).toBeTruthy();
    });
  });

  test('on KRNL Cloud, a workspace is made there, and Join with a code stays greyed out and says why', async () => {
    const [acme] = (await addCloudHomes(ACCOUNT, registry, env.vault)).added;
    act(() => registry.setActive(acme.id));
    await open({ data: { cloudPlan: 'team' } });
    await click(row('Add…'));
    expect(rows().slice(-3, -1)).toEqual(['Create a workspace KRNL Cloud', 'Add a remote home']);
    const join = [...document.querySelectorAll('[role="menuitem"]')].slice(-1)[0];
    expect(join.textContent).toContain('Join with a code');
    expect(join.getAttribute('aria-disabled')).toBe('true');
    expect(join.querySelector('[data-slot="menu-why"]')?.textContent).toBe(JOIN_ON_CLOUD);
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
    const team = registry.add({ name: 'Team', hostType: 'vps', endpointUrl: 'https://team.example.com', authMode: 'workos' });
    expect(canMove(team, native)).toBe(false);
    expect(canMove(vps, native)).toBe(true);
    expect(moveTargets(registry.list())).toEqual([vps]);
  });
});

test('an empty account stays signed in and Check again opens a workspace without another browser sign-in', async () => {
  native.cloudSignIn = { ...ACCOUNT, workspaces: [] };
  const added = vi.fn();
  render(<AddHomeDialog open onOpenChange={() => {}} registry={registry} env={env} host="cloud" onAdded={added} />);
  await settle();
  await click(byText('Sign in to KRNL Cloud', 'button'));
  expect(byText('Signed in as alice@example.com')).toBeTruthy();
  expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
  expect(byText('You have no workspace on KRNL Cloud yet.')).toBeTruthy();
  await click(byText('Create one on the dashboard', 'button'));
  expect(commands()).toContain('cloud_open');
  native.cloudAccount = {
    ...ACCOUNT,
    workspaces: [
      ACCOUNT.workspaces[2],
      { ...ACCOUNT.workspaces[1], status: 'provisioning', origin: null },
      { ...ACCOUNT.workspaces[0], status: 'suspended', origin: null },
    ],
  };
  await click(byText('Check again', 'button'));
  expect(byText('Waiting is waiting for payment.')).toBeTruthy();
  expect(byText('Acme is suspended.')).toBeTruthy();
  expect(byText(/Your workspace Side project is still being set up/, 'p')).toBeTruthy();
  expect(byText('Open the dashboard', 'button')).toBeTruthy();
  expect(added).not.toHaveBeenCalled();
  native.cloudAccount = ACCOUNT;
  await click(byText('Check again', 'button'));
  expect(added).toHaveBeenCalledWith(expect.objectContaining({ cloudWorkspace: ALPHA }));
  expect(commands().filter((c) => c === 'cloud_sign_in')).toHaveLength(1);
});

test('a listing error keeps the account and offers a retry without suggesting an empty account', async () => {
  native.cloudSignIn = { ...ACCOUNT, workspaces: [], error: 'Could not list workspaces.' };
  render(<CloudSignIn registry={registry} env={env} />);
  await settle();
  await click(byText('Sign in to KRNL Cloud', 'button'));
  expect(byText('Could not list workspaces.')).toBeTruthy();
  expect(byText('Create one on the dashboard', 'button')).toBeUndefined();
  expect(byText('Check again', 'button')).toBeTruthy();
  expect(byText('Use another account', 'button')).toBeTruthy();
});
