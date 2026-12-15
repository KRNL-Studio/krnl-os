// @vitest-environment happy-dom
// Devices live in Settings > Devices only (spec 7, Agents: "the Devices section (Settings has it)"; U45). Each row there
// carries what the Agents page's Devices section did: whether its kit is behind, Update, and the update commands for
// a runner too old to be asked. Nothing copies the Node kit's runner path any more (U21), and a device run by krnld
// is not told to update a kit it does not have.
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';

const NOW = 1_800_000_000_000;
const deviceAgent = {
  member: { _id: 'm1', name: 'claude-code@rog', kind: 'agent', agent: { keyId: 'k1' } },
  status: { lastSeen: NOW, doing: '', runner: true, device: 'rog', kit: '1.0.0', platform: 'linux', projects: true },
};

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(() => Promise.resolve()),
  useConvex: () => ({ refresh: vi.fn() }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'members:list') return [deviceAgent];
    // A page of runs held for release, and none to show.
    if (name === 'runLimits:releaseHolds') return { runs: [], cursor: null };
    return [];
  },
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [], me: { _id: 'me', role: 'owner' }, perms: { agents: 'edit' } }),
}));

const { AgentsPage } = await import('../src/agents/AgentsPage');
const { useDeviceDetails, runsKrnld } = await import('../src/agents/Devices');
type Device = import('../src/agents/model').Device;

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});
const render = (node: ReactNode) => {
  act(() => root?.unmount());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, node)));
};

test('the Agents page lists its agents, and no Devices section', () => {
  render(createElement(AgentsPage));
  expect(host.querySelector('[aria-label="Agents"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Devices"]')).toBeNull();
});

type Details = ReturnType<typeof useDeviceDetails>;
function details(status: Partial<Device['status']>, { latest = '1.0.0', own = true } = {}): Details {
  let out: Details | undefined;
  const device = { keyId: 'k1', name: 'rog', hosts: [deviceAgent], status: { ...deviceAgent.status, ...status } } as unknown as Device;
  function Probe() {
    out = useDeviceDetails({ device, latest, now: NOW, canUpdate: true, own });
    return out.action ?? null;
  }
  render(createElement(Probe));
  return out!;
}
const labels = (d: Details) => d.menu.map((m) => m.label);

test('a kit behind the newest one says so, with Update on the row and in its menu', () => {
  const d = details({ kit: '1.0.0' }, { latest: '1.1.0' });
  expect(d.facts).toEqual(['Update available']);
  expect(labels(d)).toEqual(['Update kit']);
  expect(host.querySelector('button[aria-label="Update rog"]')).not.toBeNull();
});

test('an up to date kit adds nothing to the row', () => {
  expect(details({ kit: '1.0.0' })).toMatchObject({ facts: [], menu: [] });
});

test('a runner too old to report its kit is updated by hand, with this KRNL OS in the command', () => {
  const d = details({ kit: undefined, projects: undefined, platform: 'linux' });
  expect(d.facts).toEqual(['Update the kit by hand']);
  expect(labels(d)).toEqual(['Copy update command']);
});

test('krnld reports no kit and updates itself: it gets no kit commands', () => {
  const status = { kit: undefined, projects: true, platform: 'darwin' };
  expect(runsKrnld({ ...deviceAgent.status, ...status } as Device['status'])).toBe(true);
  expect(details(status)).toMatchObject({ facts: [], menu: [] });
});

test('no projects folder is said to its owner, and no command for the kit runner is offered', () => {
  const d = details({ projects: false });
  expect(d.facts).toEqual(['No projects folder']);
  expect(labels(d).some((l) => /projects folder/i.test(l))).toBe(false);
  expect(details({ projects: false }, { own: false }).facts).toEqual([]);
});
