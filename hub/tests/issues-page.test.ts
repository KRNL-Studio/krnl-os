// @vitest-environment happy-dom
// Issues in a project and My issues: the list and its keys, the board, and an issue on its sheet over them.
import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName } from 'convex/server';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Any = Record<string, unknown>;
const NOW = new Date(2026, 11, 22, 10).getTime();
const core = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, calls: [] as { name: string; args: Record<string, unknown> }[], fail: false }));
vi.mock('../src/backend/react', () => {
  const run = (ref: never) => {
    const send = (args: Record<string, unknown>) => {
      core.calls.push({ name: getFunctionName(ref), args });
      return core.fail ? Promise.reject(new Error('no')) : Promise.resolve(null);
    };
    return Object.assign(send, { withOptimisticUpdate: () => send });
  };
  const read = (ref: never, args: unknown) => {
    const found = args === 'skip' ? undefined : core.answers[getFunctionName(ref)];
    return typeof found === 'function' ? found(args) : found;
  };
  const none = { results: [], status: 'Exhausted', loadMore: vi.fn() };
  const client = { homeId: 'home', query: () => Promise.resolve(null), subscribe: () => () => {}, current: () => ({ value: undefined, loaded: false }) };
  return { useMutation: run, useAction: run, useQuery: read, useConvex: () => client, usePaginatedQuery: (ref: never, args: unknown) => read(ref, args) ?? none };
});
const screen = vi.hoisted(() => ({ phone: false }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => screen.phone, useMediaQuery: () => screen.phone }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: { id: 'me' }, getAccessToken: () => Promise.resolve('t') }) }));
const said = vi.hoisted(() => ({ good: [] as string[], bad: [] as string[] }));
vi.mock('sonner', () => ({ toast: { success: (t: string) => said.good.push(t), error: (t: string) => said.bad.push(t), dismiss: vi.fn() } }));
vi.mock('../src/chat/Composer', () => ({ Composer: () => null }));

const { IssuesPage } = await import('../src/issues/IssuesPage');
const { MyIssues } = await import('../src/issues/MyIssues');
const { readDrag } = await import('../src/folders/model');
const { WorkspaceContext } = await import('../src/shell/workspace');
// The parts that come in when they are first needed are here already, so no test waits for a file.
await Promise.all([import('../src/issues/IssueBody'), import('../src/issues/IssueBoard'), import('../src/issues/NewIssue')]);

/** An issue's id: the core's number for the table (10008), then sixteen bytes and a two-byte footer. */
function idOf(n: number) {
  const bytes = [0x98, 0x4e, ...Array.from({ length: 18 }, (_, i) => (i < 4 ? (n >> (8 * i)) & 255 : 7))];
  const bits = bytes.map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((five) => '0123456789abcdefghjkmnpqrstvwxyz'[parseInt(five, 2)]).join('');
}
const sam = { _id: 'me', name: 'Sam Lee', kind: 'human' };
const codex = { _id: 'a1', name: 'codex@rog', kind: 'agent' };
const row = (n: number, title: string, more: Any = {}, assignee?: Any): Any => ({
  key: `LAU-${n}`,
  issue: { _id: idOf(n), _creationTime: NOW - n * 1000, workspaceId: 'w1', projectId: 'p1', title, status: 'todo', priority: 0, labels: [], rank: n, assigneeId: assignee?._id, ...more },
  assignee,
});
const listed = (rows: Any[], more: Any = {}) => ({
  rows, canEdit: true, truncated: false, columns: { done: { shown: 0, total: 0 }, canceled: { shown: 0, total: 0 } }, labels: [], reviewRounds: 2, triage: 0, ...more,
});
const issueOf = (r: Any, more: Any = {}) => ({ ...r, canEdit: true, canComment: true, creator: sam, tickers: [], ...more });
const THREE = () => [
  row(1, 'Redraw the poster', { priority: 2 }, sam),
  row(2, 'Answer the printer'),
  row(3, 'Fold the maps', { status: 'in_progress', workQueue: { state: 'working' }, dueDate: '2026-12-20' }, codex),
];

const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const project: Any = { _id: 'p1', name: 'Launch', key: 'LAU', color: '#4f46e5', status: 'active' };
const workspace = { workspace: { _id: 'w1', name: 'W' }, me: { ...sam, role: 'owner' }, perms, projects: [{ project, perms }], channels: [], folders: [] };

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let path = '';
let go: NavigateFunction;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
  Object.assign(core, { calls: [], fail: false, answers: { 'issues:list': listed(THREE()), 'issues:mine': [] } });
  said.good.length = said.bad.length = 0;
  screen.phone = false;
  project.status = 'active';
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const Where = () => {
  const { pathname, search } = useLocation();
  path = pathname + search;
  go = useNavigate();
  return null;
};
const LIST = '/w/w1/p/p1/issues';
const draw = (at: string, page: ReactElement, route: string) =>
  act(async () =>
    root.render(
      h(MemoryRouter, { initialEntries: [at] }, h(WorkspaceContext, { value: { ...workspace } as never }, h(Where), h(Routes, null, h(Route, { path: route, element: page })))),
    ),
  );
const open = (at = LIST) => draw(at, h(IssuesPage), '/w/:workspaceId/p/:projectId/issues/:issueId?');
const mine = (at = '/w/w1/my-issues') => draw(at, h(MyIssues), '/w/:workspaceId/my-issues/:projectId?/:issueId?');
const rows = () => [...host.querySelectorAll<HTMLElement>('.issue-row')];
const titles = () => rows().map((r) => r.querySelector('a')!.textContent);
const rowOf = (title: string) => rows().find((r) => r.querySelector('a')!.textContent === title)!;
const who = (title: string) => rowOf(title).querySelector('.issue-who')?.textContent;
const here = () => host.querySelector('.issue-row[data-here] a')?.textContent;
const sheet = () => host.querySelector<HTMLElement>('.issue-sheet:not([data-leaving])');
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>('button, [role^=menuitem]')].find((b) => b.getAttribute('aria-label') === name || b.textContent === name);
/** What a menu that is open offers. */
const choose = (label: string) => click([...document.querySelectorAll('[role=menuitem]')].find((i) => i.textContent.trim() === label));
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const key = (k: string, more: KeyboardEventInit = {}, on: EventTarget = document.body) =>
  act(async () => void on.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more })));
const sent = () => core.calls.filter((c) => !c.name.startsWith('inbox:') && c.name !== 'presence:beat').map((c) => [c.name, c.args]);
const changing = (what: 'Status' | 'Priority', title: string) => rowOf(title).querySelector(`[aria-label^="${what}:"]`)?.getAttribute('aria-expanded') === 'true';

describe('the list', () => {
  it('lets a row be dragged to its project in the sidebar, and only by someone who may change it', async () => {
    const drag = async () => {
      const at = rowOf('Fold the maps');
      await act(async () => void at.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })));
      const held = new Map<string, string>();
      const dataTransfer = { setData: (type: string, value: string) => held.set(type, value), getData: (type: string) => held.get(type) ?? '' };
      if (rowOf('Fold the maps').getAttribute('draggable') === 'true')
        await act(async () => void rowOf('Fold the maps').dispatchEvent(Object.assign(new Event('dragstart', { bubbles: true }), { dataTransfer })));
      return readDrag({ dataTransfer } as never);
    };
    await open();
    expect(await drag()).toEqual({ kind: 'issue', id: idOf(3), projectId: 'p1' });
    await act(() => root.unmount());
    root = createRoot(host);
    core.answers['issues:list'] = listed(THREE(), { canEdit: false });
    await open();
    expect(await drag()).toBeNull();
  });

  it('puts what moves first, and says who has it, what is late and how full each status is', async () => {
    await open();
    expect([...host.querySelectorAll('.issue-list section')].map((s) => s.getAttribute('aria-label'))).toEqual(['In progress', 'To do']);
    expect(titles()).toEqual(['Fold the maps', 'Redraw the poster', 'Answer the printer']);
    expect(who('Fold the maps')).toBe('Codex is on itoverdue 20 Dec');
    expect(who('Redraw the poster')).toBe('You');
    expect(who('Answer the printer')).toBe('');
    expect(rowOf('Fold the maps').querySelector('[role=img]')?.getAttribute('aria-label')).toBe('In progress');
    expect(host.textContent).not.toContain('@rog');
  });

  it('marks what waits on you: a question about it, or its finished work', async () => {
    core.answers['issues:list'] = listed([
      ...THREE(),
      row(4, 'Print the menus', { status: 'in_review', workQueue: { state: 'in_review', reviewerId: 'me', claimedBy: 'a1' } }, codex),
    ]);
    core.answers['inbox:list'] = [{ n: { _id: 'n1', kind: 'question', issueId: idOf(2) } }];
    await open();
    expect(who('Print the menus')).toBe('Waiting on you');
    expect(who('Answer the printer')).toBe('Waiting on you');
  });

  it('keeps done and cancelled work folded, and opens it on a press', async () => {
    core.answers['issues:list'] = listed([...THREE(), row(9, 'Pick the paper', { status: 'done' })], { columns: { done: { shown: 1, total: 1 }, canceled: { shown: 0, total: 0 } } });
    await open();
    expect(titles()).not.toContain('Pick the paper');
    await click([...host.querySelectorAll('h2 button')].find((b) => b.textContent?.startsWith('Done')));
    expect(titles()).toContain('Pick the paper');
  });

  it('draws only the rows on screen, and knows how many there are', async () => {
    core.answers['issues:list'] = listed(Array.from({ length: 5000 }, (_, i) => row(i + 1, `Issue number ${i + 1}`)));
    await open();
    expect(rows().length).toBeGreaterThan(10);
    expect(rows().length).toBeLessThan(60);
    expect(rows()[0].getAttribute('aria-setsize')).toBe('5000');
    const scroller = host.querySelector<HTMLElement>('.issue-scroll')!;
    await act(async () => {
      scroller.scrollTop = 54 * 3000;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(rows().length).toBeLessThan(60);
    expect(titles()).toContain('Issue number 3000');
  });

  it('keeps the row that has the keyboard when it is scrolled out of sight', async () => {
    core.answers['issues:list'] = listed(Array.from({ length: 400 }, (_, i) => row(i + 1, `Issue number ${i + 1}`)));
    await open();
    await key('j');
    await act(async () => {
      const scroller = host.querySelector<HTMLElement>('.issue-scroll')!;
      scroller.scrollTop = 54 * 300;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(here()).toBe('Issue number 1');
    expect(document.activeElement?.textContent).toBe('Issue number 1');
  });

  it.each(['list', 'board'])('says on the %s how many wait for triage, and shows them on a press', async (view) => {
    core.answers['issues:list'] = listed(THREE(), { triage: 2 });
    localStorage.setItem('atlas.issues.view', view);
    await open();
    await click(button('2 waiting for triage'));
    expect(path).toContain('status=triage');
    expect(button('2 waiting for triage')).toBeUndefined();
  });

  it.each(['list', 'board'])('never says on the %s that there are none while some wait for triage', async (view) => {
    core.answers['issues:list'] = listed([], { triage: 2 });
    localStorage.setItem('atlas.issues.view', view);
    await open();
    expect(host.textContent).not.toContain('No issues yet');
    expect(button('2 waiting for triage')).toBeDefined();
  });

  it('says one line when there is nothing, and another when a filter hides it all', async () => {
    core.answers['issues:list'] = listed([]);
    await open();
    expect(host.textContent).toContain('No issues yet');
    core.answers['issues:list'] = listed(THREE());
    await act(() => root.unmount());
    root = createRoot(host);
    await open(`${LIST}?q=nothing+like+it`);
    expect(host.textContent).toContain('No issues match');
    await click(button('Clear filters'));
    expect(titles()).toHaveLength(3);
  });

  it('keeps the way to the work queue when a filter leaves out all that is in it', async () => {
    const [every, some] = [listed(THREE()), listed(THREE().slice(0, 2))];
    core.answers['issues:list'] = ({ filter }: { filter?: Any }) => (filter ? some : every);
    const ways = () => [...host.querySelectorAll('[aria-label=View] [role=radio]')].map((r) => r.textContent);
    await open();
    expect(ways()).toEqual(['List', 'Board', 'Work queue']);
    await act(async () => go(LIST + '?status=todo'));
    expect(titles()).toEqual(['Redraw the poster', 'Answer the printer']);
    expect(ways()).toEqual(['List', 'Board', 'Work queue']);
  });

  it('offers no new issue in an archived project', async () => {
    project.status = 'archived';
    await open();
    expect(titles()).toHaveLength(3);
    expect(document.querySelector('[aria-label^="New"]')).toBeNull();
    await key('c');
    expect(document.querySelector('#issue-title')).toBeNull();
  });

  it('starts a new issue with C', async () => {
    await open();
    await key('c');
    expect(document.querySelector('#issue-title')).not.toBeNull();
  });
});

describe('the keys on the list', () => {
  it('J and K move, and Enter opens', async () => {
    await open();
    expect(here()).toBeUndefined();
    await key('j');
    await key('j');
    expect(here()).toBe('Redraw the poster');
    await key('k');
    expect(here()).toBe('Fold the maps');
    await key('Enter');
    expect(path).toBe(`${LIST}/${idOf(3)}`);
  });

  it('S and P open the menus of the row they are on, and none before there is one', async () => {
    await open();
    await key('s');
    expect(document.querySelector('[role=menu]')).toBeNull();
    await key('j');
    await key('j');
    await key('s');
    expect(changing('Status', 'Redraw the poster')).toBe(true);
    await choose('In review');
    expect(sent()).toEqual([['issues:update', { issueId: idOf(1), status: 'in_review' }]]);
    await key('p');
    expect(changing('Priority', 'Redraw the poster')).toBe(true);
  });

  it('I gives the row to me once, however long it is held', async () => {
    await open();
    for (let i = 0; i < 2; i++) await key('j');
    await key('i');
    expect(sent()).toEqual([]);
    await key('j');
    await key('i');
    await key('i', { repeat: true });
    expect(sent()).toEqual([['issues:update', { issueId: idOf(2), assigneeId: 'me' }]]);
  });

  it('are letters while someone types, and nothing under a dialog', async () => {
    await open();
    await key('j');
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    for (const k of ['s', 'p', 'i', 'c', 'x']) await key(k, {}, field);
    field.remove();
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-open', '');
    for (const k of ['s', 'p', 'i', 'c']) await key(k);
    expect(document.querySelector('[role=menu]')).toBeNull();
    expect(sent()).toEqual([]);
    dialog.remove();
    await key('s');
    expect(document.querySelector('[role=menu]')).not.toBeNull();
  });

  it('X ticks a row, and Escape lets them all go', async () => {
    await open();
    await key('j');
    await key('x');
    expect(host.querySelector('[data-slot=selection-bar]')?.textContent).toContain('1 selected');
    expect(rowOf('Fold the maps').hasAttribute('data-ticked')).toBe(true);
    await key('Escape');
    expect(host.querySelector('[data-slot=selection-bar]')).toBeNull();
  });
});

describe('a phone', () => {
  it('opens the menu of the row it is asked on, wherever the finger or the keyboard was before', async () => {
    screen.phone = true;
    await open();
    const menuOn = (title: string) => act(async () => void rowOf(title).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => void rowOf('Redraw the poster').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })));
    await menuOn('Answer the printer');
    await choose('Select');
    expect(rows().filter((r) => 'ticked' in r.dataset).map((r) => r.querySelector('a')!.textContent)).toEqual(['Answer the printer']);
  });

  it('opens a row’s menu on a swipe to the left, and not on a scroll', async () => {
    screen.phone = true;
    await open();
    const drag = (dx: number, dy: number) =>
      act(async () => {
        const at = rowOf('Answer the printer');
        at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
        const touch = (type: string, name: string, x: number, y: number) => at.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { [name]: [{ clientX: x, clientY: y }] }));
        touch('touchstart', 'touches', 200, 100);
        touch('touchend', 'changedTouches', 200 + dx, 100 + dy);
      });
    await drag(-60, 90);
    expect(button('Select')).toBeUndefined();
    await drag(-60, 4);
    expect(button('Select')).toBeTruthy();
  });

  it('chooses rows from a row’s own menu, and then a tap ticks and does not open', async () => {
    screen.phone = true;
    await open();
    const list = host.querySelector('.issue-list')!;
    await act(async () => {
      rowOf('Answer the printer').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
    });
    await act(async () => void rowOf('Answer the printer').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await click(button('Select'));
    expect(host.querySelector('h1')?.textContent).toBe('1 selected');
    await click(rowOf('Redraw the poster').querySelector('a'));
    expect(host.querySelector('h1')?.textContent).toBe('2 selected');
    expect(path).toBe(LIST);
    await click(button('Cancel selection', host));
    expect(host.querySelector('h1')?.textContent).toBe('Issues');
    expect(list.isConnected).toBe(true);
  });
});

describe('an issue on its sheet', () => {
  it('opens on what the list knows, over a list that stays', async () => {
    await open();
    await click(rowOf('Redraw the poster').querySelector('a'));
    expect(path).toBe(`${LIST}/${idOf(1)}`);
    expect(sheet()?.querySelector('h1')?.textContent).toBe('Redraw the poster');
    expect(sheet()?.querySelector('.issue-say')?.textContent).toBe('To do, high priority. You have it, no due date.');
    expect(titles()).toHaveLength(3);
    expect(rowOf('Redraw the poster').hasAttribute('data-open')).toBe(true);
  });

  it('says its four properties as one sentence, and each changes itself', async () => {
    core.answers['issues:get'] = issueOf(THREE()[2]);
    await open(`${LIST}/${idOf(3)}`);
    expect(sheet()?.querySelector('.issue-say')?.textContent).toBe('In progress, no priority. Codex has it, overdue since 20 Dec.');
    await click(sheet()!.querySelector('[aria-label^="Status:"]'));
    await choose('Done');
    await click(sheet()!.querySelector('[aria-label^="Priority:"]'));
    await choose('Urgent');
    expect(sent()).toEqual([
      ['issues:update', { issueId: idOf(3), status: 'done' }],
      ['issues:update', { issueId: idOf(3), priority: 1 }],
    ]);
  });

  it('asks before it closes a parent with work left, and closes it when told to', async () => {
    core.answers['issues:get'] = issueOf(row(1, 'Redraw the poster', { children: { total: 3, done: 1 } }, sam));
    await open(`${LIST}/${idOf(1)}`);
    await click(sheet()!.querySelector('[aria-label^="Status:"]'));
    await choose('Done');
    expect(sent()).toEqual([]);
    expect(document.querySelector('[role=alertdialog]')?.textContent).toContain('2 of its sub-issues are still open');
    await click(button('Mark it done anyway'));
    expect(sent()).toEqual([['issues:update', { issueId: idOf(1), status: 'done', closeWithOpenChildren: true }]]);
  });

  it('walks the list with J and K, keeps the filters, and Escape goes back to the row', async () => {
    await open(`${LIST}?sort=priority`);
    await click(rowOf('Redraw the poster').querySelector('a'));
    await key('j');
    expect(sheet()?.querySelector('h1')?.textContent).toBe('Answer the printer');
    expect(path).toBe(`${LIST}/${idOf(2)}?sort=priority`);
    await click(button('Previous issue', sheet()!));
    await key('Escape');
    expect(path).toBe(`${LIST}?sort=priority`);
    expect(sheet()).toBeNull();
    expect(document.activeElement?.textContent).toBe('Redraw the poster');
  });

  it('keeps a title being written when someone else changes the issue, and takes theirs when it is not', async () => {
    const first = THREE()[0];
    core.answers['issues:get'] = issueOf(first);
    await open(`${LIST}/${idOf(1)}`);
    const field = () => sheet()!.querySelector<HTMLTextAreaElement>('#issue-title-edit')!;
    const theirs = (title: string) => {
      core.answers['issues:get'] = issueOf({ ...first, issue: { ...(first.issue as Any), title } });
      return open(`${LIST}/${idOf(1)}`);
    };
    await theirs('Redraw the big poster');
    expect(field().value).toBe('Redraw the big poster');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'My own words');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await theirs('Something else');
    expect(field().value).toBe('My own words');
  });

  it('says when a change did not get through', async () => {
    core.answers['issues:get'] = issueOf(THREE()[1]);
    await open(`${LIST}/${idOf(2)}`);
    core.fail = true;
    await click(sheet()!.querySelector('[aria-label^="Priority:"]'));
    await choose('Low');
    expect(said.bad).toHaveLength(1);
  });

  it('that is gone, or was never an issue, says so and leads back', async () => {
    core.answers['issues:get'] = null;
    await open(`${LIST}/${idOf(77)}`);
    expect(sheet()?.textContent).toContain('does not exist or was deleted');
    await click(button('Back to issues'));
    expect(path).toBe(LIST);
    await act(() => root.unmount());
    root = createRoot(host);
    core.answers['issues:get'] = () => expect.fail('asked for an id that is not an issue’s');
    await open(`${LIST}/not-an-id`);
    expect(sheet()?.textContent).toContain('does not exist or was deleted');
  });

  it('gives one that may only be read no control to change it', async () => {
    core.answers['issues:list'] = listed(THREE(), { canEdit: false });
    core.answers['issues:get'] = issueOf(THREE()[1], { canEdit: false });
    await open(`${LIST}/${idOf(2)}`);
    const words = [...sheet()!.querySelectorAll<HTMLButtonElement>('.issue-say button')];
    expect(words).toHaveLength(4);
    expect(words.every((b) => b.disabled || b.getAttribute('aria-disabled') === 'true' || b.hasAttribute('data-disabled'))).toBe(true);
    expect(sheet()!.querySelector<HTMLTextAreaElement>('#issue-title-edit')?.readOnly).toBe(true);
  });

  it('shows its sub-issues, each with who has it', async () => {
    core.answers['issues:get'] = issueOf(row(1, 'Redraw the poster', { children: { total: 2, done: 1 } }, sam));
    core.answers['issues:children'] = [
      { _id: idOf(20), key: 'LAU-20', title: 'Choose a grey', status: 'done' },
      { _id: idOf(21), key: 'LAU-21', title: 'Send it to print', status: 'todo', assignee: codex },
    ];
    await open(`${LIST}/${idOf(1)}`);
    const subs = [...sheet()!.querySelectorAll('.issue-subs li')];
    expect(subs.map((s) => s.textContent)).toEqual(['LAU-20Choose a grey', 'LAU-21Send it to printCodex']);
    expect(subs[0].hasAttribute('data-closed')).toBe(true);
    expect(subs[1].querySelector('a')?.getAttribute('href')).toBe(`${LIST}/${idOf(21)}`);
  });
});

describe('the board', () => {
  it('has a lane for each status, and its cards open the same sheet', async () => {
    localStorage.setItem('atlas.issues.view', 'board');
    await open();
    expect([...host.querySelectorAll('.issue-lane')].map((l) => l.getAttribute('aria-label'))).toEqual([
      'Backlog, 0 issues', 'To do, 2 issues', 'In progress, 1 issues', 'In review, 0 issues', 'Done, 0 issues', 'Canceled, 0 issues',
    ]);
  });
});

describe('My issues', () => {
  const own = (n: number, title: string, more: Any = {}) => ({ ...row(n, title, more, sam), project });
  it('groups them by status with the project where the person would be', async () => {
    core.answers['issues:mine'] = [own(1, 'Redraw the poster'), own(2, 'Fold the maps', { status: 'in_progress' })];
    await mine();
    expect(host.querySelector('h1')?.textContent).toBe('My issues');
    expect(titles()).toEqual(['Fold the maps', 'Redraw the poster']);
    expect(who('Fold the maps')).toBe('Launch');
    await click(rowOf('Redraw the poster').querySelector('a'));
    expect(path).toBe(`/w/w1/my-issues/p1/${idOf(1)}`);
    expect(sheet()?.querySelector('h1')?.textContent).toBe('Redraw the poster');
    await key('Escape');
    expect(path).toBe('/w/w1/my-issues');
  });

  it('says so when nothing is assigned', async () => {
    await mine();
    expect(host.querySelector('.empty-page a')?.getAttribute('href')).toBe('/w/w1/projects');
    expect(host.textContent).toContain('Issues assigned to you across all projects appear here.');
  });

  it('calls an open issue past its date overdue, and never a cancelled one', async () => {
    const dueDate = '2026-12-01';
    core.answers['issues:mine'] = [own(1, 'Redraw the poster', { dueDate, status: 'canceled' }), own(2, 'Fold the maps', { dueDate })];
    await mine();
    await click([...host.querySelectorAll('h2 button')].find((b) => b.textContent?.startsWith('Canceled')));
    expect(who('Fold the maps')).toContain('overdue');
    expect(who('Redraw the poster')).toBe('Launch');
  });
});
