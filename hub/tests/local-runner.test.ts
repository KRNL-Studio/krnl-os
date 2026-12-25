// @vitest-environment happy-dom
// "Agents on this Mac": what the card says for each state krnld is in, and Run agents on this Mac making a
// pairing code and handing it to the desktop app, with a stand-in for the app's native side. Outside the app,
// and in an app without the commands, the card is not there.
import { toast } from 'sonner';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import {
  describeStatus,
  localRunnerBridge,
  readStatus,
  remoteRunnerBridge,
  thisComputer,
  type LocalRunnerBridge,
  type LocalRunnerStatus,
} from '../src/agents/localRunnerBridge';
import { krnldPairCommand } from '../src/agents/setupCommand';
import { HomesContext, type HomesValue } from '../src/homes/context';

const ui = vi.hoisted(() => ({
  role: 'owner',
  calls: [] as { path: string; args: unknown }[],
}));

vi.mock('../src/backend/react', () => ({
  useMutation: (ref: FunctionReference<'mutation'>) => async (args: unknown) => {
    ui.calls.push({ path: getFunctionName(ref), args });
    return { pairingId: 'p1', code: 'CODE-1234' };
  },
}));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'ws1', name: 'KRNL' }, me: { role: ui.role } }),
  isAdmin: (w: { me: { role: string } }) => w.me.role === 'owner' || w.me.role === 'admin',
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { LocalRunner } = await import('../src/agents/LocalRunner');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ui.role = 'owner';
  ui.calls = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

/** A stand-in for the app's commands: answers `now`, and records what it was asked. */
function fakeBridge(first: LocalRunnerStatus) {
  let now = first;
  const asked: unknown[] = [];
  const bridge: LocalRunnerBridge = {
    status: async () => now,
    start: async (code, keepRunning, workspaceId) => {
      asked.push({ start: { code, keepRunning, workspaceId } });
      now = { state: 'starting', keepRunning, device: 'mac' };
      return now;
    },
    stop: async () => {
      asked.push('stop');
      now = { state: 'stopped', keepRunning: false, device: 'mac' };
      return now;
    },
  };
  return { bridge, asked, set: (s: LocalRunnerStatus) => (now = s) };
}

let shown = 0;
/** Renders a fresh card, which asks the bridge for its status at once. */
async function show(bridge: LocalRunnerBridge | null, home?: string, authRef?: string) {
  shown += 1;
  const card = createElement(LocalRunner, { bridge, key: shown });
  const homes = home ? ({ home: { id: home, authRef } } as unknown as HomesValue) : null;
  act(() => root.render(homes ? createElement(HomesContext.Provider, { value: homes }, card) : card));
  await settle();
}

const button = (name: RegExp) => [...host.querySelectorAll('button')].find((b) => name.test(b.textContent ?? ''));
const state = () => host.querySelector('[data-testid="local-runner-state"]')?.textContent;

test('outside the desktop app, or in an app without the commands, there is no card', async () => {
  await show(null);
  expect(host.innerHTML).toBe('');
  await show({ status: async () => null, start: vi.fn(), stop: vi.fn() } as unknown as LocalRunnerBridge);
  expect(host.innerHTML).toBe('');
});

test('Run agents on this computer makes a pairing code and hands it to the app, then says what krnld does', async () => {
  const fake = fakeBridge({ state: 'not_installed', keepRunning: false });
  await show(fake.bridge);
  expect(state()).toBe('Off');
  await act(async () => button(/^Run agents on this/)!.click());
  await settle();
  expect(ui.calls).toEqual([{ path: 'keys:startPairing', args: { workspaceId: 'ws1', label: expect.any(String) } }]);
  expect(fake.asked).toEqual([{ start: { code: 'CODE-1234', keepRunning: false, workspaceId: 'ws1' } }]);
  expect(state()).toBe('Starting');
  expect(button(/^Stop$/)).toBeTruthy();
});

test('starting again after a stop needs no new code, and keeps running at login when asked', async () => {
  const fake = fakeBridge({ state: 'stopped', keepRunning: false, device: 'mac' });
  await show(fake.bridge);
  expect(state()).toBe('Stopped');
  const keep = host.querySelector<HTMLElement>('#local-runner-keep')!;
  await act(async () => keep.click());
  await act(async () => button(/^Start$/)!.click());
  await settle();
  expect(ui.calls).toEqual([]);
  expect(fake.asked).toEqual([{ start: { code: undefined, keepRunning: true, workspaceId: 'ws1' } }]);
});

test('a Mac says that macOS will show its notice, once Start at login is ticked', async () => {
  const notice = 'Your Mac will tell you once that KRNL OS can run in the background.';
  const agent = vi.spyOn(navigator, 'userAgent', 'get');
  try {
    for (const [system, says] of [
      ['Macintosh; Intel Mac OS X 10_15_7', true],
      ['X11; Linux x86_64', false],
    ] as const) {
      agent.mockReturnValue(`Mozilla/5.0 (${system})`);
      await show(fakeBridge({ state: 'stopped', keepRunning: false }).bridge);
      expect(host.textContent).not.toContain(notice);
      const keep = host.querySelector<HTMLElement>('#local-runner-keep')!;
      await act(async () => keep.click());
      expect(host.textContent!.includes(notice)).toBe(says);
      const described = host.querySelector('[role="checkbox"]')!.getAttribute('aria-describedby');
      expect(document.getElementById(described ?? '')?.textContent).toBe(says ? notice : undefined);
      // Running, it is past: the notice came when krnld was first started at login.
      await act(async () => button(/^Start$/)!.click());
      await settle();
      expect(host.textContent).not.toContain(notice);
    }
  } finally {
    agent.mockRestore();
  }
});

test('each state is shown as krnld reports it, with the error in its own words', async () => {
  const fake = fakeBridge({ state: 'running', runs: 2, keepRunning: false, device: 'mac' });
  await show(fake.bridge);
  expect(state()).toBe('Running 2');
  fake.set({ state: 'error', error: 'the key was rejected; make a new one in Settings → Agents', keepRunning: false });
  await show(fake.bridge);
  expect(state()).toBe('Error');
  expect(host.textContent).toContain('the key was rejected; make a new one in Settings → Agents');
  expect(button(/^Start$/)).toBeTruthy();
  await act(async () => button(/^Stop$/)!.click());
  await settle();
  expect(fake.asked).toEqual(['stop']);
  expect(state()).toBe('Stopped');
});

test('someone who cannot connect devices sees the state but no buttons', async () => {
  ui.role = 'member';
  await show(fakeBridge({ state: 'idle', keepRunning: false }).bridge);
  expect(state()).toBe('Idle');
  expect(host.querySelectorAll('button').length).toBe(0);
});

test('a build without krnld shows no card, as before there was one', async () => {
  await show(fakeBridge({ state: 'unavailable', keepRunning: false }).bridge);
  expect(host.innerHTML).toBe('');
});

test('a remote home without a saved sign-in never falls back to the local runner', async () => {
  const fake = fakeBridge({ state: 'not_installed', keepRunning: false });
  await show(fake.bridge, 'vps-1');
  expect(host.innerHTML).toBe('');
  expect(button(/^Run agents on this/)).toBeUndefined();
  await show(fake.bridge, 'local');
  expect(state()).toBe('Off');
  expect(ui.calls).toEqual([]);
});

test('another workspace of this core says which workspace krnld runs agents for, and offers nothing to press', async () => {
  const fake = fakeBridge({ state: 'idle', keepRunning: false, device: 'mac', workspace: 'Lab', workspaceId: 'ws2' });
  await show(fake.bridge);
  expect(state()).toBe('Paired with Lab');
  expect(host.textContent).toContain('Open Lab');
  expect(host.querySelectorAll('button').length).toBe(0);
  // Paired before the app kept the workspace's id: told apart by its name.
  fake.set({ state: 'running', runs: 1, keepRunning: false, workspace: 'Lab' });
  await show(fake.bridge);
  expect(state()).toBe('Paired with Lab');
  fake.set({ state: 'running', runs: 1, keepRunning: false, workspace: 'KRNL', workspaceId: 'ws1' });
  await show(fake.bridge);
  expect(state()).toBe('Running');
  expect(ui.calls).toEqual([]);
  expect(fake.asked).toEqual([]);
});

test('only a status the app sent is read, and a refusal is said in its words', async () => {
  expect(readStatus({ state: 'idle', keepRunning: true, device: 'mac' })).toEqual({
    state: 'idle',
    keepRunning: true,
    device: 'mac',
    runs: undefined,
    error: undefined,
    workspace: undefined,
    workspaceId: undefined,
  });
  expect(readStatus({ state: 'flying' })).toBeNull();
  expect(readStatus('idle')).toBeNull();
  expect(describeStatus({ state: 'running', runs: 1, keepRunning: false }).label).toBe('Running');
  expect(describeStatus({ state: 'idle', keepRunning: true }).detail).toContain('keeps running when KRNL OS is closed');
  expect(thisComputer('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('this Mac');
  expect(thisComputer('Mozilla/5.0 (X11; Linux x86_64)')).toBe('this computer');

  const invoke = vi.fn(async (command: string) => {
    if (command === 'local_runner_status') throw new Error('command local_runner_status not found');
    throw 'Pairing needs a code from this KRNL OS.';
  });
  const bridge = localRunnerBridge({ invoke: invoke as never })!;
  // An older app without the commands: no card, not an error.
  expect(await bridge.status()).toBeNull();
  await expect(bridge.start(undefined, false)).rejects.toThrow('Pairing needs a code from this KRNL OS.');
  expect(invoke).toHaveBeenCalledWith('local_runner_start', {
    code: undefined,
    keepRunning: false,
    workspaceId: undefined,
  });
  expect(localRunnerBridge(null)).toBeNull();
});

test('Connect a device offers krnld first, on the machines krnld has builds for', () => {
  expect(krnldPairCommand({ api: 'https://os.krnl.studio/', code: '7Q4X-M2KD', system: 'linux' })).toBe(
    'krnld pair https://os.krnl.studio 7Q4X-M2KD && krnld service install --runner',
  );
  expect(krnldPairCommand({ api: 'http://127.0.0.1:47105', code: 'AB12-CD34', system: 'linux' })).toBe(
    'krnld pair http://127.0.0.1:47105 AB12-CD34 && krnld service install --runner',
  );
  expect(krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', system: 'windows' })).toBeNull();
});

test('a remote runner pairs again after revocation and has no login service', async () => {
  const fake = fakeBridge({ state: 'revoked', keepRunning: false, device: 'desk' });
  await show(fake.bridge, 'vps-1', 'ref_test');
  expect(host.textContent).toContain('This device was revoked. Turn it on again to reconnect.');
  expect(host.querySelector('#local-runner-keep')).toBeNull();
  await act(async () => button(/^Run agents on this/)!.click());
  expect(ui.calls).toEqual([{ path: 'keys:startPairing', args: { workspaceId: 'ws1', label: 'desk' } }]);
  expect(fake.asked).toEqual([{ start: { code: 'CODE-1234', keepRunning: false, workspaceId: 'ws1' } }]);
  await act(async () => button(/^Stop$/)!.click());
  expect(state()).toBe('Stopped');
});

test('remote commands always name the saved home and cannot fall back to an older local command', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('unknown command')).mockResolvedValue({ state: 'idle' });
  const bridge = remoteRunnerBridge('ref_test', 'https://work.example', { invoke })!;
  expect(await bridge.status()).toBeNull();
  await bridge.start('CODE', false, 'ws1');
  await bridge.stop();
  expect(invoke.mock.calls.map(([command, args]) => [command, args.authRef, args.endpoint, args.action])).toEqual(
    ['status', 'start', 'stop'].map((action) => ['remote_home_runner', 'ref_test', 'https://work.example', action]),
  );
  expect(invoke.mock.calls[1][1]).toMatchObject({ code: 'CODE', workspaceId: 'ws1' });
});

test('a failed pairing never repeats the code in a notification', async () => {
  const { bridge } = fakeBridge({ state: 'not_installed', keepRunning: false });
  bridge.start = async (code) => {
    throw new Error(`Rejected ${code}`);
  };
  await show(bridge, 'vps-1', 'ref_test');
  await act(async () => button(/^Run agents on this/)!.click());
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Could not start'));
  expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('CODE-1234');
  expect(button(/^Run agents on this/)!.disabled).toBe(false);
});

test('polling stops in a hidden tab and resumes immediately', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  try {
    const { bridge } = fakeBridge({ state: 'not_installed', keepRunning: false });
    const status = vi.spyOn(bridge, 'status');
    await act(() => root.render(createElement(LocalRunner, { bridge })));
    await act(() => vi.advanceTimersByTimeAsync(9000).then(() => {}));
    expect(status).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(status).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(3000).then(() => {}));
    expect(status).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await act(() => vi.advanceTimersByTimeAsync(3000).then(() => {}));
    expect(status).toHaveBeenCalledTimes(2);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});
