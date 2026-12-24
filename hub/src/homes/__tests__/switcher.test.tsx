// @vitest-environment happy-dom
// The sidebar's homes: the switcher lists Local, VPS and Cloud homes with their badges and status, opens
// another home, adds one with a tested connection (its token kept in the keychain first, never in
// localStorage), renames and removes one (forgetting its token and what this device kept for it), and
// HomesRoot opens each home on a client of its own, with the switcher always in reach and Back and Forward
// kept in the home they belong to. The page is the desktop app's window, with a stand-in native side.
import { act, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Toaster } from 'sonner';
import { useConvex } from '../../backend/react';
import type { ConvexReactClient } from '../../backend/client';
import { CLOUD_DASHBOARD } from '../cloud';
import { createHomeEnv, type HomeEnv } from '../connection';
import { HISTORY_HOME, HomesContext, openPlace, switchHome } from '../context';
import { HomesRoot } from '../HomesRoot';
import { BACK_TO_LOCAL, homeLabel } from '../HomeBadge';
import { AddHomeDialog, ManageHomesDialog } from '@/lib/lazyPages';
import { HomeSwitcher } from '../HomeSwitcher';
import { createHomeRegistry, HOMES_KEY, LOCAL_HOME, type HomeRegistry } from '../registry';
import { forgetHomeData, homeRemoved, homeScopedKey, markHomeRemoved } from '../scope';
import type { HomeVault } from '../vault';
import { rememberDesktopPlace } from '@/lib/desktopNavigation';
import { asDesktopWindow, fakeNative, MemoryStorage, type FakeNative } from './fakes';
import { LocalHomeOnly } from '../LocalHomeOnly';
import { chatDraftKey, writeChatDraft } from '@/chat/drafts';
import { draftPrefix } from '@/issues/newIssueDraft';
import { writeBackup } from '@/docs/saveState';
import { removeLine } from '../removeLine';
import { STATUS_CHECKS_AT_ONCE } from '../status';
import { useSaveGuard, type GuardedEditor } from '../../docs/saveGuard';
import { Sharing } from '../../pages/Settings';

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
let native: FakeNative;
let undoWindow: () => void;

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

// The two windows load when they are first opened. Here they are loaded before anything opens them.
beforeAll(() => Promise.all([AddHomeDialog.warm(), ManageHomesDialog.warm()]));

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
  native.accepted.add(TOKEN);
  undoWindow = asDesktopWindow(native);
  registry = createHomeRegistry(localStorage, { session: sessionStorage });
  env = createHomeEnv(native);
  forgotten = [];
  const vault = env.vault;
  const watched: HomeVault = {
    ...vault,
    forget: async (home) => {
      forgotten.push(home.authRef!);
      await vault.forget(home);
    },
  };
  env.vault = watched;
  // The page's own fetch is the Local home's only.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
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
  undoWindow();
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

// The homes' own tests, without the KRNL Cloud dashboard's health check the add dialog makes (cloud.test.tsx).
const probes = () =>
  native.calls
    .filter((c) => c.command === 'remote_home_probe' && c.args.endpoint !== CLOUD_DASHBOARD)
    .map((c) => c.args);

describe('the sidebar switcher', () => {
  test('lists Local, VPS and Cloud homes with badges and status, and opens the one chosen', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    registry.add({ name: 'KRNL Cloud', hostType: 'cloud', endpointUrl: 'https://me.krnlcloud.app', authMode: 'token' });
    registry.add({ name: 'Berlin', hostType: 'vps', endpointUrl: 'https://berlin.example.com', authMode: 'token' });
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(<Switcher client={client} />);
    await settle();
    const trigger = document.querySelector('[data-testid="home-switcher"]')!;
    // This machine's own home goes by "This Mac" or "This computer", which says where it runs: no "Local" badge.
    expect(trigger.getAttribute('aria-label')).toBe(`Home: ${homeLabel(LOCAL_HOME)}. Switch home`);
    expect(trigger.textContent).toContain(homeLabel(LOCAL_HOME));
    expect(trigger.textContent).not.toMatch(/local/i);
    expect(trigger.querySelector('[data-host]')).toBeNull();
    expect(trigger.querySelector('[data-status="online"]')).toBeTruthy();

    await click(trigger);
    const items = [...document.querySelectorAll<HTMLElement>('[data-home]')];
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^(Connected)?This (Mac|computer)$/),
      expect.stringContaining('Work VPS'),
      expect.stringContaining('KRNL Cloud'),
      expect.stringContaining('Berlin'),
    ]);
    // A badge only where the name does not already say where the home runs.
    expect(items.map((i) => i.querySelector('[data-host]')?.textContent ?? null)).toEqual([null, null, null, 'VPS']);
    // A quiet tag in sentence case and the sans face: no uppercase label, no mono (spec 2.8).
    expect(items[3].querySelector('[data-host]')?.className).not.toMatch(/uppercase|font-mono/);
    // Remote homes were asked whether they answer, by the native side.
    expect(probes().map((p) => p.endpoint)).toEqual(
      expect.arrayContaining(['https://vps.example.com', 'https://me.krnlcloud.app']),
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
    await settle();
    expect(document.querySelector('[data-home="' + vps.id + '"] [data-status="online"]')).toBeTruthy();

    history.replaceState(null, '', '/w/local-workspace/inbox');
    await click(items[1]);
    expect(registry.active().id).toBe(vps.id);
    // The routes named the Local home's workspace: the new home starts at its root.
    expect(location.pathname).toBe('/');
  });

  test(`asks at most ${STATUS_CHECKS_AT_ONCE} homes at once whether they answer, however many there are (R2 #4)`, async () => {
    for (let n = 1; n <= 5; n++)
      registry.add({
        name: `VPS ${n}`,
        hostType: 'vps',
        endpointUrl: `https://vps${n}.example.com`,
        authMode: 'token',
      });
    native.holdProbes = true;
    render(<Switcher client={{ close: async () => {} } as unknown as ConvexReactClient} />);
    await settle();
    expect(probes()).toHaveLength(STATUS_CHECKS_AT_ONCE);
    native.held.shift()!();
    await settle();
    expect(probes()).toHaveLength(STATUS_CHECKS_AT_ONCE + 1);
    for (let i = 0; i < 10 && native.held.length; i++) {
      for (const go of native.held.splice(0)) go();
      await settle();
    }
    expect(probes()).toHaveLength(5);
    expect(document.querySelectorAll('[data-testid="home-switcher"]')).toHaveLength(1);
  });

  test('is shown only in the desktop app, never on a page without its native side (#4)', async () => {
    undoWindow();
    vi.stubEnv('VITE_KRNL_HOMES', '1');
    render(<Switcher client={{} as ConvexReactClient} />);
    expect(document.querySelector('[data-testid="home-switcher"]')).toBeNull();
  });
});

describe('Add remote home', () => {
  async function openAdd() {
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Add a remote home/, '[role="menuitem"]'));
    expect(byText('Add a remote home', 'h2')).toBeTruthy();
  }

  test('one address opens a WorkOS home through the browser without a token field', async () => {
    const endpoint = 'https://team.example.com';
    native.health.set(endpoint, { ok: true, homeAuth: 'workos' });
    await openAdd();
    await type(document.getElementById('home-url'), endpoint);
    await click(byText('Continue', 'button'));
    expect(document.getElementById('home-token')).toBeNull();
    expect(probes()).toEqual([{ endpoint, token: null, authRef: null }]);
    await click(byText('Sign in with your browser', 'button'));
    const added = registry.list()[1];
    expect(added).toMatchObject({ name: 'team.example.com', authMode: 'workos', endpointUrl: endpoint });
    expect(native.calls.find((c) => c.command === 'remote_home_sign_in')?.args).toMatchObject({
      endpoint,
      authRef: added.authRef,
    });
    expect(registry.active().id).toBe(added.id);
  });

  test('changing the address clears the token and checks the new server first', async () => {
    await openAdd();
    native.health.set('https://one.example.com', { ok: true, homeAuth: 'token' });
    await type(document.getElementById('home-url'), 'https://one.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-token'), TOKEN);
    await type(document.getElementById('home-url'), 'https://two.example.com');
    expect(document.getElementById('home-token')).toBeNull();
    await click(byText('Continue', 'button'));
    expect((document.getElementById('home-token') as HTMLInputElement).value).toBe('');
    expect(probes().every((probe) => probe.token === null)).toBe(true);
  });

  test('refuses plain http, tests the connection, and keeps the token in the keychain only', async () => {
    await openAdd();
    expect(document.getElementById('home-token')).toBeNull();
    expect(document.getElementById('home-auth')).toBeNull();
    expect(document.body.textContent).not.toMatch(/WorkOS|Auth mode/);
    await type(document.getElementById('home-url'), 'http://vps.example.com');
    await click(byText('Continue', 'button'));
    expect(document.getElementById('home-url-error')?.textContent).toMatch(/https/);
    expect(probes()).toHaveLength(0);

    await type(document.getElementById('home-url'), 'https://vps.example.com/');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'ROG VPS');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Test connection', 'button'));
    await settle();
    const status = document.querySelector('[data-probe]');
    expect(status?.getAttribute('data-probe')).toBe('ok');
    expect(status?.textContent).toMatch(/accepted this token/);
    expect(probes().slice(-1)[0]).toEqual({ endpoint: 'https://vps.example.com', token: TOKEN, authRef: null });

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
    // The keychain was written before the home was listed (#14).
    const save = native.calls.findIndex((c) => c.command === 'remote_home_save');
    expect(save).toBeGreaterThanOrEqual(0);
    expect(native.records.get(added.authRef!)).toEqual({ endpoint: 'https://vps.example.com', token: TOKEN });
    expect(await env.vault.has(added)).toBe(true);
    for (let i = 0; i < localStorage.length; i++)
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain(TOKEN);
    expect(localStorage.getItem(HOMES_KEY)).toContain('https://vps.example.com');
  });

  test('an invite link fills the address, is not spent by the test, and is traded once for a token of its own', async () => {
    const code = 'krnli1.' + 'Q'.repeat(43);
    native.invites.add(code);
    await openAdd();
    // The whole link pasted into the address field: the address keeps the server, the invite field the link.
    await type(document.getElementById('home-url'), `https://vps.example.com/auth/invite#${code}`);
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'Team VPS');
    expect((document.getElementById('home-url') as HTMLInputElement).value).toBe('https://vps.example.com');
    expect((document.getElementById('home-token') as HTMLInputElement).value).toBe(
      `https://vps.example.com/auth/invite#${code}`,
    );
    expect(document.querySelector('[data-testid="home-token-hint"]')?.textContent).toMatch(/works once/);
    await click(byText('Test connection', 'button'));
    await settle();
    expect(document.querySelector('[data-probe]')?.textContent).toMatch(/invite is used when you add the home/);
    // The test sent no token and spent nothing.
    expect(probes().slice(-1)[0]).toEqual({ endpoint: 'https://vps.example.com', token: null, authRef: null });
    expect(native.invites.has(code)).toBe(true);

    await click(byText('Add home', 'button'));
    await settle();
    const added = registry.list()[1];
    expect(document.querySelector('[role="alert"]')?.textContent ?? null).toBeNull();
    expect(added).toMatchObject({ name: 'Team VPS', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const redeem = native.calls.filter((c) => c.command === 'remote_home_redeem');
    expect(redeem).toHaveLength(1);
    expect(redeem[0].args).toMatchObject({ authRef: added.authRef, endpoint: 'https://vps.example.com', code });
    expect(redeem[0].args.device).toMatch(/^KRNL OS desktop/);
    expect(native.calls.some((c) => c.command === 'remote_home_save')).toBe(false);
    expect(native.invites.has(code)).toBe(false);
    expect(await env.vault.has(added)).toBe(true);
    for (let i = 0; i < localStorage.length; i++)
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain(code);
  });

  test('an invite for another server, or one already used, adds no home', async () => {
    const code = 'krnli1.' + 'R'.repeat(43);
    await openAdd();
    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'Team VPS');
    await type(document.getElementById('home-token'), `https://other.example.com/auth/invite#${code}`);
    await click(byText('Add home', 'button'));
    await settle();
    expect(byText('This invite is for https://other.example.com, not this server.', '[role="alert"]')).toBeTruthy();
    // The code alone, but the server no longer knows it.
    await type(document.getElementById('home-token'), code);
    await click(byText('Add home', 'button'));
    await settle();
    expect(byText(/not one this server knows/, '[role="alert"]')).toBeTruthy();
    expect(registry.list().map((h) => h.id)).toEqual(['local']);
    expect(native.records.size).toBe(0);
  });

  test('a token the keychain would not keep leaves no home behind (#14)', async () => {
    native.fail.set('remote_home_save', 'The system keychain refused to keep the token.');
    await openAdd();
    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'ROG VPS');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Add home', 'button'));
    await settle();
    expect(byText('The system keychain refused to keep the token.', '[role="alert"]')).toBeTruthy();
    expect(registry.list().map((h) => h.id)).toEqual(['local']);
    expect(localStorage.getItem(HOMES_KEY)).toBeNull();
  });

  test('a home this device would not list leaves no token behind (R2 #7)', async () => {
    // Storage that will not keep the list (full, or blocked).
    const full = new MemoryStorage();
    full.setItem = (key: string, value: string) => {
      if (key === HOMES_KEY) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      MemoryStorage.prototype.setItem.call(full, key, value);
    };
    registry = createHomeRegistry(full, { session: sessionStorage });
    await openAdd();
    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'ROG VPS');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Add home', 'button'));
    await settle();
    expect(byText(/would not keep the change to your homes/, '[role="alert"]')).toBeTruthy();
    expect(registry.list().map((h) => h.id)).toEqual(['local']);
    // The token saved first was forgotten again, at its own address.
    expect(native.calls.filter((c) => c.command === 'remote_home_save')).toHaveLength(1);
    expect(native.calls.filter((c) => c.command === 'remote_home_forget').map((c) => c.args.endpoint)).toEqual([
      'https://vps.example.com',
    ]);
    expect(native.records.size).toBe(0);
  });

  test('says clearly when the server cannot be reached or refuses the token', async () => {
    native.health.set('https://down.example.com', {
      ok: false,
      kind: 'unreachable',
      message: 'Could not reach the server. Check the address and that krnl-serve is running.',
    });
    await openAdd();
    await type(document.getElementById('home-url'), 'https://down.example.com');
    await click(byText('Continue', 'button'));
    await settle();
    expect(document.querySelector('[data-probe]')?.getAttribute('data-probe')).toBe('unreachable');
    expect(document.querySelector('[data-probe]')?.textContent).toMatch(/Could not reach/);

    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-token'), 'a-token-the-server-does-not-know');
    await click(byText('Test connection', 'button'));
    await settle();
    expect(document.querySelector('[data-probe]')?.getAttribute('data-probe')).toBe('auth');
    expect(document.querySelector('[data-probe]')?.textContent).toBe('The server refused this token.');
  });

  test('an answer for an earlier test, or for a form changed since, is not shown (#13)', async () => {
    await openAdd();
    await type(document.getElementById('home-url'), 'https://vps.example.com');
    await click(byText('Continue', 'button'));
    native.holdProbes = true;
    await type(document.getElementById('home-token'), 'a-token-the-server-does-not-know');
    await click(byText('Test connection', 'button'));
    // The person fixes the token while that test is out, and tests again.
    await type(document.getElementById('home-token'), TOKEN);
    expect(document.querySelector('[data-probe]')).toBeNull();
    await click(byText('Test connection', 'button'));
    const [older, newer] = native.held.splice(0);
    // The newer test answers first; the older one's answer, arriving last, is dropped.
    native.health.set('https://vps.example.com', { ok: false, kind: 'starting', message: 'Starting.' });
    await act(async () => newer());
    await settle();
    native.health.set('https://vps.example.com', { ok: true, message: 'Stale.' });
    await act(async () => older());
    await settle();
    expect(document.querySelector('[data-probe]')?.textContent).toBe('Starting.');
  });
});

describe('Manage homes', () => {
  test('signing out of a WorkOS home forgets its grant, keeps its address and returns to Local', async () => {
    const team = registry.add({
      name: 'Team',
      hostType: 'vps',
      endpointUrl: 'https://team.example.com',
      authMode: 'workos',
    });
    await env.vault.signIn(team, 'Laptop');
    registry.setActive(team.id);
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    await click(byText('Sign out', 'button'));
    expect(forgotten).toEqual([team.authRef]);
    expect(registry.active()).toEqual(LOCAL_HOME);
    expect(registry.list()).toContainEqual(team);
    expect(await env.vault.has(team)).toBe(false);
  });

  test('signing out of a WorkOS home takes the messages and issues half written in it, and no other home\'s', async () => {
    const team = registry.add({ name: 'Team', hostType: 'vps', endpointUrl: 'https://team.example.com', authMode: 'workos' });
    await env.vault.signIn(team, 'Laptop');
    registry.setActive(team.id);
    const chat = { text: 'Half written', question: false, mentions: [], unsent: [] };
    for (const id of [LOCAL_HOME.id, team.id, 'other']) {
      writeChatDraft(chatDraftKey(id, 'm1', 'c1'), chat);
      localStorage.setItem(`${draftPrefix(id, 'w1', 'm1')}a`, '{}');
    }
    // A page keeps what is not saved yet, as it does when the person signs out of everything.
    writeBackup('d1', [], team.id);
    const signOut = async () => {
      render(<Switcher client={{} as ConvexReactClient} />);
      await click(document.querySelector('[data-testid="home-switcher"]'));
      await click(byText(/Manage homes/, '[role="menuitem"]'));
      await click(byText('Sign out', 'button'));
    };
    const typed = () => Object.keys(localStorage).filter((k) => /chat|issueDraft/.test(k)).sort();
    const before = typed();
    expect(before).toHaveLength(6);

    // Refused, the person is still signed in, and their typing stays.
    const { forget } = env.vault;
    env.vault.forget = () => Promise.reject(new Error('The keychain is locked.'));
    await signOut();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Could not sign out. Try again.');
    expect(typed()).toEqual(before);

    env.vault.forget = forget;
    await click(byText('Sign out', 'button'));
    expect(registry.active()).toEqual(LOCAL_HOME);
    expect(typed()).toEqual(before.filter((k) => !k.includes(team.id)));
    expect(localStorage.getItem(homeScopedKey('atlas.unsaved.d1', team.id))).toBeTruthy();
  });

  test('renames a remote home, removes it with its token and its data here, and never offers to remove Local', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    await env.vault.save(vps, TOKEN);
    registry.setActive(vps.id);
    // Board changes queued for this home, and the Local home's own (#2).
    const queued = homeScopedKey('atlas.canvas.outbox.b1', vps.id);
    const change = { label: 'Move', op: '{}', inv: '{}' };
    localStorage.setItem(queued, JSON.stringify([{ ...change, hid: 'h1' }, { ...change, hid: 'h2' }]));
    localStorage.setItem('atlas.canvas.outbox.b1', '[]');
    // A board whose queue has emptied holds nothing unsent; two accounts hold typing not yet saved on the server.
    localStorage.setItem(homeScopedKey('atlas.canvas.outbox.b2', vps.id), '[]');
    writeBackup('d1', [], vps.id);
    localStorage.setItem(homeScopedKey('me.atlas.native-doc-draft.v1.d1.s1', vps.id), '{}');
    localStorage.setItem(homeScopedKey('me.atlas.native-doc-draft.v1.d1.s2', vps.id), '{}');
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    const local = document.querySelector('li[data-home="local"]')!;
    // This computer's home goes by one name: no "This device" or "Local" beside "This Mac".
    expect(local.textContent).toContain(homeLabel(LOCAL_HOME));
    expect(local.textContent).not.toMatch(/This device|Local/);
    expect([...local.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Remove');

    const row = () => document.querySelector(`li[data-home="${vps.id}"]`)!;
    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Rename'));
    await type(row().querySelector('input'), 'ROG');
    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Save'));
    expect(registry.get(vps.id)?.name).toBe('ROG');

    await click([...row().querySelectorAll('button')].find((b) => b.textContent === 'Remove'));
    // An invite works once, so the confirm promises nothing about adding it back. It says what goes with the
    // home, and counts what is unsent.
    const said = [...document.querySelectorAll('[data-slot$="description"]')].map((d) => d.textContent ?? '').join(' ');
    expect(said).toMatch(
      /This (Mac|computer) forgets the home and any saved token\. It deletes 2 page drafts, 2 unsent changes to 1 canvas and any unfinished exports\. This covers every account of this home on this device\. The server and its workspaces stay\./,
    );
    expect(said).not.toContain('add it again');
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(forgotten).toEqual([vps.authRef]);
    expect(await env.vault.has(vps)).toBe(false);
    expect(registry.list().map((h) => h.id)).toEqual(['local']);
    expect(registry.active().id).toBe('local');
    expect(localStorage.getItem(queued)).toBeNull();
    expect(localStorage.getItem('atlas.canvas.outbox.b1')).toBe('[]');
  });

  test('a stale Remove confirmation in a second window never clears the removal marker', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    const row = document.querySelector(`li[data-home="${vps.id}"]`)!;
    await click([...row.querySelectorAll('button')].find((b) => b.textContent === 'Remove'));

    // First window finishes removing the home while this confirmation stays open.
    const other = createHomeRegistry(localStorage, { session: new MemoryStorage() });
    markHomeRemoved(vps.id);
    forgetHomeData(vps.id);
    other.remove(vps.id);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: HOMES_KEY }));
    });

    // Confirming the stale dialog fails because the home is gone, without rolling back the marker.
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(homeRemoved(homeScopedKey('atlas.unsaved.d1', vps.id))).toBe(true);
    expect(writeBackup('d1', [], vps.id)).toBe(false);
  });

  test('a storage clean-up failure keeps the home in the list so removal can be retried', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    const backup = homeScopedKey('atlas.unsaved.d1', vps.id);
    writeBackup('d1', [], vps.id);
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    const row = document.querySelector(`li[data-home="${vps.id}"]`)!;
    await click([...row.querySelectorAll('button')].find((b) => b.textContent === 'Remove'));

    const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => {
      throw new Error('blocked');
    });
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    removeSpy.mockRestore();
    expect(registry.get(vps.id)).toBeTruthy();
    expect(localStorage.getItem(backup)).toBeTruthy();

    // Retry once storage works again.
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(registry.get(vps.id)).toBeUndefined();
    expect(localStorage.getItem(backup)).toBeNull();
  });

  test('recounts drafts when another window writes one and again before confirming removal', async () => {
    const vps = registry.add({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    const chat = { text: 'draft', question: false, mentions: [], unsent: [] };
    writeChatDraft(chatDraftKey(vps.id, 'm1', 'c1'), chat);
    writeChatDraft(chatDraftKey(vps.id, 'm1', 'c2'), chat);
    render(<Switcher client={{} as ConvexReactClient} />);
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Manage homes/, '[role="menuitem"]'));
    const row = document.querySelector(`li[data-home="${vps.id}"]`)!;
    await click([...row.querySelectorAll('button')].find((b) => b.textContent === 'Remove'));

    const desc = () => [...document.querySelectorAll('[data-slot$="description"]')].map((d) => d.textContent ?? '').join(' ');
    expect(desc()).toContain('2 chat drafts');

    // Another window saves a third draft and fires storage: the dialog updates live.
    const third = chatDraftKey(vps.id, 'm1', 'c3');
    writeChatDraft(third, chat);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: third }));
    });
    expect(desc()).toContain('3 chat drafts');

    // A fourth draft lands before confirm without a storage event: confirm recounts and stays open.
    writeChatDraft(chatDraftKey(vps.id, 'm1', 'c4'), chat);
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(registry.get(vps.id)).toBeTruthy();
    expect(desc()).toContain('4 chat drafts');

    // Confirming again with the updated count removes the home.
    await click([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Remove').slice(-1)[0]);
    await settle();
    expect(registry.get(vps.id)).toBeUndefined();
  });

  test('counts each account and each valid draft without reviving expired backups', () => {
    const vps = registry.add({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const now = Date.UTC(2026, 11, 12);
    const chat = { text: 'draft', question: false, mentions: [], unsent: [] };
    for (const member of ['one', 'two']) {
      writeChatDraft(chatDraftKey(vps.id, member, 'channel'), chat, now);
      localStorage.setItem(homeScopedKey(`${member}.atlas.native-doc-draft.v1.d1.s1`, vps.id), '{}');
    }
    writeChatDraft(chatDraftKey(vps.id, 'one', 'channel', 'thread'), chat, now);
    writeChatDraft(chatDraftKey(vps.id, 'two', 'old'), chat, 1);
    writeChatDraft(chatDraftKey('another', 'two', 'channel'), chat, now);
    writeBackup('expired', [], vps.id, 1);
    const prefix = draftPrefix(vps.id, 'workspace', 'one');
    localStorage.setItem(prefix + 'fresh', JSON.stringify({ projectId: 'p', title: 'draft', savedAt: now }));
    localStorage.setItem(prefix + 'old', JSON.stringify({ projectId: 'p', title: 'draft', savedAt: 1 }));
    localStorage.setItem(prefix + 'blank', JSON.stringify({ projectId: 'p', title: ' ', savedAt: now }));
    expect(removeLine(vps, localStorage, now)).toContain('2 page drafts, 3 chat drafts, 1 New issue draft');
    expect(removeLine(vps, null, now)).toContain('and any other drafts');
  });

  test('a Cloud home has no token of its own and counts only its own changes', () => {
    const cloud = registry.add({
      name: 'Studio',
      hostType: 'cloud',
      endpointUrl: 'https://studio.example.com',
      authMode: 'cloud',
      cloudWorkspace: '12345678-1234-1234-1234-123456789abc',
    });
    localStorage.setItem(homeScopedKey('atlas.canvas.outbox.b1', cloud.id), '[{}]');
    localStorage.setItem(homeScopedKey('atlas.unsaved.d1', 'other'), '{}');
    expect(removeLine(cloud)).toContain('forgets the home. It deletes 1 unsent change to 1 canvas and any unfinished exports.');
    localStorage.setItem(homeScopedKey('atlas.canvas.outbox.b2', cloud.id), '[{}]');
    expect(removeLine(cloud)).toContain('2 unsent changes to 2 canvases');
  });

  test('a home with nothing unsent is still said to take its drafts and unsent changes with it', () => {
    const vps = registry.add({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    // The Local home's own drafts are not the removed home's.
    localStorage.setItem('atlas.unsaved.d1', '{"blocks":[],"savedAt":1}');
    expect(removeLine(vps)).toMatch(
      /^This (Mac|computer) forgets the home and any saved token\. It deletes any drafts, unsent changes and unfinished exports\. This covers every account of this home on this device\. The server and its workspaces stay\.$/,
    );
  });
});

describe('HomesRoot', () => {
  const seen: ConvexReactClient[] = [];
  function Probe() {
    const client = useConvex();
    if (!seen.includes(client)) seen.push(client);
    return <p data-testid="app">{client.homeId}</p>;
  }
  // One object, as the app's own sign-in keeps: a new token getter each render would sign in again in a loop.
  const localAuth = { isLoading: false, user: { id: 'me' }, getAccessToken: async () => 'local-launch-token' };
  const useLocalAuth = () => localAuth;
  const open = (children: React.ReactNode = <Probe />) =>
    render(
      <HomesRoot useLocalAuth={useLocalAuth} registry={registry} env={env}>
        {children}
      </HomesRoot>,
    );
  const addVps = () =>
    registry.add({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });

  test('only a successful save announces sign-in, in the home that opens', async () => {
    const endpoint = 'https://studio.example.com';
    native.health.set(endpoint, { ok: true, homeAuth: 'workos' });
    native.fail.set('remote_home_sign_in', 'Could not save your sign-in.');
    open(
      <>
        <Probe />
        <Toaster />
      </>,
    );
    await click(document.querySelector('[data-testid="home-switcher"]'));
    await click(byText(/Add a remote home/, '[role="menuitem"]'));
    await type(document.getElementById('home-url'), endpoint);
    await click(byText('Continue', 'button'));
    await click(byText('Sign in with your browser', 'button'));
    expect(byText('Could not save your sign-in.', '[role="alert"]')).toBeTruthy();
    expect(byText(/Signed in to studio\.example\.com/, '[data-sonner-toast]')).toBeUndefined();
    expect(registry.list()).toHaveLength(1);
    native.fail.delete('remote_home_sign_in');
    await click(byText('Sign in with your browser', 'button'));
    expect(native.records.has(registry.active().authRef!)).toBe(true);
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(registry.active().id);
    await act(async () => {
      await vi.waitFor(() =>
        expect(byText('Signed in to studio.example.com as ana@example.com', '[data-sonner-toast]')).toBeTruthy(),
      );
    });
  });

  test('signing back in names the account that approved this sign-in', async () => {
    const team = registry.add({
      name: 'Studio',
      hostType: 'vps',
      endpointUrl: 'https://studio.example.com',
      authMode: 'workos',
    });
    registry.setActive(team.id);
    native.workosEmail = 'lee@example.com';
    open(<Toaster />);
    await act(async () => {
      await vi.waitFor(() => expect(byText('Sign in with your browser', 'button')).toBeTruthy());
    });
    await click(byText('Sign in with your browser', 'button'));
    await act(async () => {
      await vi.waitFor(() =>
        expect(byText('Signed in to Studio as lee@example.com', '[data-sonner-toast]')).toBeTruthy(),
      );
    });
  });

  test('opens each home on a client of its own, closes the last one, and asks for a token it does not have', async () => {
    seen.length = 0;
    open();
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');
    const local = seen[0];

    const vps = addVps();
    await act(async () => registry.setActive(vps.id));
    await settle();
    // No token on this device yet: the gate asks for one, and the app is not shown.
    expect(document.querySelector('[data-home-gate="needs-token"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="app"]')).toBeNull();
    expect(local.isClosed).toBe(true);
    // The switcher is in reach on the gate, where no sidebar is (#12).
    expect(document.querySelector('[data-testid="home-switcher"]')).toBeTruthy();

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

  test('a saved token the server refuses asks for a new one, and an unreachable server offers to try again (#12)', async () => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: 'an-old-revoked-token-0123456789' });
    registry.setActive(vps.id);
    open();
    await settle();
    await settle();
    expect(document.querySelector('[data-home-gate="auth-invalid"]')).toBeTruthy();
    expect(document.querySelector('label[for="gate-token"]')?.textContent).toBe('New bearer token');
    await type(document.getElementById('gate-token'), TOKEN);
    await click(byText('Connect', 'button'));
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(vps.id);
    expect(native.records.get(vps.authRef!)?.token).toBe(TOKEN);

    await act(async () => registry.setActive('local'));
    native.health.set(vps.endpointUrl, { ok: false, kind: 'timeout', message: 'The server did not answer in time.' });
    await act(async () => registry.setActive(vps.id));
    await settle();
    await settle();
    expect(document.querySelector('[data-home-gate="offline"]')).toBeTruthy();
    native.health.clear();
    await click(byText('Try again', 'button'));
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(vps.id);
  });

  test('the switcher floats wherever the sidebar is not, and an error in a home keeps the way back (#12)', async () => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: TOKEN });
    // An app with a sidebar: the docked switcher stands in for the floating one.
    open(<HomeSwitcher />);
    await settle();
    expect(document.querySelectorAll('[data-testid="home-switcher"]')).toHaveLength(1);
    // Onboarding, an empty home: no sidebar, so one floats.
    open(<p>Welcome</p>);
    await settle();
    expect(document.querySelectorAll('[data-testid="home-switcher"]')).toHaveLength(1);

    registry.setActive(vps.id);
    function Broken(): React.ReactNode {
      throw new Error('The workspace list could not be read.');
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    open(<Broken />);
    await settle();
    await settle();
    quiet.mockRestore();
    expect(document.querySelector(`[data-home-error="${vps.id}"]`)?.textContent).toContain(
      'The workspace list could not be read.',
    );
    expect(document.querySelector('[data-testid="home-switcher"]')).toBeTruthy();
    await click(byText(BACK_TO_LOCAL, 'button'));
    expect(registry.active().id).toBe('local');
  });

  test('Back and Forward stay in the home they belong to, and each home keeps its own last place (#9)', async () => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: TOKEN });
    rememberDesktopPlace('/w/local-ws/inbox', 'local');
    rememberDesktopPlace('/w/vps-ws/docs', vps.id);
    open();
    await settle();
    history.pushState(null, '', '/w/local-ws/inbox');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');

    await act(async () => switchHome(registry, vps.id));
    await settle();
    // The VPS opens at its own last place, never at the Local workspace's path.
    expect(location.pathname).toBe('/w/vps-ws/docs');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe(vps.id);

    // Back reaches an entry of the Local home: Local opens again, at that entry.
    const routerHeard = vi.fn();
    addEventListener('popstate', routerHeard);
    await act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 20));
    });
    await settle();
    removeEventListener('popstate', routerHeard);
    expect(registry.active().id).toBe('local');
    expect(location.pathname).toBe('/w/local-ws/inbox');
    expect(routerHeard).not.toHaveBeenCalled();
  });

  test('a page of the home that is open already opens there, and its router hears of it', async () => {
    open();
    await settle();
    history.pushState(null, '', '/w/local-ws/inbox');
    const routerHeard = vi.fn();
    addEventListener('popstate', routerHeard);
    openPlace(registry, 'local', '/w/local-ws/p/p1/chat/c1?m=m1');
    expect(location.pathname + location.search).toBe('/w/local-ws/p/p1/chat/c1?m=m1');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');
    expect(routerHeard).toHaveBeenCalledTimes(1);
    // The open home's own name in the list of homes still changes nothing.
    switchHome(registry, 'local');
    expect(location.pathname).toBe('/w/local-ws/p/p1/chat/c1');
    removeEventListener('popstate', routerHeard);
  });

  test.each([false, true])('an open editor keeps typing only while its home exists (removed elsewhere %s)', async (removed) => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: TOKEN });
    registry.setActive(vps.id);
    // An editor as DocEditor keeps one: its home from its own client, and typing never saved.
    function Editor() {
      const client = useConvex();
      const [homeId] = useState(client.homeId);
      const editor = useMemo(
        () =>
          ({
            document: [{ id: 'b1', typed: `in ${client.homeId}` }],
            onChange: () => () => {},
            replaceBlocks: () => {},
            _tiptapEditor: {},
          }) as unknown as GuardedEditor,
        [client],
      );
      const failed = useRef(false);
      useSaveGuard(editor, 'd1', failed, homeId, () => true);
      return <p data-testid="app">{client.homeId}</p>;
    }
    open(<Editor />);
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(vps.id);
    if (removed) {
      const other = createHomeRegistry(localStorage, { session: new MemoryStorage() });
      markHomeRemoved(vps.id);
      other.remove(vps.id);
      forgetHomeData(vps.id);
      await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: HOMES_KEY })); });
    } else {
      await act(async () => switchHome(registry, 'local'));
    }
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');
    const kept = localStorage.getItem(homeScopedKey('atlas.unsaved.d1', vps.id));
    if (removed) expect(kept).toBeNull();
    else expect(kept).toContain(`in ${vps.id}`);
    // Local's own backup holds nothing from the VPS (the Local editor's own cleanup has not run yet).
    expect(localStorage.getItem('atlas.unsaved.d1') ?? '').not.toContain(vps.id);
  });

  test("the MCP review is always the Local home's, however the window reaches it (R2 #2)", async () => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: TOKEN });
    // The desktop app's handoff loads the review in a window that had the VPS open.
    registry.setActive(vps.id);
    history.replaceState(null, '', '/connect/mcp#review-mcp=req-1');
    open();
    await settle();
    expect(registry.active().id).toBe('local');
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');
    expect(location.pathname + location.hash).toBe('/connect/mcp#review-mcp=req-1');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');

    // A link to it from inside the VPS opens Local there too.
    await act(async () => switchHome(registry, vps.id));
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe(vps.id);
    await act(async () => history.pushState(null, '', '/connect/mcp?client_id=x'));
    await settle();
    expect(registry.active().id).toBe('local');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');
  });

  test('the review page shows nothing inside a remote home, and opens Local (R2 #2)', async () => {
    const vps = addVps();
    const client = { homeId: vps.id } as ConvexReactClient;
    render(
      <HomesContext.Provider value={{ registry, env, home: vps, client }}>
        <LocalHomeOnly>
          <p data-testid="review">Review</p>
        </LocalHomeOnly>
      </HomesContext.Provider>,
    );
    await settle();
    expect(document.querySelector('[data-testid="review"]')).toBeNull();
    expect(registry.active().id).toBe('local');
  });

  test('a home removed in another window opens Local at its root, and Back to a removed home goes to the root too (R2 #6)', async () => {
    const vps = addVps();
    native.records.set(vps.authRef!, { endpoint: vps.endpointUrl, token: TOKEN });
    registry.setActive(vps.id);
    open();
    await settle();
    await settle();
    history.pushState(null, '', '/w/vps-ws/docs');
    // Another window removes the VPS: this one opens Local, at Local's root, not at the VPS's address.
    localStorage.setItem(HOMES_KEY, '[]');
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: HOMES_KEY }));
    });
    await settle();
    expect(registry.active().id).toBe('local');
    expect(location.pathname).toBe('/');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');
    expect(document.querySelector('[data-testid="app"]')?.textContent).toBe('local');

    // An entry of a removed home, reached by Back: the mounted router is told, at the open home's root.
    const gone = addVps();
    native.records.set(gone.authRef!, { endpoint: gone.endpointUrl, token: TOKEN });
    await act(async () => switchHome(registry, gone.id));
    await settle();
    history.pushState(null, '', '/w/gone-ws/inbox');
    await act(async () => switchHome(registry, 'local'));
    await settle();
    registry.remove(gone.id);
    const routerHeard = vi.fn(() => location.pathname);
    addEventListener('popstate', routerHeard);
    await act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 20));
    });
    await settle();
    removeEventListener('popstate', routerHeard);
    expect(registry.active().id).toBe('local');
    expect(location.pathname).toBe('/');
    expect(routerHeard).toHaveBeenCalledTimes(1);
    expect(routerHeard.mock.results[0].value).toBe('/');
    expect((history.state as Record<string, unknown>)[HISTORY_HOME]).toBe('local');
  });
});

describe("a local workspace's Sharing tab", () => {
  test('says it is just you, never that the workspace moves, and opens Add Remote Home on KRNL Cloud', async () => {
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
        <Sharing />
      </HomesContext.Provider>,
    );
    await settle();
    const card = document.querySelector<HTMLElement>('[data-slot="sharing-card"]')!;
    expect(card.querySelector('h2')?.textContent).toMatch(/^Just you, on this (Mac|computer)$/);
    expect(card.textContent).toContain('Nothing in this one moves to KRNL Cloud.');
    // General can move this home to a server, so Sharing never says it stays; nor does it point there (spec 4.2).
    expect(card.textContent).not.toMatch(/stays here|never move|move this|your own server/);
    expect(card.textContent).not.toMatch(/Invite|Members|Sign out|room/);
    await click(byText('Set up KRNL Cloud', 'button'));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    // The host picker starts on KRNL Cloud, not on a VPS.
    expect(document.getElementById('home-host')?.textContent).toContain('KRNL Cloud');
  });

  test('KRNL Cloud is asked only once Set up KRNL Cloud is chosen; while it does not answer, a server can be added', async () => {
    native.health.set(CLOUD_DASHBOARD, { ok: false, kind: 'unreachable', message: 'Could not reach the server.' });
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
        <Sharing />
      </HomesContext.Provider>,
    );
    await settle();
    const cloudChecks = () =>
      native.calls.filter((c) => c.command === 'remote_home_probe' && c.args.endpoint === CLOUD_DASHBOARD);
    expect(cloudChecks()).toHaveLength(0);
    await click(byText('Set up KRNL Cloud', 'button'));
    expect(cloudChecks()).toHaveLength(1);
    expect(document.querySelector('[data-testid="cloud-closed"]')).toBeTruthy();
    expect(byText('Sign in to KRNL Cloud', 'button')).toBeUndefined();
    // No address form while KRNL Cloud is chosen: a server added there would be labelled KRNL Cloud.
    expect(document.getElementById('home-url')).toBeNull();
    expect(byText('Add home', 'button')).toBeUndefined();
    await click(document.getElementById('home-host'));
    await click(byText('VPS (self-hosted)', '[role="option"]'));
    expect(document.querySelector('[data-testid="cloud-closed"]')).toBeNull();
    await type(document.getElementById('home-url'), 'https://office.example.com');
    await click(byText('Continue', 'button'));
    await type(document.getElementById('home-name'), 'Office');
    await type(document.getElementById('home-token'), TOKEN);
    await click(byText('Add home', 'button'));
    await settle();
    expect(registry.list()[1]).toMatchObject({ name: 'Office', hostType: 'vps', authMode: 'token' });
  });

  test('an app that cannot sign in to KRNL Cloud does not offer to set it up', async () => {
    native.cloudCommands = false;
    const client = { close: async () => {} } as unknown as ConvexReactClient;
    render(
      <HomesContext.Provider value={{ registry, env, home: registry.active(), client }}>
        <Sharing />
      </HomesContext.Provider>,
    );
    await settle();
    expect(document.querySelector('[data-slot="sharing-card"]')).toBeTruthy();
    expect(byText('Set up KRNL Cloud', 'button')).toBeUndefined();
  });

  test('outside the desktop window there is no home to add, so no button', async () => {
    undoWindow();
    undoWindow = () => {};
    render(<Sharing />);
    await settle();
    expect(document.querySelector('[data-slot="sharing-card"]')).toBeTruthy();
    expect(byText('Set up KRNL Cloud', 'button')).toBeUndefined();
  });
});
