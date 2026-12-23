// @vitest-environment happy-dom
// One Inbox for all of a person's spaces on KRNL Cloud, with the real client and a network that is replaced: every
// space in one list by name, an answer that lands where it was asked, and a space in trouble that breaks nothing.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CloudSpace, SpaceAnswer, SpaceState } from '../shared/spaces';
import type { HomeTransport } from '../src/homes/transport';
import type { WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn(), setErrorReportAuth: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: { id: 'me' }, getAccessToken: () => Promise.resolve('t') }) }));
const { ConvexReactClient } = await import('../src/backend/client');
const { ConvexProvider } = await import('../src/backend/react');
const { Inbox } = await import('../src/inbox/Inbox');
const { WorkspaceContext } = await import('../src/shell/workspace');
const { useInboxBadge } = await import('../src/shell/inboxBadge');
const { SpacesContext } = await import('../src/spaces/context');
const { useJoinedSpaces } = await import('../src/spaces/useJoinedSpaces');

type Any = Record<string, unknown>;
type Call = { kind: string; path: string; args: Any };
const NOW = new Date(2026, 11, 22, 16, 52).getTime();
/** One space's own core: what waits there, and what it was asked to change. */
type Core = { id: string; name: string; asks: Any[]; notices: Any[]; read: Set<string>; changed: Call[]; broken?: string };
const core = (id: string, name: string, ...asks: Any[]): Core => ({ id, name, asks, notices: [], read: new Set(), changed: [] });
const approval = (id: string, title: string, at: number) => ({
  _id: id, _creationTime: NOW + at, asker: 'Claude', action: 'delete_forever', does: 'delete something forever', group: 'delete', groupName: 'Delete',
  about: [{ id: 'k17063gs4gqkmhagbdk72z47jaethcxy', title: `HAR-7 ${title}`, place: 'Harbour', path: '/w/w1/p/p1/issues/i7' }],
  args: { kind: 'issue', id: 'HAR-7', confirm: 'HAR-7', expected_version: 3 }, names: {}, expiresAt: NOW + 3_600_000,
});
const question = (id: string, title: string, at: number) => ({
  n: { _id: id, _creationTime: NOW + at, kind: 'question', title, body: title, channelId: 'c1', messageId: `m-${id}` },
  source: { key: `m-${id}`, name: '#general' }, actor: { name: 'Bea', kind: 'human' }, threadId: `m-${id}`,
});
const said = (id: string, body: string) => ({ message: { _id: id, _creationTime: NOW, channelId: 'c1', body, kind: 'message' }, author: { name: 'Bea', kind: 'human' }, names: {} });
const data = (c: Core): WorkspaceData =>
  ({
    workspace: { _id: `w-${c.id}`, name: c.name }, me: { _id: `me-${c.id}`, role: 'owner', name: 'Sam Lee' }, cloudPlan: 'solo',
    projects: [{ project: { _id: `p-${c.id}`, name: 'Harbour' } }], channels: [], perms: { agents: 'edit' },
  }) as unknown as WorkspaceData;

function answer(c: Core, { kind, path, args }: Call): unknown {
  if (c.broken === path) return { status: 'error', errorMessage: 'It broke' };
  const ok = (value: unknown) => ({ status: 'success', value });
  if (kind !== 'query') {
    c.changed.push({ kind, path, args });
    c.asks = c.asks.filter((q) => q._id !== args.requestId);
    return ok({ status: args.decision === 'no' ? 'refused' : 'done' });
  }
  c.read.add(path);
  if (path === 'inbox:list') return ok(c.notices);
  if (path === 'messages:thread') return ok({ root: said(String(args.rootId), 'Which date do we tell the printers?'), replies: [] });
  if (path === 'messages:channel') return ok({ channel: { _id: 'c1', name: 'general' }, canPost: true });
  if (path === 'workspaces:get') return ok(data(c));
  if (path === 'inbox:badgeCounts') return ok({ unreadOther: 0, waiting: c.asks.length });
  return ok(path === 'approvals:list' ? c.asks : []);
}

let here: Core;
let there: Core[];
let states: Record<string, SpaceState>;
let held: Record<string, Promise<void>>;
let open: InstanceType<typeof ConvexReactClient>;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

const listed = (c: Core, own = false): CloudSpace => ({
  id: c.id, name: c.name, kind: own ? 'personal' : 'team', role: 'owner', address: `https://${c.id}.krnl.example`,
  state: states[c.id] ?? 'ready', here: own, count: states[c.id] === 'asleep' ? { unread: 2, waiting: 1, at: NOW } : null,
});
const transport: HomeTransport = {
  homeId: 'local', remote: false, origin: '', realtime: () => null,
  async fetch(path, init) {
    if (path === '/api/spaces') return Response.json({ spaces: [listed(here, true), ...there.map((c) => listed(c))] });
    if (path === '/api/config') return Response.json({});
    const calls = init?.body ? (JSON.parse(String(init.body)) as { calls: Call[] }).calls : [];
    const id = /^\/api\/spaces\/([^/]+)\/rpc$/.exec(path)?.[1];
    if (!id) return Response.json({ results: calls.map((c) => answer(here, c)) });
    await held[id];
    const state = states[id] ?? 'ready';
    const c = there.find((c) => c.id === id)!;
    const said: SpaceAnswer = state === 'ready' ? { state, results: calls.map((call) => answer(c, call)) as never, closed: null } : { state, sent: false };
    return Response.json(said);
  },
};

let joined: ReturnType<typeof useJoinedSpaces>;
function Page() {
  const mine = data(here);
  const spaces = (joined = useJoinedSpaces(mine));
  const badge = useInboxBadge(mine.workspace._id, spaces.others);
  return h(
    SpacesContext.Provider,
    { value: spaces },
    h('output', null, badge.label ?? 'none'),
    h(WorkspaceContext.Provider, { value: mine }, h(Inbox)),
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW });
  here = core('home', 'Sam’s own', approval('q-home', 'Old list', 1));
  there = [core('studio', 'Studio', approval('q-studio', 'Press kit', 2)), core('client', 'Client')];
  states = {};
  held = {};
  open = new ConvexReactClient('', { transport });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  await open.close();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = (ms = 500) => act(() => vi.advanceTimersByTimeAsync(ms));
const show = async () => {
  await act(async () => root.render(h(ConvexProvider, { client: open, children: h(MemoryRouter, { initialEntries: ['/w/w-home/inbox'] }, h(Page)) })));
  await settle();
};
const rows = () => [...host.querySelectorAll<HTMLElement>('.inbox-list [data-slot=list-row]')].map((r) => r.textContent!);
const button = (name: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent!.replace(/\d$/, '') === name)!;
const nothing = () => !!host.querySelector('.inbox-rest:not([hidden])')?.textContent!.includes('Nothing needs you');
const badge = () => host.querySelector('output')!.textContent;

test('every space is in one list, the newest first, and each row names its space', async () => {
  await show();
  const [studio, home] = rows();
  expect(rows()).toHaveLength(2);
  // What the open space is comes from the same answer, and is no guess.
  expect(joined.kind).toBe('personal');
  expect(studio).toContain('Press kit');
  expect(studio).toContain('Harbour in Studio');
  expect(home).toContain('Old list');
  expect(home).toContain('Harbour in Sam’s own');
  expect(badge()).toBe('2 waiting on you');
});

test('an answer lands in the space that asked, and nowhere else', async () => {
  await show();
  expect(host.querySelector('.inbox-sheet h1')!.textContent).toContain('Press kit');
  await act(async () => button('No', host.querySelector('.inbox-sheet')!).click());
  await settle(8000);
  expect(there[0].changed).toEqual([{ kind: 'action', path: 'approvals:decide', args: expect.objectContaining({ requestId: 'q-studio', decision: 'no' }) }]);
  expect([here.changed, there[1].changed]).toEqual([[], []]);
  expect(rows()).toHaveLength(1);
  expect(badge()).toBe('1 waiting on you');
});

test('a question from another server is answered there in words, and only its own thread is read', async () => {
  here.asks = there[0].asks = [];
  there[0].notices = [question('q1', 'Which date do we tell the printers?', 9)];
  await show();
  // The words around a question come in a piece of their own.
  await act(() => vi.dynamicImportSettled());
  await settle();
  const sheet = host.querySelector('.inbox-sheet')!;
  expect(sheet.querySelector('h1')!.textContent).toContain('Which date do we tell the printers');
  const box = sheet.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'The 19th.');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Send', sheet).click());
  await settle(8000);
  const sent = there[0].changed.filter((c) => c.path === 'messages:deliver');
  expect(sent).toHaveLength(1);
  expect(sent[0].args).toMatchObject({ channelId: 'c1', parentId: 'm-q1', body: 'The 19th.' });
  expect([here.changed, there[1].changed]).toEqual([[], []]);
  // The channel around the question, its files and its people are not the Inbox's to read from here.
  for (const path of ['messages:list', 'members:list', 'attachments:limits']) expect(there[0].read, path).not.toContain(path);
});

test('what the open space has is shown while the others are still being asked', async () => {
  let answers = () => {};
  held.studio = new Promise((done) => (answers = done));
  await show();
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain('Old list');
  await act(async () => answers());
  await settle();
  expect(rows()).toHaveLength(2);
});

test('an empty list is not said to be empty before every space that is awake has answered', async () => {
  here.asks = [];
  there[0].asks = [];
  let answers = () => {};
  held.client = new Promise((done) => (answers = done));
  await show();
  expect(nothing()).toBe(false);
  await act(async () => answers());
  await settle();
  expect(nothing()).toBe(true);
});

test('nothing is said to need them while a space that is awake has yet to answer, with an update already listed', async () => {
  here.asks = [];
  there[0].asks = [];
  here.notices = [{ ...question('n-home', 'Old list is printed', 1), n: { ...question('n-home', 'Old list is printed', 1).n, kind: 'message' } }];
  let answers = () => {};
  held.studio = new Promise((done) => (answers = done));
  await show();
  expect(rows()).toHaveLength(1);
  expect(nothing()).toBe(false);
  await act(async () => answers());
  await settle();
  expect(rows()).toHaveLength(1);
});

test('a sleeping space shows what waited there, is not asked, and does not hold up the rest', async () => {
  states.studio = 'asleep';
  await show();
  const [home, studio] = rows();
  expect(home).toContain('Old list');
  expect(studio).toContain('Studio');
  expect(studio).toContain('Asleep, with 1 waiting on you, 2 new');
  expect(badge()).toBe('2 unread, 2 waiting on you');
});

test('a space that is slow, paused or broken says so in its own row', async () => {
  states.studio = 'suspended';
  there[1].broken = 'approvals:list';
  await show();
  expect(rows()).toHaveLength(3);
  expect(rows()[0]).toContain('Old list');
  expect(rows()[1]).toContain('Paused');
  expect(rows()[2]).toMatch(/Client.*Not answering/);
});

test('someone who has left a space sees nothing of it with the next answer', async () => {
  await show();
  expect(rows()).toHaveLength(2);
  states.studio = 'gone';
  await settle(20_000);
  expect(host.textContent).not.toMatch(/Studio|Press kit/);
});
