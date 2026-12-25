// @vitest-environment happy-dom
// One thing at a time: what opens, how it is answered, what comes next, and what comes back when an answer fails.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName } from 'convex/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Any = Record<string, unknown>;
const NOW = new Date(2026, 11, 22, 16, 52).getTime();
const core = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, calls: [] as { name: string; args: Any }[], warmed: [] as { name: string; args: Any }[], fail: undefined as string | undefined, status: 'done' }));
const none: unknown[] = [];
vi.mock('../src/backend/react', () => {
  const run = (ref: never) => {
    const name = getFunctionName(ref);
    const send = (args: Any) => {
      core.calls.push({ name, args });
      return core.fail ? Promise.reject(new Error(core.fail)) : Promise.resolve(name === 'approvals:decide' ? { status: args.decision === 'no' ? 'refused' : core.status, message: 'The issue is locked' } : null);
    };
    return Object.assign(send, { withOptimisticUpdate: () => send });
  };
  const read = (ref: never, args: unknown) => {
    const found = args === 'skip' ? undefined : core.answers[getFunctionName(ref)];
    return typeof found === 'function' ? found(args) : found;
  };
  const mutation = (ref: never, args: Any) => run(ref)(args).then(() => ({ id: 'new', notTold: [], nobodyTold: false }));
  const prefetch = (ref: never, args: Any) => void core.warmed.push({ name: getFunctionName(ref), args });
  const client = { homeId: 'home', mutation, prefetch, subscribe: () => () => {}, current: (name: string, args: unknown) => ({ value: read(name as never, args), loaded: true }) };
  return { useMutation: run, useAction: run, useQuery: read, useConvex: () => client, usePaginatedQuery: () => ({ results: none, status: 'Exhausted', loadMore: vi.fn() }) };
});
const screen = vi.hoisted(() => ({ phone: false }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => screen.phone }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => workspace,
  useShellActions: () => ({}),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: { id: 'me' }, getAccessToken: () => Promise.resolve('t') }) }));
vi.mock('../src/shell/locality', () => ({ inDesktopWindow: () => false, useLocality: () => 'cloud' }));
const said = vi.hoisted(() => ({ good: [] as string[], bad: [] as string[] }));
vi.mock('sonner', () => ({ toast: { success: (t: string) => said.good.push(t), error: (t: string) => said.bad.push(t), dismiss: vi.fn() } }));
vi.mock('../src/chat/Composer', () => ({
  Composer: ({ label, onSend }: { label: string; onSend: (body: string, o: object) => Promise<unknown> }) =>
    h('button', { onClick: () => void onSend('My answer', { sendId: 's1' }).catch(() => {}) }, label),
}));

const workspace = {
  workspace: { _id: 'w1', name: 'W' },
  projects: [{ project: { _id: 'p1', name: 'Harbour' } }],
  channels: [{ _id: 'c1', name: 'general' }],
  me: { _id: 'me', role: 'owner', name: 'Sam Lee' },
  perms: { agents: 'edit' },
};
const { Inbox } = await import('../src/inbox/Inbox');
const { Regions } = await import('../src/shell/useIndexBesidePage');
const { scene } = await import('../src/world/stage');

const notice = (id: string, more: Any = {}) => ({
  older: false,
  n: { _id: id, _creationTime: NOW, kind: 'question', title: `Asks ${id}`, preview: `@Sam Lee is ${id} ready?`, channelId: 'c1', messageId: `m-${id}`, ...(more.n as Any) },
  actor: { name: 'codex@rog', kind: 'agent' },
  projectId: 'p1',
  threadId: `m-${id}`,
  source: { name: 'launch', kind: 'channel', key: id },
  ...Object.fromEntries(Object.entries(more).filter(([k]) => k !== 'n')),
});
const update = (id: string, more: Any = {}) => notice(id, { ...more, n: { kind: 'mention', preview: `About ${id}.`, ...(more.n as Any) } });
const approval = (id: string, title = 'HAR-7 Old press list') => ({
  _id: id, _creationTime: NOW, asker: 'Claude', action: 'delete_forever', does: 'delete something forever', group: 'delete', groupName: 'Delete',
  about: [{ id: 'k17063gs4gqkmhagbdk72z47jaethcxy', title, place: 'Harbour', path: '/w/w1/p/p1/issues/i7' }], args: { kind: 'issue', id: title.slice(0, 5), confirm: title.slice(0, 5), expected_version: 3 }, names: {}, expiresAt: NOW + 3_600_000,
});
const request = (id: string) => ({
  _id: id, _creationTime: NOW, mine: false, agent: 'codex@rog', asker: 'Bea', device: 'Mac', place: 'Harbour', projectId: 'p1', prompt: `/new Sum up ${id}`, files: [], expiresAt: NOW + 3_600_000,
});
const review = () => ({
  item: update('r1', { n: { kind: 'comment', title: 'HAR-9 ready for review', preview: 'All twelve are redrawn.', issueId: 'i9', messageId: undefined, channelId: undefined } }),
  issue: { key: 'HAR-9', canEdit: true, issue: { _id: 'i9', projectId: 'p1', title: 'Sharper pictures', workQueue: { state: 'in_review', reviewerId: 'me', claimedBy: 'codex', revision: 4, pullRequest: 'https://www.github.com/a/b/pull/1' } } },
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW });
  Object.assign(core, { calls: [], warmed: [], fail: undefined, status: 'done' });
  core.answers = { 'inbox:list': ({ done }: Any) => (done ? none : (core.answers.open ?? none)), 'inbox:snoozed': none, 'inbox:handoffs': none, 'approvals:list': none, 'runRequests:list': none };
  said.good.length = said.bad.length = 0;
  screen.phone = false;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = (path = '/w/w1/inbox') =>
  act(async () => root.render(h(MemoryRouter, { initialEntries: [path] }, h(Regions.Provider, { value: screen.phone ? { column: null, inline: true } : null }, h(Inbox)))));
const sheet = () => host.querySelector('.inbox-sheet:not([data-flying]) .inbox-one');
const headline = () => sheet()?.querySelector('h1')?.textContent;
const rows = () => [...host.querySelectorAll('.inbox-row [data-slot=row-title-text]')].map((r) => r.textContent);
const button = (name: string, within: ParentNode = sheet()!) => [...within.querySelectorAll('button')].find((b) => b.textContent.replace(/\d$/, '') === name || b.getAttribute('aria-label') === name);
const press = (name: string, within?: ParentNode) => act(async () => button(name, within)!.click());
const key = (k: string, more: KeyboardEventInit = {}) => act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more })));
const landed = () => act(() => vi.advanceTimersByTimeAsync(400));
const type = (words: string) =>
  act(async () => {
    const box = sheet()!.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, words);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('what is open', () => {
  it('says how long each issue has waited in its own row, once', async () => {
    const day = 86_400_000;
    const issues: Any = {
      i1: { key: 'HAR-3', issue: { _id: 'i1', projectId: 'p1', title: 'Old press list', status: 'in_progress', statusAt: NOW - 90 * day, updatedAt: NOW - 77 * day } },
      i2: { key: 'HAR-8', issue: { _id: 'i2', projectId: 'p1', title: 'Map of the pier', status: 'done', statusAt: NOW - 90 * day } },
    };
    const quiet = { kind: 'stale', title: 'Harbour: 2 issues have gone quiet', preview: 'HAR-3 in progress, quiet for 77 days · HAR-8 in review for 12 days', issueIds: ['i1', 'i2'], channelId: undefined, messageId: undefined };
    Object.assign(core.answers, { open: [update('old', { n: quiet, actor: null })], 'issues:get': ({ issueId }: Any) => issues[issueId as string] });
    await open();
    await act(async () => host.querySelector<HTMLElement>('.inbox-row')!.click());
    await landed();
    expect([...sheet()!.querySelectorAll('.inbox-things li')].map((li) => li.textContent)).toEqual(['Old press listHAR-3, 77\u00a0days', 'Map of the pierHAR-8']);
    expect(sheet()!.textContent).not.toContain('quiet for 77 days');
  });

  it('opens what it is about, and one with no page has its button off and says why', async () => {
    core.answers.open = [update('errs', { n: { kind: 'errors', title: 'The app hit 4 errors', channelId: undefined, messageId: undefined }, projectId: undefined, actor: null }), update('talk')];
    await open();
    await act(async () => host.querySelector<HTMLElement>('.inbox-row')!.click());
    await landed();
    const off = button('Open')!;
    expect(off.disabled).toBe(true);
    expect(sheet()!.querySelector(`#${CSS.escape(off.getAttribute('aria-describedby')!)}`)?.textContent).toBe('All of it is here. There is no page to open.');
    await act(async () => host.querySelectorAll<HTMLElement>('.inbox-row')[1].click());
    await landed();
    expect(button('Open the chat')!.disabled).toBe(false);
    expect(sheet()!.querySelector('.inbox-why')).toBeNull();
  });

  it('is the first thing that waits, and it lists the rest beside it in order', async () => {
    const { item, issue } = review();
    Object.assign(core.answers, { open: [update('news'), notice('talk'), item], 'issues:get': issue, 'approvals:list': [approval('q1')], 'runRequests:list': [request('notes')], 'inbox:handoffs': [{ id: 'h1', doing: 'Check the proof', state: 'Half', next: 'The rest', links: [], to: 'person', writtenBy: 'claude-code@rog' }] });
    await open();
    expect(headline()).toBe('Claude wants to delete the issue “Old press list” forever');
    expect(rows()).toEqual([
      'Claude wants to delete the issue “Old press list” forever', 'Sum up notes', 'Is talk ready?', 'Sharper pictures is ready. Does it look right?', 'Check the proof', 'About news.',
    ]);
    expect(host.textContent).not.toContain('@rog');
  });
  it('has what comes after it on the way, so the next one does not wait', async () => {
    core.answers.open = [notice('talk'), notice('proof'), update('news')];
    await open();
    expect(headline()).toBe('Is talk ready?');
    expect(core.warmed).toContainEqual({ name: 'messages:thread', args: { rootId: 'm-proof', limit: 50 } });
    expect(core.warmed.map((w) => w.args.rootId)).not.toContain('m-news');
  });
  it('stays open when something new comes in above it', async () => {
    core.answers.open = [notice('talk')];
    await open();
    expect(headline()).toBe('Is talk ready?');
    core.answers['approvals:list'] = [approval('q1')];
    await open();
    expect(headline()).toBe('Is talk ready?');
    expect(rows()).toHaveLength(2);
  });
  it('is what the address asks for', async () => {
    core.answers.open = [notice('talk'), notice('hall')];
    await open('/w/w1/inbox?request=hall');
    expect(headline()).toBe('Is hall ready?');
  });
  it('is not marked read until a person chose it', async () => {
    core.answers.open = [update('one'), update('two')];
    await open();
    expect(headline()).toBeUndefined();
    await act(async () => [...host.querySelectorAll<HTMLElement>('.inbox-row')][1].click());
    expect(headline()).toBe('About two.');
    expect(core.calls).toEqual([{ name: 'inbox:markManyRead', args: { workspaceId: 'w1', ids: ['two'] } }]);
  });
  it('is nothing at all when nothing waits, and then the print is lit', async () => {
    await open();
    expect(host.textContent).toContain('Nothing needs you');
    expect(host.querySelector('.inbox-row')).toBeNull();
    expect(scene().art).toBe(true);
  });
});

describe('an answer', () => {
  it('is one key, and the next question comes', async () => {
    core.answers['approvals:list'] = [approval('q1'), approval('q2', 'HAR-8 Old menu')];
    await open();
    await key('3');
    expect(core.calls).toEqual([{ name: 'approvals:decide', args: { requestId: 'q1', decision: 'no' } }]);
    expect(said.good).toEqual(['Claude was told no']);
    expect(headline()).toBe('Claude wants to delete the issue “Old menu” forever');
    expect(rows()).toHaveLength(1);
  });
  it('takes its sheet and its own paper away, and the next one lies on the paper that stays', async () => {
    core.answers['approvals:list'] = [approval('q1'), approval('q2', 'HAR-8 Old menu')];
    await open();
    const lying = () =>
      [...host.querySelectorAll<HTMLElement>('.inbox > :not([hidden])')].map(
        (el) => el.className + ('flying' in el.dataset ? ' leaving' : ''),
      );
    expect(lying()).toEqual(['sheet-paper', 'inbox-sheet']);
    await key('1');
    expect(lying()).toEqual(['sheet-paper', 'inbox-sheet', 'inbox-sheet leaving']);
  });
  it('never lands on the question that took the place of the last one', async () => {
    core.answers['approvals:list'] = [approval('q1'), approval('q2', 'HAR-8 Old menu')];
    await open();
    await key('1');
    await key('1');
    expect(core.calls.map((c) => c.args.requestId)).toEqual(['q1']);
    await landed();
    await key('1', { repeat: true });
    expect(core.calls).toHaveLength(1);
    await key('2');
    expect(core.calls.at(-1)?.args).toEqual({ requestId: 'q2', decision: 'always' });
  });
  it('is taken at once on a question a person opened, even the one that had only just come', async () => {
    screen.phone = true;
    core.answers['approvals:list'] = [approval('q1'), approval('q2', 'HAR-8 Old menu')];
    await open();
    const first = () => act(async () => host.querySelector<HTMLElement>('.inbox-row')!.click());
    await first();
    await key('3');
    expect(headline()).toBe('Claude wants to delete the issue “Old menu” forever');
    await press('Inbox');
    await first();
    await key('3');
    expect(core.calls.map((c) => c.args.requestId)).toEqual(['q1', 'q2']);
  });
  it('is not a key pressed while typing, or with a modifier', async () => {
    core.answers['approvals:list'] = [approval('q1')];
    await open();
    await key('1', { metaKey: true });
    await key('1', { ctrlKey: true });
    const field = document.body.appendChild(document.createElement('input'));
    await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })));
    expect(core.calls).toEqual([]);
  });
  it('brings the question back when it did not get through, and says why', async () => {
    core.answers['approvals:list'] = [approval('q1')];
    core.status = 'failed';
    await open();
    await press('Allow once');
    expect(said.bad).toEqual(['The issue is locked']);
    expect(rows()).toEqual(['Claude wants to delete the issue “Old press list” forever']);
    expect(headline()).toBe('Claude wants to delete the issue “Old press list” forever');
  });
});

describe('an AI that asks first', () => {
  it('is read as a person would say it, with the thing as a link and no field of the call', async () => {
    core.answers['approvals:list'] = [approval('q1')];
    await open();
    const text = sheet()!.textContent;
    expect(sheet()!.querySelector('.inbox-things a')!.getAttribute('href')).toBe('/w/w1/p/p1/issues/i7');
    expect(text).toContain('Claude is asking you first, 16:52');
    expect(text).toContain('What is deleted forever cannot be brought back.');
    expect(text).toContain('Always means Claude stops asking before it deletes anything. This question ends 17:52.');
    expect(text).not.toMatch(/confirm|kind|\bid\b|version/i);
  });
  it('says what it does to a document, where that is, and what it cannot name, beside the words it would write', async () => {
    const [folder, page] = ['HAR-7', 'HAR-8'].map((n, i) => ({ id: approval(n).about[0].id.replace(/.$/, String(i)), title: n, path: `/w/w1/${n}` }));
    const args = { id: page.id, folder: folder.id, supersededBy: approval('x').about[0].id, markdown: 'Doors at **six**.', expectedRevision: 4 };
    core.answers['approvals:list'] = [{ ...approval('q1'), action: 'doc_write', does: 'write a document', group: 'docs', about: [folder, page], args }];
    await open();
    expect(sheet()!.querySelector('.inbox-sub')!.textContent).toBe('Replaces the whole document.');
    const facts = [...sheet()!.querySelectorAll('.inbox-things li')].map((li) => [...li.children].map((c) => c.textContent));
    expect(facts).toEqual([['HAR-8'], ['Folder', 'HAR-7'], ['Replaced by', 'one you cannot see']]);
    expect([...sheet()!.querySelectorAll('.inbox-things a')].map((a) => a.getAttribute('href'))).toEqual(['/w/w1/HAR-8', '/w/w1/HAR-7']);
    expect(sheet()!.querySelector('.inbox-words')!.textContent).toContain('six');
  });
});

describe('a run someone asks for', () => {
  it('starts with KRNL OS only, or with my files', async () => {
    core.answers['runRequests:list'] = [request('one'), request('two')];
    await open();
    expect(sheet()!.textContent).toContain('Codex would run on Mac with your sign-in');
    await press('Start it');
    await landed();
    await press('Start, with my files');
    expect(core.calls.map((c) => c.args)).toEqual([
      { requestId: 'one', decision: 'send', level: 'chat' },
      { requestId: 'two', decision: 'send', level: 'edit' },
    ]);
    expect(said.good[0]).toBe('Codex will start on Mac');
  });
  it('is refused with a reason or without one, and the reason is kept until it is sent', async () => {
    core.answers['runRequests:list'] = [request('one')];
    await open();
    await press('No');
    expect(core.calls).toEqual([]);
    expect(document.activeElement).toBe(sheet()!.querySelector('textarea'));
    await type('Not this week');
    await press('Back');
    await press('No');
    expect(sheet()!.querySelector('textarea')!.value).toBe('Not this week');
    await press('Say no');
    expect(core.calls).toEqual([{ name: 'runRequests:decide', args: { requestId: 'one', decision: 'dismiss', reason: 'Not this week' } }]);
  });
});

describe('finished work', () => {
  it('is accepted in one key, and its notice is done with', async () => {
    const { item, issue } = review();
    Object.assign(core.answers, { open: [item], 'issues:get': issue });
    await open();
    expect(headline()).toBe('Sharper pictures is ready. Does it look right?');
    expect(sheet()!.textContent).toContain('All twelve are redrawn.');
    expect(sheet()!.querySelector('.inbox-things')!.textContent).toBe('The pull requestgithub.com');
    await key('1');
    expect(core.calls).toEqual([
      { name: 'workQueue:review', args: { issueId: 'i9', revision: 4, accept: true, note: 'Looks right' } },
      { name: 'inbox:markManyDone', args: { workspaceId: 'w1', ids: ['r1'] } },
    ]);
  });
  it('goes back only with what should change', async () => {
    const { item, issue } = review();
    Object.assign(core.answers, { open: [item], 'issues:get': issue });
    await open();
    await key('2');
    expect(button('Send it back')!.disabled).toBe(true);
    await type(' Page six is soft ');
    await press('Send it back');
    expect(core.calls[0]).toEqual({ name: 'workQueue:review', args: { issueId: 'i9', revision: 4, accept: false, note: 'Page six is soft' } });
  });
});

describe('a question and an update', () => {
  const thread = (id: string, replies: string[] = []) => {
    const line = (_id: string, body: string, at: number) => ({ message: { _id, _creationTime: at, body, channelId: 'c1', kind: 'text' }, author: { _id: 'bea', name: 'Bea', kind: 'human' }, names: { me: 'Sam Lee' } });
    return { root: line(`m-${id}`, `Is ${id} ready?`, NOW), replies: replies.map((body, i) => line(`r${i}`, body, NOW + i + 1)) };
  };
  it('is answered with Yes, in its own thread, and is then done with', async () => {
    Object.assign(core.answers, { open: [notice('talk')], 'messages:thread': thread('talk'), 'messages:list': { page: [] }, 'messages:channel': { canPost: true, channel: {} } });
    await open();
    await press('Yes');
    await act(async () => {});
    expect(core.calls.map((c) => c.name)).toEqual(['messages:deliver', 'inbox:markManyDone']);
    expect(core.calls[0].args).toMatchObject({ channelId: 'c1', parentId: 'm-talk', body: 'Yes' });
  });
  it('is answered in one’s own words when Yes and No do not answer it', async () => {
    const asks = notice('talk', { n: { preview: '@Sam Lee Friday or Monday?' } });
    Object.assign(core.answers, { open: [asks], 'messages:thread': thread('talk'), 'messages:list': { page: [] }, 'messages:channel': { canPost: true, channel: {} } });
    await open();
    expect(button('Yes')).toBeUndefined();
    await press('Answer Codex');
    expect(core.calls[0].args).toMatchObject({ body: 'My answer', parentId: 'm-talk' });
  });
  it('has what was said since under it, and stays after a reply', async () => {
    Object.assign(core.answers, { open: [update('talk')], 'messages:thread': thread('talk', ['It moved to Monday.']), 'messages:list': { page: [] }, 'messages:channel': { canPost: true, channel: {} } });
    await open('/w/w1/inbox?request=talk');
    expect(sheet()!.querySelector('[aria-label="Since then"]')!.textContent).toContain('It moved to Monday.');
    await press('Reply to Codex');
    expect(core.calls.filter((c) => c.name.startsWith('inbox:mark'))).toEqual([]);
    expect(headline()).toBeDefined();
  });
  it('lists what else came with it, and says nothing twice', async () => {
    const same = (id: string, preview: string) => update(id, { n: { preview }, threadId: 'm-talk', source: { name: 'launch', kind: 'channel', key: 'talk' } });
    const items = [same('talk', 'It is out.'), same('said', 'It moved to Monday.'), same('else', 'The list is ready.')];
    Object.assign(core.answers, { open: items, 'messages:thread': thread('talk', ['It moved to Monday.']), 'messages:list': { page: [] }, 'messages:channel': { canPost: true, channel: {} } });
    await open('/w/w1/inbox?request=talk');
    const also = sheet()!.querySelector('[aria-label="Also here"]')!.textContent;
    expect(also).toContain('The list is ready.');
    expect(also).not.toContain('It moved to Monday.');
  });
  it('is put off until tomorrow, or done with, and the next update comes', async () => {
    core.answers.open = [update('one'), update('two'), update('three')];
    await open('/w/w1/inbox?request=one');
    await press('Remind me tomorrow');
    expect(core.calls.find((c) => /snooze/i.test(c.name))?.args.ids).toEqual(['one']);
    expect(headline()).toBe('About two.');
    await key('e');
    expect(core.calls.find((c) => c.name === 'inbox:markManyDone')?.args.ids).toEqual(['two']);
    expect(headline()).toBe('About three.');
  });
});

describe('the keyboard', () => {
  it('steps through everything, and back', async () => {
    core.answers.open = [notice('talk'), update('one'), update('two')];
    await open();
    await key('j');
    expect(headline()).toBe('About one.');
    await key('j');
    await key('j');
    expect(headline()).toBe('About two.');
    await key('k');
    expect(headline()).toBe('About one.');
  });
});

describe('a phone', () => {
  it('shows the list first, then one thing over all of it, and goes back by its button or Escape', async () => {
    screen.phone = true;
    core.answers.open = [notice('talk'), update('one')];
    await open();
    expect(sheet()).toBeNull();
    expect(rows()).toHaveLength(2);
    await act(async () => host.querySelector<HTMLElement>('.inbox-row')!.click());
    expect(headline()).toBe('Is talk ready?');
    await press('Inbox');
    expect(sheet()).toBeNull();
    await act(async () => host.querySelector<HTMLElement>('.inbox-row')!.click());
    await key('Escape');
    expect(sheet()).toBeNull();
    expect(rows()).toHaveLength(2);
  });
});
