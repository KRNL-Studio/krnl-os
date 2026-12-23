// @vitest-environment happy-dom
// Connect a device (P06): on a remote home in the desktop window the commands name that home, never 127.0.0.1; on a
// Mac they run the krnld inside the KRNL OS app. In the desktop app's own KRNL OS, with krnld inside it, there is no
// krnld command: the app runs krnld itself and moves its pairing when the port moves, which a pairing made by hand
// would not. A KRNL OS at this computer's address anywhere else (a browser, a headless krnl-serve) keeps the command.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import type { ConvexReactClient } from '../src/backend/client';
import type { LocalRunnerBridge, LocalRunnerState } from '../src/agents/localRunnerBridge';

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(async () => ({ pairingId: 'p1', code: 'AB12-CD34' })),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args !== 'skip' && getFunctionName(ref) === 'keys:pairing' ? { state: 'waiting' } : undefined,
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [], me: { _id: 'me', role: 'owner' }, perms: { agents: 'edit' } }),
}));

const { ConnectDevice } = await import('../src/agents/ConnectDevice');
const { setActiveHomeClient, clearActiveHomeClient } = await import('../src/homes/active');

const remote = { transport: { remote: true, origin: 'https://vps.example.com' }, isClosed: false, homeId: 'vps' };
let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The core's kit key: none here, so nothing reaches the network.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
});
afterEach(() => {
  act(() => root?.unmount());
  clearActiveHomeClient(remote as unknown as ConvexReactClient);
  document.body.innerHTML = '';
});

/** Opens the dialog, names the device, gets the command and picks macOS. */
async function connectAMac(bridge: LocalRunnerBridge | null = null) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(createElement(ConnectDevice, { onClose: () => {}, bridge })));
  const name = document.querySelector<HTMLInputElement>('#device-name')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'MacBook');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const get = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Get setup command')!;
  await act(async () => get.click());
  const mac = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === 'macOS')!;
  act(() => mac.click());
}
const block = (label: string) => document.querySelector(`pre[aria-label="${label}"]`)?.textContent;

test('a remote home opened in the desktop window gets its own address, and a Mac runs the app’s krnld', async () => {
  setActiveHomeClient(remote as unknown as ConvexReactClient);
  await connectAMac();
  expect(block('krnld command')).toBe(
    "mkdir -p ~/.local/bin && test -x ~/.local/bin/krnld || install -m 755 '/Applications/KRNL OS.app/Contents/MacOS/krnld' ~/.local/bin/krnld && ~/.local/bin/krnld pair https://vps.example.com AB12-CD34 && ~/.local/bin/krnld service install --runner",
  );
  expect(block('setup command')).toBe('curl -fsSL https://vps.example.com/agent/setup.sh | sh -s -- https://vps.example.com AB12-CD34');
  expect(document.body.textContent).not.toContain('127.0.0.1');
});

/** The desktop app's local runner commands, saying krnld is in this state. */
const app = (state: LocalRunnerState) =>
  ({ status: async () => ({ state, keepRunning: false }), start: vi.fn(), stop: vi.fn() }) as unknown as LocalRunnerBridge;

test('the desktop app’s own KRNL OS, with krnld inside, points at Run agents instead of a krnld command', async () => {
  // happy-dom's page is at localhost: KRNL OS on this computer.
  expect(window.location.hostname).toBe('localhost');
  await connectAMac(app('not_installed'));
  expect(block('krnld command')).toBeUndefined();
  expect(document.body.textContent).toContain('use Run agents on this computer on the Devices page in Settings: the app keeps it paired');
});

test('KRNL OS at this computer’s address with no app krnld to run (a browser, krnl-serve) still gets the command', async () => {
  for (const bridge of [null, app('unavailable')]) {
    await connectAMac(bridge);
    expect(block('krnld command')).toMatch(/ pair http:\/\/localhost(:\d+)? AB12-CD34 /);
    expect(document.body.textContent).toContain('If the KRNL OS app on this computer holds this workspace, use Run agents');
    act(() => root?.unmount());
    document.body.innerHTML = '';
  }
});

test('a Linux owner can find the release installer before pairing a device', async () => {
  await connectAMac();
  const linux = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === 'Linux')!;
  act(() => linux.click());
  const install = [...document.links].find((link) => link.textContent === 'Install krnld');
  expect(install?.getAttribute('href')).toBe(
    'https://github.com/KRNL-Studio/krnl-os/blob/main/docs/krnld.md#installing-krnld',
  );
  expect(install?.getAttribute('target')).toBe('_blank');
  expect(block('krnld command')).toMatch(/^krnld pair /);
});
