/** @vitest-environment happy-dom */
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { connectors, connectorsToken, type ConnectorsStatus } from '../src/connectors/nativeConnectors';
import { ConnectorsSettings } from '../src/connectors/ConnectorsSettings';
import { useConnectorsStatus } from '../src/connectors/useConnectorsStatus';

const ui = vi.hoisted(() => ({ toast: vi.fn(), confirm: vi.fn(), role: 'owner' }));

vi.mock('../src/homes/active', () => ({ activeHomeIsRemote: () => false }));
vi.mock('sonner', () => ({ toast: { success: ui.toast, error: ui.toast } }));
vi.mock('../src/lib/confirm', () => ({ confirmAction: ui.confirm }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({
    workspace: { _id: 'ws-local' },
    me: { role: ui.role },
    projects: [
      { project: { _id: 'p-burn', name: 'Burn', status: 'active' } },
      { project: { _id: 'p-old', name: 'Old', status: 'archived' } },
    ],
  }),
}));
vi.mock('../src/components/OptionSelect', () => ({
  OptionSelect: ({ id, value }: { id?: string; value: string }) => createElement('output', { id }, value),
}));
vi.mock('../src/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogContent: ({ children }: { children: ReactNode }) => createElement('section', null, children),
  DialogHeader: ({ children }: { children: ReactNode }) => createElement('header', null, children),
  DialogFooter: ({ children }: { children: ReactNode }) => createElement('footer', null, children),
  DialogTitle: ({ children }: { children: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children: ReactNode }) => createElement('p', null, children),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  ui.toast.mockReset();
  ui.confirm.mockReset();
  ui.role = 'owner';
});

const local = () =>
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });

const unavailable = (id: 'webhooks' | 'gmail' | 'calendar') => ({
  id,
  available: false,
  note: 'Needs a public URL. Available on a server or KRNL Cloud.',
  configured: false,
  enabled: false,
  config: null,
  secrets: {},
});

function status(over: Partial<ConnectorsStatus> = {}): ConnectorsStatus {
  return {
    runtime: { node: { state: 'ready', version: '22.14.0' }, minimumNode: '22.13.0', bundled: true },
    sidecar: { state: 'running', since: 1 },
    workspace: { id: 'ws-local', projectId: 'p-burn', projectName: 'Burn' },
    connectors: [
      {
        id: 'github',
        available: true,
        note: null,
        configured: true,
        enabled: true,
        config: { owner: 'acme', ownerType: 'org', usdToInrRate: 84 },
        secrets: { pat: true },
        loaded: true,
        lastSuccessAt: null,
        lastError: 'GitHub said 401: Bad credentials',
        failures: 2,
      },
      { id: 'stripe', available: true, note: null, configured: false, enabled: false, config: null, secrets: {} },
      { id: 'burn-alerts', available: true, note: null, configured: false, enabled: false, config: null, secrets: {} },
      unavailable('webhooks'),
      unavailable('gmail'),
      unavailable('calendar'),
    ],
    ...over,
  };
}

/** A stand-in core: answers each command with `reply`, and records what was sent. */
function core(reply: (command: Record<string, unknown>) => Response) {
  const sent: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const command = JSON.parse(init.body as string) as Record<string, unknown>;
    sent.push(command);
    return reply(command);
  });
  vi.stubGlobal('fetch', fetcher);
  return { sent, fetcher };
}

async function rendered(run: (host: HTMLDivElement) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    // As Settings mounts it: with Settings' own status hook, so the page asks once.
    const Page = () => createElement(ConnectorsSettings, { state: useConnectorsStatus() });
    await act(async () => root.render(createElement(Page)));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    await run(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-connector="${id}"]`)!;
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
const type = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

test('only the Local home of a desktop window has a token for connectors', () => {
  expect(connectorsToken()).toBeUndefined();
  local();
  expect(connectorsToken()).toBe('local-launch');
});

test('a core without connectors answers 404, and the section stays hidden', async () => {
  local();
  const { fetcher } = core(() => Response.json({ error: 'not_found' }, { status: 404 }));
  await expect(connectors('local-launch', { operation: 'status' })).resolves.toBeNull();
  expect(fetcher).toHaveBeenCalledWith(
    '/api/native/connectors',
    expect.objectContaining({ method: 'POST', credentials: 'omit', mode: 'same-origin' }),
  );
  await rendered(async (host) => {
    expect(host.textContent).toBe('');
  });
});

test('outside the desktop app nothing is asked and nothing shows', async () => {
  const { fetcher } = core(() => Response.json(status()));
  await rendered(async (host) => {
    expect(host.textContent).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

test('a refused command shows the core message', async () => {
  core(() =>
    Response.json({ error: { code: 'connectors_invalid', message: 'usdToInrRate is required.' } }, { status: 400 }),
  );
  await expect(connectors('t', { operation: 'sync' })).rejects.toThrow('usdToInrRate is required.');
});

test('the list shows each connector with its state, and the ones that need a public URL say so', async () => {
  local();
  const { sent } = core((c) => (c.operation === 'status' ? Response.json(status()) : Response.json(status())));
  await rendered(async (host) => {
    const github = row(host, 'github');
    expect(github.textContent).toContain('GitHub billing');
    expect(github.textContent).toContain('Failing');
    expect(github.textContent).toContain('Not synced yet');
    expect(github.textContent).toContain('GitHub said 401: Bad credentials');
    expect(row(host, 'stripe').textContent).toContain('Not set up');
    expect(button(row(host, 'stripe'), 'Set up')).toBeDefined();
    for (const id of ['webhooks', 'gmail', 'calendar']) {
      expect(row(host, id).textContent).toContain('Needs a public URL. Available on a server or KRNL Cloud.');
      expect(row(host, id).querySelector('button')).toBeNull();
    }
    expect(host.textContent).toContain('Connectors are running on this computer.');

    await act(async () => button(github, 'Sync now')!.click());
    await act(async () => github.querySelector<HTMLElement>('[role="switch"]')!.click());
    ui.confirm.mockResolvedValue(true);
    await act(async () => button(github, 'Remove')!.click());
    expect(sent.map((c) => c.operation)).toEqual(['status', 'sync', 'enable', 'remove']);
    expect(sent[1]).toEqual({ operation: 'sync', connector: 'github' });
    expect(sent[2]).toEqual({ operation: 'enable', connector: 'github', enabled: false });
    expect(sent[3]).toEqual({ operation: 'remove', connector: 'github' });
  });
});

test('a copy built without the runtime says so once, and no row offers a Set up that cannot work', async () => {
  local();
  const none = status({
    runtime: { node: { state: 'missing' }, minimumNode: '22.13.0', bundled: false },
    sidecar: { state: 'stopped' },
    workspace: null,
    connectors: status().connectors.map((c) => ({ ...c, configured: false, enabled: false, lastError: null, failures: 0 })),
  });
  core(() => Response.json(none));
  await rendered(async (host) => {
    const notice = host.querySelector('[role="status"]')!;
    expect(notice.textContent).toContain('Connectors are not available here');
    expect(notice.textContent).not.toMatch(/copy of/i);
    expect(notice.textContent).toContain('install it to use connectors');
    expect(host.querySelectorAll('button')).toHaveLength(0);
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(0);
    for (const id of ['github', 'stripe', 'burn-alerts', 'webhooks', 'gmail', 'calendar']) {
      expect(row(host, id).textContent).not.toMatch(/Not set up|Server or Cloud|Needs a public URL/);
    }
    expect(row(host, 'stripe').textContent).toContain("Stripe's own fees");
    expect(host.textContent).not.toContain('Only an owner');
  });
});

test('without Node the section says what to install, and asks again on request', async () => {
  local();
  const { sent } = core(() =>
    Response.json(
      status({
        runtime: { node: { state: 'missing' }, minimumNode: '22.13.0', bundled: true },
        sidecar: { state: 'stopped' },
      }),
    ),
  );
  await rendered(async (host) => {
    expect(host.textContent).toContain('Node.js is not installed');
    expect(host.textContent).toContain('Node.js 22.13.0 or newer');
    expect(host.textContent).toContain('nodejs.org');
    expect(button(row(host, 'github'), 'Sync now')?.disabled).toBe(true);
    await act(async () => button(host, 'Check again')!.click());
    expect(sent.map((c) => c.operation)).toEqual(['status', 'status']);
  });
});

test('an old Node is named', async () => {
  local();
  core(() =>
    Response.json(
      status({ runtime: { node: { state: 'old', version: '20.11.0' }, minimumNode: '22.13.0', bundled: true } }),
    ),
  );
  await rendered(async (host) => {
    expect(host.textContent).toContain('Node.js 20.11.0 is too old');
  });
});

test('without Node, the section says the app downloads it when a connector is first turned on', async () => {
  local();
  core(() =>
    Response.json(
      status({
        runtime: {
          node: { state: 'missing' },
          minimumNode: '22.13.0',
          bundled: true,
          download: null,
          downloadVersion: '22.23.5',
        },
        sidecar: { state: 'stopped' },
      }),
    ),
  );
  await rendered(async (host) => {
    expect(host.textContent).toContain(
      'KRNL OS downloads Node.js 22.23.5 for connectors the first time you turn one on',
    );
    expect(host.textContent).toContain('Or install Node.js 22.13.0 or newer');
  });
});

test('a Node download in progress shows how far it has got', async () => {
  local();
  core(() =>
    Response.json(
      status({
        runtime: {
          node: { state: 'missing' },
          minimumNode: '22.13.0',
          bundled: true,
          download: { state: 'downloading', received: 12_400_000, total: 56_856_114 },
          downloadVersion: '22.23.5',
        },
        sidecar: { state: 'stopped' },
      }),
    ),
  );
  await rendered(async (host) => {
    expect(host.textContent).toContain('Downloading Node.js 22.23.5 for connectors');
    expect(host.textContent).toContain('12 MB of 57 MB');
    const bar = host.querySelector('progress')!;
    expect([bar.value, bar.max]).toEqual([12_400_000, 56_856_114]);
    expect(button(host, 'Try again')).toBeUndefined();
  });
});

test('a failed Node download says why, and Try again downloads it again', async () => {
  local();
  const offline =
    'KRNL OS could not reach nodejs.org to download Node.js. Check your internet connection, then try again.';
  const { sent } = core(() =>
    Response.json(
      status({
        runtime: {
          node: { state: 'missing' },
          minimumNode: '22.13.0',
          bundled: true,
          download: { state: 'failed', message: offline },
          downloadVersion: '22.23.5',
        },
        sidecar: { state: 'stopped' },
      }),
    ),
  );
  await rendered(async (host) => {
    expect(host.textContent).toContain('Node.js could not be downloaded');
    expect(host.textContent).toContain(offline);
    await act(async () => button(host, 'Try again')!.click());
    expect(sent.map((c) => c.operation)).toEqual(['status', 'installNode']);
  });
});

test('setting up Stripe sends the key once, as typed, and the page forgets it', async () => {
  local();
  const { sent } = core((c) => (c.operation === 'save' ? Response.json(status()) : Response.json(status())));
  await rendered(async (host) => {
    await act(async () => button(row(host, 'stripe'), 'Set up')!.click());
    const key = host.querySelector<HTMLInputElement>('#connector-stripe-api_key')!;
    expect(key.type).toBe('password');
    expect(key.autocomplete).toBe('off');
    await act(async () => type(key, 'rk_test_dummy'));
    await act(async () => type(host.querySelector<HTMLInputElement>('#connector-stripe-usdToInrRate')!, '83.5'));
    await act(async () => button(host, 'Save')!.click());
    expect(sent.at(-1)).toEqual({
      operation: 'save',
      workspaceId: 'ws-local',
      projectId: 'p-burn',
      connector: 'stripe',
      enabled: true,
      config: { usdToInrRate: 83.5 },
      secrets: { api_key: 'rk_test_dummy' },
    });
    expect(host.querySelector('#connector-stripe-api_key')).toBeNull();
    expect(host.innerHTML).not.toContain('rk_test_dummy');
    expect(ui.toast).toHaveBeenCalledWith('Stripe is set up');
  });
});

test('editing GitHub keeps the saved token when the field is left blank, and shows a refusal in the dialog', async () => {
  local();
  const { sent } = core((c) =>
    c.operation === 'save'
      ? Response.json(
          { error: { code: 'connectors_invalid', message: 'github: usdToInrRate is required.' } },
          { status: 400 },
        )
      : Response.json(status()),
  );
  await rendered(async (host) => {
    await act(async () => button(row(host, 'github'), 'Edit')!.click());
    const pat = host.querySelector<HTMLInputElement>('#connector-github-pat')!;
    expect(pat.value).toBe('');
    expect(pat.placeholder).toContain('Saved');
    expect(host.querySelector<HTMLInputElement>('#connector-github-owner')!.value).toBe('acme');
    expect(host.querySelector<HTMLInputElement>('#connector-github-usdToInrRate')!.value).toBe('84');
    await act(async () => type(host.querySelector<HTMLInputElement>('#connector-github-usdToInrRate')!, ''));
    await act(async () => button(host, 'Save')!.click());
    expect(sent.at(-1)).toMatchObject({
      operation: 'save',
      connector: 'github',
      config: { owner: 'acme', ownerType: 'org' },
      secrets: {},
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('github: usdToInrRate is required.');
  });
});

test('an admin who is not an owner is told up front, and is given no set-up forms', async () => {
  local();
  ui.role = 'admin';
  const { sent } = core(() => Response.json(status()));
  await rendered(async (host) => {
    expect(host.textContent).toContain('Only an owner of this workspace can set up connectors.');
    expect(button(row(host, 'stripe'), 'Set up')).toBeUndefined();
    expect(button(row(host, 'github'), 'Edit')).toBeUndefined();
    // Turning one on or off and Sync now are still there.
    expect(button(row(host, 'github'), 'Sync now')).toBeDefined();
    expect(sent.map((c) => c.operation)).toEqual(['status']);
  });
});

test('an owner sees no owner note, and a key the core could not renew is named', async () => {
  local();
  const ending = status();
  ending.workspace = { ...ending.workspace!, keyEndsAt: Date.now() + 3 * 24 * 60 * 60 * 1000 };
  core(() => Response.json(ending));
  await rendered(async (host) => {
    expect(host.textContent).not.toContain('Only an owner');
    expect(host.textContent).toContain('access key ends soon, and KRNL OS could not renew it');
  });
  const fresh = status();
  fresh.workspace = { ...fresh.workspace!, keyEndsAt: Date.now() + 300 * 24 * 60 * 60 * 1000 };
  core(() => Response.json(fresh));
  await rendered(async (host) => {
    expect(host.textContent).not.toContain('access key');
  });
});
