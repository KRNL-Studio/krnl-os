// @vitest-environment happy-dom
// The page of one AI that works in all of a person's spaces, with the real client and a network that is replaced: a
// switch for each space, what the AI may do in each, and the way there for one that was connected to a single space.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../shared/api';
import type { CloudAi, CloudAiChange, CloudAis, CloudSpace, SpaceAnswer, SpaceState } from '../shared/spaces';
import type { HomeTransport } from '../src/homes/transport';
import type { WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn(), setErrorReportAuth: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const { ConvexReactClient } = await import('../src/backend/client');
const { ConvexProvider } = await import('../src/backend/react');
const { Access } = await import('../src/agents/Access');
const { connections, fromCloud } = await import('../src/agents/connections');
const { answerConfirm, setConfirmHost } = await import('../src/lib/confirm');
const { WorkspaceContext } = await import('../src/shell/workspace');
const { useCloudAis } = await import('../src/spaces/ais');
const { SpacesContext } = await import('../src/spaces/context');

type Any = Record<string, unknown>;
type Call = { kind: string; path: string; args: Any };
type Sent = Call & { space: string; about?: string };
const WIDEN = 'https://krnl.example/account/ais?space=home';
const HOME = 'w-home' as Id<'workspaces'>;

/** What each space lets the AI do, and every change that was asked for. */
let docs: Record<string, string>;
let sent: Sent[];
let changes: CloudAiChange[];
let refuse: number | undefined;
let states: Record<string, SpaceState>;
let closed: Record<string, string>;
let ai: CloudAi;
/** On one core: the spaces of a connection, and whether it can have them all. */
let core: { id: string; name: string; kind: string; on: boolean; stopped: boolean }[];
let open: InstanceType<typeof ConvexReactClient>;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let moved: string[];
let asked: { title: string; description?: unknown }[];

const NAMES = { home: 'Sam’s own', studio: 'Studio', client: 'Client' } as const;
const spaces = (): CloudSpace[] =>
  Object.entries(NAMES).map(([id, name]) => ({
    id, name, kind: id === 'home' ? 'personal' : 'team', role: 'member', address: `https://${id}.krnl.example`,
    state: states[id] ?? 'ready', here: id === 'home', count: null,
  }));

function answer(space: string, call: Call, about?: string): unknown {
  const { kind, path, args } = call;
  const ok = (value: unknown) => ({ status: 'success', value, ...(about ? {} : { deps: [], writes: [{ topic: 't', tables: ['mcpGrants'] }] }) });
  if (kind !== 'query') sent.push({ space, about, ...call });
  const where = about ? space : String(args.workspaceId ?? 'w-home').slice(2);
  switch (path) {
    case 'permissions:get':
      return ok({ readOnly: false, groups: [{ group: 'docs', name: 'Docs', default: 'allow', setting: docs[where] }] });
    case 'permissions:set':
      docs[where] = String(args.setting);
      return ok(null);
    case 'spaces:connection':
      return ok({ everywhere: core.every((s) => s.on), canWiden: true, spaces: core });
    case 'spaces:switch':
      core = core.map((s) => (s.id === args.workspaceId ? { ...s, on: !!args.on } : s));
      return ok(null);
    case 'spaces:everywhere':
      return ok({ connectionId: 'all' });
    default:
      return ok(null);
  }
}

const transport: HomeTransport = {
  homeId: 'local', remote: false, origin: '', realtime: () => null,
  async fetch(path, init) {
    if (path === '/api/config') return Response.json({});
    if (path === '/api/spaces') return Response.json({ spaces: spaces() });
    if (path === '/api/spaces/ais') {
      if (init?.body) {
        const change = JSON.parse(String(init.body)) as CloudAiChange;
        changes.push(change);
        if (refuse) return Response.json({}, { status: refuse });
        if (change.action === 'switch')
          ai = { ...ai, off: [...ai.off.filter((id) => id !== change.space), ...(change.on ? [] : [change.space])] };
        else ai = { ...ai, ended: true };
      }
      return Response.json({ address: 'https://krnl.example/api/mcp', widen: WIDEN, here: 'home', ais: [ai] } satisfies CloudAis);
    }
    const { calls = [], about } = (init?.body ? JSON.parse(String(init.body)) : {}) as { calls?: Call[]; about?: string };
    const id = /^\/api\/spaces\/([^/]+)\/rpc$/.exec(path)?.[1];
    if (!id) return Response.json({ results: calls.map((c) => answer('home', c)) });
    const state = states[id] ?? 'ready';
    if (state !== 'ready') {
      sent.push(...calls.map((c) => ({ space: id, about, ...c })));
      return Response.json({ state, sent: false } as SpaceAnswer);
    }
    return Response.json({ state, results: calls.map((c) => answer(id, c, about)), closed: closed[id] ?? null } as SpaceAnswer);
  },
};

const workspace = (cloud: boolean) =>
  ({ workspace: { _id: HOME, name: NAMES.home }, me: { _id: 'me', role: 'owner', name: 'Sam Lee' }, cloudPlan: cloud ? 'solo' : null, projects: [], channels: [], perms: {} }) as unknown as WorkspaceData;

function Page({ cloud, own }: { cloud: boolean; own?: Any }) {
  const ais = useCloudAis(cloud);
  if (cloud && !ais.ais) return null;
  const grants = own ? [own as never] : fromCloud(ais.ais!, HOME);
  const [row] = connections('me' as Id<'members'>, [], grants, [], [], Date.now(), HOME);
  return row ? h(Access, { row, base: '/w/w-home', cloud: ais, onMoved: (id: string) => void moved.push(id) }) : 'Ended';
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 16, 52) });
  docs = { home: 'allow', studio: 'ask', client: 'off' };
  [sent, changes, moved, asked] = [[], [], [], []];
  [states, closed, refuse] = [{}, {}, undefined];
  ai = { id: 'ai-1', name: 'Claude', scope: 'write', createdAt: 1, usedAt: null, ended: false, off: [] } as CloudAi;
  core = Object.entries(NAMES).map(([id, name]) => ({ id: `w-${id}`, name, kind: id === 'home' ? 'personal' : 'team', on: true, stopped: false }));
  toast.error.mockReset();
  setConfirmHost((ask) => asked.push(ask as never));
  open = new ConvexReactClient('', { transport });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  await open.close();
  setConfirmHost(null);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = (ms = 500) => act(() => vi.advanceTimersByTimeAsync(ms));
const show = async (cloud: boolean, own?: Any) => {
  const joined = { others: spaces().filter((s) => !s.here) } as never;
  const page = h(SpacesContext.Provider, { value: joined }, h(WorkspaceContext.Provider, { value: workspace(cloud) }, h(Page, { cloud, own })));
  await act(async () => root.render(h(ConvexProvider, { client: open, children: h(MemoryRouter, null, page) })));
  await settle();
};
const says = () => [...host.querySelectorAll('.choice-lead')].map((p) => p.textContent);
const turn = (space: string) => host.querySelector<HTMLElement>(`[role=switch][aria-label="Claude in ${space}"]`)!;
const on = (space: string) => turn(space).getAttribute('aria-checked') === 'true';
const button = (words: string) => [...host.querySelectorAll<HTMLElement>('button, a')].find((b) => b.textContent!.startsWith(words))!;
const press = async (it: HTMLElement) => {
  await act(async () => it.click());
  await settle();
};
const written = () => sent.filter((c) => c.kind !== 'query');

test('on KRNL Cloud an AI has a switch for each space, and what it may do in the one that is chosen', async () => {
  await show(true);
  expect([...host.querySelectorAll('.ai-place b')].map((b) => b.textContent)).toEqual([NAMES.home, 'Studio', 'Client']);
  expect(says()).toEqual(['Claude works in all your spaces.', 'In Sam’s own, Claude can make any change its access allows without asking.']);
  await press(button('Studio'));
  expect(says()[1]).toBe('In Studio, Claude asks before it changes docs.');
  await press(button('Off'));
  // It lands in that space, and names the AI in the one way that space takes from another.
  expect(written()).toEqual([
    { space: 'studio', about: 'ai-1', kind: 'mutation', path: 'permissions:set', args: { connectionId: '$ai', group: 'docs', setting: 'off' } },
  ]);
  expect(says()[1]).toBe('In Studio, Claude cannot make changes.');
  expect(docs).toEqual({ home: 'allow', studio: 'off', client: 'off' });
});

test('switching a space off says so at once, and tells KRNL Cloud', async () => {
  await show(true);
  await press(turn('Studio'));
  expect(changes).toEqual([{ action: 'switch', ai: 'ai-1', space: 'studio', on: false }]);
  expect([on(NAMES.home), on('Studio'), on('Client')]).toEqual([true, false, true]);
  expect(says()).toEqual(['Claude works in Sam’s own and Client, and not in Studio.', 'Claude is switched off in Studio.']);
  expect(host.querySelector('[aria-label="Docs"]')).toBeNull();
});

test('a switch that did not get through goes back, and says so', async () => {
  await show(true);
  refuse = 503;
  await press(turn('Studio'));
  expect(on('Studio')).toBe(true);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('That did not get through. Try again.');
});

test('a space that is asleep is not asked for its settings, and one that keeps AIs out cannot be switched on', async () => {
  states = { studio: 'asleep' };
  closed = { client: 'members' };
  await show(true);
  expect(sent.filter((c) => c.space === 'studio')).toEqual([]);
  await press(button('Studio'));
  expect(says()[1]).toBe('Studio is asleep. Open it to change what Claude can do there.');
  expect(button('Open Studio').getAttribute('href')).toBe('https://studio.krnl.example/connections');
  expect(sent.filter((c) => c.space === 'studio')).toEqual([]);
  expect(turn('Client').hasAttribute('data-disabled')).toBe(true);
  expect(on('Client')).toBe(false);
  await press(button('Client'));
  expect(says()[1]).toBe('Client keeps members’ own AIs out. An owner or admin there can change that.');
  expect(says()[0]).toBe('Claude works in Sam’s own and Studio, and not in Client.');
});

test('on KRNL Cloud only the account’s own page can give an AI every space', async () => {
  await show(true, { id: 'one', name: 'Claude', connected: true, createdAt: 1, workspaceId: HOME });
  expect(button('Use it in all my spaces').getAttribute('href')).toBe(`${WIDEN}&connection=one`);
  expect(sent.map((c) => c.path)).toEqual([]);
});

test('on one core the switches and the settings are of its own workspaces', async () => {
  await show(false, { id: 'all', name: 'Claude', connected: true, createdAt: 1, everywhere: true });
  await press(turn('Client'));
  await press(button('Studio'));
  await press(button('Allow'));
  expect(written().map((c) => [c.path, c.args])).toEqual([
    ['spaces:switch', { connectionId: 'all', workspaceId: 'w-client', on: false }],
    ['permissions:set', { connectionId: 'all', workspaceId: 'w-studio', group: 'docs', setting: 'allow' }],
  ]);
  expect(docs).toEqual({ home: 'allow', studio: 'allow', client: 'off' });
});

test('on one core "Use it in all my spaces" asks first, naming the others, and then goes to the wider connection', async () => {
  core = core.map((s) => ({ ...s, on: s.id === HOME }));
  await show(false, { id: 'one', name: 'Claude', connected: true, createdAt: 1, workspaceId: HOME });
  await press(button('Use it in all my spaces'));
  expect(asked[0].description).toMatch(/^It can then work in Studio and Client too, and in spaces you join later\./);
  await act(async () => answerConfirm(false));
  expect([written(), moved]).toEqual([[], []]);
  await press(button('Use it in all my spaces'));
  await act(async () => answerConfirm(true));
  await settle();
  expect(written().map((c) => [c.path, c.args])).toEqual([['spaces:everywhere', { connectionId: 'one' }]]);
  expect(moved).toEqual(['all']);
});
