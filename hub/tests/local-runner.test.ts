// @vitest-environment happy-dom
// "Agents on this Mac": what the card says for each state krnld is in, and Run agents on this Mac making a
// pairing code and handing it to the desktop app, with a stand-in for the app's native side. Outside the app,
// and in an app without the commands, the card is not there.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import {
  describeStatus,
  localRunnerBridge,
  readStatus,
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
async function show(bridge: LocalRunnerBridge | null, home?: string) {
  shown += 1;
  const card = createElement(LocalRunner, { bridge, key: shown });
  const homes = home ? ({ home: { id: home } } as unknown as HomesValue) : null;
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
  expect(state()).toBe('Not installed');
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

test('inside a remote home there is no card: the app runs krnld for its own core, and no code is made there', async () => {
  const fake = fakeBridge({ state: 'not_installed', keepRunning: false });
  await show(fake.bridge, 'vps-1');
  expect(host.innerHTML).toBe('');
  expect(button(/^Run agents on this/)).toBeUndefined();
  await show(fake.bridge, 'local');
  expect(state()).toBe('Not installed');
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
  expect(krnldPairCommand({ api: 'https://os.krnl.studio/', code: '7Q4X-M2KD', os: 'unix' })).toBe(
    'krnld pair https://os.krnl.studio 7Q4X-M2KD && krnld service install --runner',
  );
  expect(krnldPairCommand({ api: 'http://127.0.0.1:47105', code: 'AB12-CD34', os: 'unix' })).toBe(
    'krnld pair http://127.0.0.1:47105 AB12-CD34 && krnld service install --runner',
  );
  expect(krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', os: 'windows' })).toBeNull();
});

test('on the Agents page it is one row with the state and the same buttons, in its own section', async () => {
  const fake = fakeBridge({ state: 'not_installed', keepRunning: false });
  shown += 1;
  act(() => root.render(createElement(LocalRunner, { bridge: fake.bridge, layout: 'page', key: shown })));
  await settle();
  expect(host.querySelector('section[aria-label^="On this"]')).not.toBeNull();
  expect(host.querySelector('[role="row"]')).not.toBeNull();
  expect(state()).toBe('Not installed');
  await act(async () => button(/^Run agents on this/)!.click());
  await settle();
  expect(fake.asked).toEqual([{ start: { code: 'CODE-1234', keepRunning: false, workspaceId: 'ws1' } }]);
  expect(state()).toBe('Starting');
});
