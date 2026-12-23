// @vitest-environment happy-dom
// Today: what waits on a person, answered on the page, and the day they can go back through.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubSizes } from './sizes';

const NOW = new Date(2026, 11, 22, 16, 45).getTime();
const HOUR = 3_600_000;
type Any = Record<string, unknown>;
const core = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, calls: [] as { name: string; args: unknown }[], fail: false, missing: true, listeners: new Set<() => void>(), client: {}, renew: () => {} }));
const GONE = new Error("Could not find public function for 'today:day'");
const look = (name: string, args: Any) => {
  const answer = core.answers[name];
  return typeof answer === 'function' ? (answer as (a: Any) => unknown)(args) : answer;
};
vi.mock('../src/backend/react', async () => {
  const { useSyncExternalStore } = await import('react');
  const on = (fn: () => void) => (core.listeners.add(fn), () => core.listeners.delete(fn));
  const client = () => ({
    mutation: (ref: FunctionReference<'mutation'>, args: unknown) => call(getFunctionName(ref))(args),
    subscribe: (_: string, __: unknown, fn: () => void) => on(fn),
    current: (name: string, args: Any) => {
      const gone = name === 'today:day' && core.missing;
      const value = gone ? undefined : look(name, args);
      return { value, loaded: value !== undefined, error: gone ? GONE : null };
    },
  });
  core.renew = () => void (core.client = client());
  const call = (name: string) => (args: unknown) => {
    core.calls.push({ name, args });
    if (core.fail) return Promise.reject(new Error('no'));
    return Promise.resolve(name === 'inbox:markManyDone' ? NOW : name === 'approvals:decide' ? { status: 'done' } : name === 'messages:deliver' ? { id: 'm1' } : null);
  };
  return {
    useConvex: () => core.client,
    useQuery: (ref: FunctionReference<'query'>, args: Any | 'skip') =>
      useSyncExternalStore(on, () => (args === 'skip' ? undefined : look(getFunctionName(ref), args))),
    useAction: (ref: FunctionReference<'action'>) => call(getFunctionName(ref)),
    useMutation: (ref: FunctionReference<'mutation'>) => {
      const run = call(getFunctionName(ref));
      return Object.assign(run, { withOptimisticUpdate: () => run });
    },
  };
});
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false, phoneQuery: '(max-width: 767px)' }));
const workspace = vi.hoisted(() => ({
  workspace: { _id: 'w1', name: 'W' },
  me: { _id: 'me', name: 'Sam Lee', role: 'owner' },
  projects: [
    { project: { _id: 'p1', name: 'Harbour', color: '#ea4711' } },
    { project: { _id: 'p2', name: 'Orchard', color: '#0f8a5f' } },
  ],
}));
vi.mock('../src/shell/workspace', async () => ({
  useWorkspace: () => workspace,
  useShellActions: () => ({ newProject: () => {} }),
  WorkspaceContext: (await import('react')).createContext(null),
}));

const { asksOf, reviewOf } = await import('../src/today/askModel');
const { saysItAll } = await import('../src/inbox/call');
const { countBy, dateBack, heights, hoursOf, momentAt, spanOf, stepFrom } = await import('../src/today/dayModel');
const { Today } = await import('../src/today/Today');
const { scene } = await import('../src/world/stage');
const { foundCard } = await import('../src/world/device');

const notice = (id: string, more: Any = {}) => ({
  older: false,
  n: { _id: id, _creationTime: NOW, kind: 'question', title: `Ask ${id}`, preview: `@Sam Lee Is ${id} ready?`, channelId: 'c1', ...(more.n as Any) },
  actor: { name: 'Codex', kind: 'agent' },
  projectId: 'p1',
  threadId: `t-${id}`,
  source: { name: 'launch', kind: 'channel', key: id },
  ...Object.fromEntries(Object.entries(more).filter(([k]) => k !== 'n')),
});
const request = (id: string, mine = false) => ({ _id: id, mine, asker: 'Bea', agent: 'claude', place: 'Orchard', prompt: 'Sum it up', device: 'atelier' });
const approval = (id: string, more: Any = {}) => ({
  _id: id, _creationTime: NOW, asker: 'Claude', action: 'delete_forever', does: 'delete something forever', group: 'delete', groupName: 'Deleting for good',
  about: [{ id: 'k17063gs4gqkmhagbdk72z47jaethcxy', title: 'HAR-7 Old press list', place: 'Harbour', path: '/w/w1/p/p1/issues/i7' }], args: { kind: 'issue', id: 'HAR-7', confirm: 'HAR-7' }, names: {}, expiresAt: NOW + HOUR, ...more,
});
const note = (id: string, to: string, takenBy?: string) => ({ id, doing: `Finish ${id}`, state: '', next: '', links: [], to, writtenBy: 'Claude', takenBy });
const issue = (id: string, job: Any = {}) => ({
  canEdit: true,
  issue: { _id: id, title: 'Sharper pictures.', projectId: 'p1', workQueue: { state: 'in_review', reviewerId: 'me', claimedBy: 'codex', revision: 4, ...job } },
});
const ready = (id: string, issueId: string) => notice(id, { n: { kind: 'comment', title: 'HAR-1 ready for review', issueId, channelId: undefined } });
const asks = (parts: { items?: unknown[]; approvals?: unknown[]; requests?: unknown[]; notes?: unknown[]; issues?: unknown[] }) =>
  asksOf(workspace as never, { items: [], approvals: [], requests: [], notes: [], issues: [], ...parts } as never);

describe('what waits', () => {
  it('is a permission, a run to start, a question, a review and a hand-off, in that order and in its own words', () => {
    const found = asks({ approvals: [approval('q1')], items: [ready('n2', 'i1'), notice('n1')], requests: [request('r1')], notes: [note('h1', 'person')], issues: [issue('i1')] });
    expect(found.map((a) => [a.kind, a.title, a.from])).toEqual([
      ['approval', 'Claude wants to delete the issue “Old press list” forever', 'Harbour'],
      ['request', 'Sum it up', 'Bea asked claude in Orchard'],
      ['question', 'Is n1 ready?', 'Codex in Harbour'],
      ['review', 'Sharper pictures is ready. Does it look right?', 'Codex in Harbour'],
      ['handoff', 'Finish h1', 'Handed over by Claude'],
    ]);
  });
  it('names what an app would change, under the question when the question has no room for it', () => {
    const [{ id, place }] = approval('q1').about;
    const long = 'Every name on the press list for the spring launch, with who called them, when, and what they said about the photographs';
    const words = (more: Any) => asks({ approvals: [approval('q1', more)] }).map((a) => [a.title, a.from])[0];
    expect(words({ about: [{ id, place, title: `HAR-7 ${long}` }] })).toEqual(['Claude wants to delete an issue forever', `HAR-7 ${long}`]);
    const several = { action: 'delete_forever', args: { targets: [{ kind: 'issue', id: 'HAR-7' }, { kind: 'issue', id: 'HAR-8' }] } };
    expect(words({ ...several, about: [{ id, place, title: 'HAR-7 Old press list' }, { id, place, title: 'HAR-8 Old menu' }] })).toEqual([
      'Claude wants to delete 2 issues forever',
      'HAR-7 Old press list, HAR-8 Old menu',
    ]);
  });
  it('calls an AI by its name, not by the one its device signs with', () => {
    const by = (name: string) => ({ actor: { name, kind: 'agent' } });
    const found = asks({
      items: [notice('n1', by('codex@rog')), { ...ready('n2', 'i1'), ...by('claude-code@rog') }],
      requests: [{ ...request('r1'), agent: 'codex@rog' }],
      notes: [{ ...note('h1', 'person'), writtenBy: 'claude-code@rog' }],
      issues: [issue('i1')],
    });
    expect(found.map((a) => [a.who, a.from])).toEqual([
      ['Codex', 'Bea asked Codex in Orchard'],
      ['Codex', 'Codex in Harbour'],
      ['Claude Code', 'Claude Code in Harbour'],
      ['Claude Code', 'Handed over by Claude Code'],
    ]);
  });
  it('leaves out what waits on someone else, what went quiet and what was already settled', () => {
    expect(asks({ requests: [request('r1', true)], notes: [note('h1', 'any'), note('h2', 'person', 'Codex')], items: [notice('n1', { older: true }), notice('n2', { n: { kind: 'mention' } })] })).toEqual([]);
    const settled = [{ state: 'accepted' }, { reviewerId: 'someone' }, { claimedBy: 'me' }];
    for (const job of settled) expect(asks({ items: [ready('n2', 'i1')], issues: [issue('i1', job)] })).toEqual([]);
    expect(asks({ items: [ready('n2', 'i1')], issues: [null] })).toEqual([]);
  });
  it('lets an app be allowed from the row only when the row says everything it sent', () => {
    const all = (more: Any = {}) => saysItAll(approval('q1', more) as never);
    expect(all()).toBe(true);
    expect(all({ args: { id: 'k17063gs4gqkmhagbdk72z47jaethcxy' } })).toBe(true);
    expect(all({ args: { id: 'HAR-7', body: 'Moved to the archive' } })).toBe(false);
    expect(all({ args: { id: 'HAR-7', due_date: null } })).toBe(false);
    expect(all({ args: { id: 'HAR' } })).toBe(false);
    expect(all({ args: { id: 'HAR-70' } })).toBe(false);
    expect(all({ about: [] })).toBe(false);
    expect(all({ about: [approval('a').about[0], approval('b').about[0]] })).toBe(false);
  });
  it('asks once for a review that was handed in twice', () => {
    expect(asks({ items: [ready('n2', 'i1'), ready('n3', 'i1')], issues: [issue('i1')] })).toHaveLength(1);
  });
});

const midnight = new Date(2026, 11, 22).getTime();
const moment = (id: string, hour: number, projectId: string | null = 'p1') => ({
  id, at: midnight + hour * HOUR, kind: 'issueFinished', projectId, actor: { kind: 'agent', id: 'codex', name: 'Codex' }, title: `Codex finished ${id}`, detail: null, target: { type: 'issue', id: `i-${id}` },
});
const dayOf = (from: number, moments: ReturnType<typeof moment>[], counts: Record<number, number> = {}) => ({
  date: dateBack(from + HOUR, 0),
  timeZone: 'x',
  startsAt: from,
  endsAt: from + 24 * HOUR,
  buckets: Array.from({ length: 96 }, (_, i) => ({ at: from + i * 900_000, count: counts[i / 4] ?? 0 })),
  moments: [...moments].sort((a, b) => b.at - a.at),
  moreMoments: false,
});

describe('a day on the strip', () => {
  it('starts at six, or earlier when something happened earlier', () => {
    const from = (counts: Record<number, number>, hour = 14) => new Date(spanOf(dayOf(midnight, [], counts) as never, midnight + hour * HOUR).from).getHours();
    expect([from({}), from({ 9: 1 }), from({ 4: 1 }), from({ 0.5: 1 })]).toEqual([6, 6, 3, 0]);
    // Before six, now is on it too. A day gone by keeps to what happened in it.
    expect([from({}, 4.2), from({}, 1), from({ 9: 1 }, 7), from({}, 24 + 4)]).toEqual([3, 0, 6, 6]);
    expect(hoursOf(spanOf(dayOf(midnight, []) as never, NOW), 6).map((t) => new Date(t).getHours())).toEqual([6, 12, 18]);
  });
  it('stands as high as it was busy, and one thing is not a storm', () => {
    const quiet = heights(dayOf(midnight, [], { 9: 1 }) as never);
    const busy = heights(dayOf(midnight, [], { 9: 40, 15: 4 }) as never);
    const at = midnight + 9.125 * HOUR;
    expect(quiet(at)).toBeGreaterThan(0.2);
    expect(quiet(at)).toBeLessThan(0.4);
    expect(busy(at)).toBeCloseTo(1, 1);
    expect(busy(midnight + 15.125 * HOUR)).toBeLessThan(0.5);
    expect(busy(midnight + 12 * HOUR)).toBeLessThan(0.01);
  });
  it('knows what had happened by then, and what is next to it', () => {
    const { moments } = dayOf(midnight, [moment('a', 9), moment('b', 14)]) as never as Parameters<typeof spanOf>[0];
    const id = (hour: number) => momentAt(moments, midnight + hour * HOUR)?.id;
    expect([id(8), id(9), id(13), id(16)]).toEqual([undefined, 'a', 'a', 'b']);
    expect(stepFrom(moments, NOW, -1)?.id).toBe('b');
    expect(stepFrom(moments, midnight + 14 * HOUR, -1)?.id).toBe('a');
    expect(stepFrom(moments, midnight + 9 * HOUR, 1)?.id).toBe('b');
    expect(stepFrom(moments, midnight + 14 * HOUR, 1)).toBeUndefined();
    const counted = (hour: number) => countBy(dayOf(midnight, [], { 8: 3, 10: 4 }) as never, midnight + hour * HOUR);
    // The core counts by the quarter, so what is in this one may not have happened yet.
    expect([counted(8.1), counted(8.25), counted(9), counted(10.2), counted(10.3)]).toEqual([0, 3, 3, 3, 7]);
  });
  it('counts back by the calendar, not by 24 hours', () => {
    expect([dateBack(NOW, 0), dateBack(NOW, 22), dateBack(new Date(2026, 2, 30, 0, 30).getTime(), 1)]).toEqual(['2026-12-22', '2026-11-30', '2026-03-29']);
  });
});

describe('the page', () => {
  let root: Root;
  let host: HTMLElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubSizes(vi);
    // Nothing is drawn here: the browser journey looks at the picture.
    vi.stubGlobal('Path2D', class { moveTo() {} arc() {} roundRect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.useFakeTimers({ now: NOW });
    Object.assign(core, { calls: [], fail: false, missing: true });
    core.renew();
    core.answers = { 'inbox:list': [notice('n1')], 'approvals:list': [], 'runRequests:list': [], 'inbox:handoffs': [], 'runs:list': [], 'issues:get': null };
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const open = () => act(() => root.render(createElement(MemoryRouter, null, createElement(Today))));
  const heading = () => host.querySelector('h1')?.textContent;
  const rows = () => [...host.querySelectorAll('.today-asks > li:not([data-gone])')].map((li) => li.querySelector('a, button')?.textContent);
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name)!;
  const press = (name: string) => act(async () => button(name).click());
  const change = (next: Any) =>
    act(async () => {
      Object.assign(core.answers, next);
      core.listeners.forEach((fn) => fn());
    });

  it('shows three and counts them all', async () => {
    core.answers['inbox:list'] = ['a', 'b', 'c', 'd', 'e'].map((id) => notice(id));
    await open();
    expect(heading()).toBe('Five things need you.');
    expect(rows()).toHaveLength(3);
    expect(host.querySelector('.today-more')?.textContent).toBe('2 more in your Inbox');
  });
  it('says so when nothing waits, and nothing at all until it knows', async () => {
    core.answers['inbox:handoffs'] = undefined;
    await open();
    expect(heading()).toBeUndefined();
    await change({ 'inbox:handoffs': [], 'inbox:list': [] });
    expect(heading()).toBe('Nothing needs you.');
  });
  it('sends an answer to the thread and takes the row away at once', async () => {
    await open();
    expect(heading()).toBe('One thing needs you.');
    await press('Answer');
    const field = host.querySelector('textarea')!;
    expect(document.activeElement).toBe(field);
    await type(field, 'Yes, at nine.');
    await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })));
    expect(core.calls).toEqual([]);
    await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(core.calls).toEqual([
      { name: 'messages:deliver', args: { channelId: 'c1', parentId: 't-n1', body: 'Yes, at nine.', sendId: expect.any(String) } },
      { name: 'inbox:markManyDone', args: { workspaceId: 'w1', ids: ['n1'] } },
    ]);
  });
  it('brings the row back with its words when the answer could not be sent', async () => {
    core.fail = true;
    await open();
    await press('Answer');
    await type(host.querySelector('textarea')!, 'Yes');
    await press('Send');
    expect(rows()).toEqual(['Is n1 ready?']);
    // The row left and came back, so it opens as it was left.
    if (!host.querySelector('textarea')) await press('Answer');
    expect(host.querySelector('textarea')!.value).toBe('Yes');
  });
  it('allows an app once, tells it no, or shows what it sent when the row cannot say it all', async () => {
    core.answers['inbox:list'] = [];
    core.answers['approvals:list'] = [approval('q1')];
    await open();
    await press('Allow once');
    core.answers['approvals:list'] = [approval('q2', { action: 'doc_restore', does: 'restore an earlier version of a document', args: { id: 'HAR-7', revision: 12, project: approval('q1').about[0].id.replace(/.$/, '0'), body: 'Moved' } })];
    await change({});
    // The answered row takes a moment to leave.
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(button('Allow once')).toBeUndefined();
    await press('See what it sent');
    const said = document.querySelector('[role=dialog]')!.textContent;
    for (const words of ['Goes back to version 12.', 'HAR-7 Old press list in Harbour', 'Projectone you cannot see', 'Moved']) expect(said).toContain(words);
    await press('No');
    expect(core.calls).toEqual([
      { name: 'approvals:decide', args: { requestId: 'q1', decision: 'once' } },
      { name: 'approvals:decide', args: { requestId: 'q2', decision: 'no' } },
    ]);
  });
  it('names only the AIs that are running, on what they are running', async () => {
    const run = (id: string, status: string, issueId?: string) => ({ run: { _id: id, status, issueId, prompt: 'Read the notes', preamble: '' }, agent: { _id: id, name: `ai-${id}` } });
    Object.assign(core.answers, { 'runs:list': [run('1', 'queued'), run('2', 'running', 'i1'), run('3', 'running'), run('4', 'done')], 'issues:get': issue('i1') });
    await open();
    expect(scene().lamps?.map((l) => [l.name, l.task])).toEqual([['ai-2', 'Sharper pictures.'], ['ai-3', 'Read the notes']]);
    // The print is only a picture, so a screen reader has them in words.
    const list = () => host.querySelector('[aria-label="Right now"]')!;
    expect([list().className, ...[...list().querySelectorAll('li')].map((li) => li.textContent)]).toEqual(['sr-only', 'ai-2: Sharper pictures.', 'ai-3: Read the notes']);
    // Without a graphics card no cursor moves, and everyone has them in words.
    await act(async () => foundCard(false));
    expect(list().className).toBe('today-working');
    expect([...list().querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/w/w1/agents?run=2', '/w/w1/agents?run=3']);
    foundCard(true);
  });

  const slider = () => host.querySelector<HTMLElement>('[role=slider]');
  const key = (name: string) => act(async () => void slider()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));
  it('has no strip on a core without one', async () => {
    await open();
    expect(slider()).toBeNull();
    expect(button('The day before')).toBeUndefined();
  });
  it('goes back through the day by key, with the time and the moment as its value, and home again', async () => {
    core.missing = false;
    core.answers['today:day'] = () => day;
    const day = dayOf(midnight, [moment('a', 9), moment('b', 14, 'p2')], { 9: 1, 14: 1 });
    await open();
    expect(slider()!.getAttribute('aria-valuetext')).toBe('Now');
    expect(host.querySelector('.day-hand')!.textContent).toBe('Now');
    await key('ArrowLeft');
    expect(slider()!.getAttribute('aria-valuetext')).toBe('14:00, Codex finished b');
    expect(slider()!.getAttribute('aria-valuenow')).toBe(String(14 * 60));
    expect(host.querySelector('.day-hand')!.textContent).toBe('14:00');
    expect(heading()).toBe('Codex finished b.');
    expect(scene().project).toEqual({ name: 'Orchard', colour: '#0f8a5f' });
    expect(host.querySelector('.today-acts a')!.getAttribute('href')).toBe('/w/w1/p/p2/issues/i-b');
    await key('ArrowLeft');
    expect(heading()).toBe('Codex finished a.');
    await key('Escape');
    expect(heading()).toBe('One thing needs you.');
    expect(scene().project).toBeNull();
  });
  it('goes on into the day before, and comes back', async () => {
    core.missing = false;
    const days: Record<string, unknown> = {
      '2026-12-22': dayOf(midnight, [moment('a', 9)], { 9: 1 }),
      '2026-12-21': dayOf(midnight - 24 * HOUR, [{ ...moment('y', 9), at: midnight - 6 * HOUR }], { 18: 1 }),
    };
    core.answers['today:day'] = ({ date }: Any) => days[date as string];
    await open();
    await key('ArrowLeft');
    await key('ArrowLeft');
    expect(heading()).toBe('Codex finished y.');
    expect(host.querySelector('.today-when')!.textContent).toContain('Monday 21 December');
    await key('ArrowRight');
    expect(heading()).toBe('Codex finished a.');
    await press('The day before');
    await press('Back to now');
    expect(heading()).toBe('One thing needs you.');
  });
  it('drags without telling the page until its words change', async () => {
    core.missing = false;
    core.answers['today:day'] = () => day;
    const day = dayOf(midnight, [moment('a', 9), moment('b', 14)], { 9: 1, 14: 1 });
    await open();
    const at = await hand();
    const said = () => host.querySelector('.day-hand')!.textContent;
    await at('pointerdown', 15);
    expect([said(), heading()]).toEqual(['15:00', 'Codex finished b.']);
    const words = host.querySelector('h1');
    await at('pointermove', 14.5);
    expect(said()).toBe('14:30');
    expect(host.querySelector('h1')).toBe(words);
    expect(host.querySelector<HTMLElement>('.day-hand')!.style.transform).toBe('translateX(850px)');
    await at('pointermove', 10);
    expect(heading()).toBe('Codex finished a.');
    await at('pointermove', 16.5);
    await at('pointerup', 16.5);
    expect([said(), heading()]).toEqual(['Now', 'One thing needs you.']);
  });

  it('says how much had happened under the hand, before the first thing it knows by name', async () => {
    core.missing = false;
    core.answers['today:day'] = () => day;
    const day = { ...dayOf(midnight, [moment('a', 14)], { 9: 2, 10: 5, 14: 1 }), moreMoments: true };
    await open();
    const at = await hand();
    await at('pointerdown', 13);
    expect(heading()).toBe('7 changes by 13:00.');
    await at('pointermove', 9.9);
    expect(heading()).toBe('2 changes by 09:45.');
    await at('pointermove', 8);
    expect(heading()).toBe('Nothing yet.');
  });

  /** Moves a hand on the strip: 18 hours over 1800 px, so 100 px an hour, from six. */
  async function hand() {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1800);
    const el = slider()!;
    Object.assign(el, { setPointerCapture: () => {} });
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 1800 } as DOMRect);
    return (type: string, hour: number) =>
      act(async () => {
        el.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: (hour - 6) * 100 }), { pointerId: 1 }));
        vi.advanceTimersByTime(20);
      });
  }
  async function type(field: HTMLTextAreaElement, words: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, words);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
});
