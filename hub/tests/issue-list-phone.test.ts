// @vitest-environment happy-dom
// The issue list on a phone (audit F52, spec 7): a row shows its key and its assignee's avatar only. A row with no
// assignee keeps no empty place for one, so its title runs on to the "⋯". Sub-issues under an issue and My issues do
// the same; on a computer their trailing columns stay, so every row's title stops at the same place. The key column
// is as wide as the list's longest key, so a key's number is never cut. On a computer the keyboard's row takes S, P
// and I, as the shortcut sheet lists them.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const screen = vi.hoisted(() => ({ mobile: true }));
const update = vi.hoisted(() => vi.fn(async () => null));

const rows = [
  {
    key: 'LAU-1',
    issue: {
      _id: 'i1',
      _creationTime: 1,
      projectId: 'p1',
      title: 'Assigned issue',
      status: 'todo',
      priority: 0,
      labels: [],
      assigneeId: 'm1',
    },
    assignee: { _id: 'm1', name: 'Verify Owner', kind: 'human' },
  },
  {
    key: 'LAU-2',
    issue: {
      _id: 'i2',
      _creationTime: 2,
      projectId: 'p1',
      title: 'Nobody has this one',
      status: 'todo',
      priority: 0,
      labels: [],
    },
  },
];
// Sub-issues as `issues:children` gives them.
const kids = [
  {
    _id: 'c1',
    key: 'LAU-10',
    title: 'Assigned issue',
    status: 'todo',
    assignee: { _id: 'm1', name: 'Verify Owner', kind: 'human' },
  },
  { _id: 'c2', key: 'LAU-11', title: 'Nobody has this one', status: 'todo' },
];
// My issues, as `issues:mine` gives them.
const mine = [
  {
    key: 'LAU-1',
    issue: { _id: 'i1', status: 'todo', priority: 0, dueDate: '2026-12-24' },
    project: { _id: 'p1', name: 'Launch', color: '#4f46e5' },
  },
  {
    key: 'LAU-3',
    issue: { _id: 'i3', status: 'todo', priority: 0 },
    project: { _id: 'p1', name: 'Launch', color: '#4f46e5' },
  },
].map((r) => ({ ...r, issue: { ...r.issue, title: r.issue._id === 'i1' ? 'Due soon' : 'No date', labels: [] } }));
const list = {
  rows,
  canEdit: true,
  truncated: false,
  columns: { done: { shown: 0, total: 0 }, canceled: { shown: 0, total: 0 } },
  labels: [],
  reviewRounds: 2,
  triage: 0,
};
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(vi.fn(), { withOptimisticUpdate: () => update }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args === 'skip'
      ? undefined
      : ({ 'issues:list': list, 'issues:children': kids, 'issues:mine': mine } as Record<string, unknown>)[
          getFunctionName(ref)
        ],
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
  useConvex: () => ({ refresh: vi.fn(), homeId: 'local' }),
  useAction: () => vi.fn(),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => screen.mobile }));
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));
const { IssuesPage } = await import('../src/issues/IssuesPage');
const { SubIssues } = await import('../src/issues/IssueFamily');
const { MyIssues } = await import('../src/issues/MyIssues');
const { WorkspaceContext } = await import('../src/shell/workspace');

const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const project = { _id: 'p1', name: 'Launch', key: 'LAU', color: '#4f46e5', status: 'active' };
const workspace = {
  workspace: { _id: 'w1', name: 'Verify' },
  me: { _id: 'm1', kind: 'human', role: 'owner' },
  perms,
  projects: [{ project, perms }],
  channels: [],
  folders: [],
} as never;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
beforeEach(() => {
  screen.mobile = true;
  list.rows = rows;
  project.status = 'active';
  update.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

async function render(element: ReturnType<typeof createElement>, path = '/w/w1/p/p1/issues') {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(WorkspaceContext, { value: workspace }, element),
      ),
    ),
  );
  return host;
}
const issuesPage = () =>
  createElement(
    Routes,
    null,
    createElement(Route, { path: '/w/:workspaceId/p/:projectId/issues', element: createElement(IssuesPage) }),
  );
const subIssues = () =>
  createElement(SubIssues, {
    issue: { _id: 'i9', projectId: 'p1', children: { total: 2, done: 0 } } as never,
    issueKey: 'LAU-9',
    issuesPath: '/w/w1/p/p1/issues',
    adding: false,
    onAdding: () => {},
  });
const rowIn = (host: Element, title: string) =>
  [...host.querySelectorAll('[data-slot=list-row]')].find((r) => r.textContent?.includes(title));

test('on a phone a row with no assignee reserves no avatar cell; one with an assignee shows the avatar', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w1/p/p1/issues'] },
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(
            Routes,
            null,
            createElement(Route, { path: '/w/:workspaceId/p/:projectId/issues', element: createElement(IssuesPage) }),
          ),
        ),
      ),
    ),
  );
  const row = (title: string) =>
    [...host.querySelectorAll('[data-slot=list-row]')].find((r) => r.textContent?.includes(title));
  expect(row('Assigned issue')).toBeDefined();
  expect(row('Nobody has this one')).toBeDefined();
  const cells = row('Assigned issue')!.querySelectorAll('[data-slot=row-trailing-cell]');
  expect(cells).toHaveLength(1);
  expect(cells[0].querySelector('[data-slot=avatar]')?.textContent).toBe('VO');
  expect(row('Nobody has this one')!.querySelector('[data-slot=row-trailing]')).toBeNull();
});

test('a sub-issue with nobody on it reserves no avatar cell either', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(SubIssues, {
            issue: { _id: 'i9', projectId: 'p1', children: { total: 2, done: 0 } } as never,
            issueKey: 'LAU-9',
            issuesPath: '/w/w1/p/p1/issues',
            adding: false,
            onAdding: () => {},
          }),
        ),
      ),
    ),
  );
  const row = (title: string) =>
    [...host.querySelectorAll('[data-slot=list-row]')].find((r) => r.textContent?.includes(title));
  expect(row('Assigned issue')?.querySelector('[data-slot=row-trailing] [data-slot=avatar]')).not.toBeNull();
  expect(row('Nobody has this one')).toBeDefined();
  expect(row('Nobody has this one')!.querySelector('[data-slot=row-trailing]')).toBeNull();
});

test('on a computer a sub-issue with nobody on it keeps the avatar column, so the titles end level', async () => {
  screen.mobile = false;
  const host = await render(subIssues());
  const cells = rowIn(host, 'Nobody has this one')!.querySelectorAll('[data-slot=row-trailing-cell]');
  expect(cells).toHaveLength(1);
  expect((cells[0] as HTMLElement).style.width).toBe('20px');
  expect(cells[0].childElementCount).toBe(0);
});

describe('the key column', () => {
  const longRows = () => [
    ...rows,
    {
      key: 'ABCDE-1234',
      issue: {
        _id: 'i4',
        _creationTime: 4,
        projectId: 'p1',
        title: 'A long key',
        status: 'todo',
        priority: 0,
        labels: [],
      },
    },
  ];

  test.each([true, false])('is as wide as the longest key, so the number shows (phone: %s)', async (mobile) => {
    screen.mobile = mobile;
    list.rows = longRows();
    const host = await render(issuesPage());
    const keys = [...host.querySelectorAll<HTMLElement>('[data-slot=issue-key]')];
    expect(keys.map((k) => k.textContent)).toEqual(expect.arrayContaining(['LAU-1', 'LAU-2', 'ABCDE-1234']));
    // Every row's key takes the same width: ten mono characters, never less than the spec's 56 px.
    for (const k of keys) {
      expect(k.style.width).toBe('10ch');
      expect(k.classList.contains('min-w-14')).toBe(true);
      expect((k.parentElement as HTMLElement).style.width).toBe('max-content');
    }
  });

  test('stays at 56 px for short keys, and is capped for a stray long one', async () => {
    const { keyChars } = await import('../src/issues/keyColumn');
    expect(keyChars(['LAU-1', 'LAU-22'])).toBe(6);
    expect(keyChars(['ABCDE-123456789'])).toBe(12);
    expect(keyChars([])).toBe(0);
  });
});

describe('My issues', () => {
  test('on a phone a row with no due date keeps no empty 112 px for one', async () => {
    const host = await render(createElement(MyIssues), '/w/w1/my-issues');
    expect(rowIn(host, 'Due soon')!.querySelectorAll('[data-slot=row-trailing-cell]')).toHaveLength(1);
    expect(rowIn(host, 'No date')!.querySelector('[data-slot=row-trailing]')).toBeNull();
  });

  test('on a computer the due column stays on every row', async () => {
    screen.mobile = false;
    const host = await render(createElement(MyIssues), '/w/w1/my-issues');
    expect(rowIn(host, 'No date')!.querySelectorAll('[data-slot=row-trailing-cell]')).toHaveLength(1);
  });
});

describe('the Issue keys on the keyboard row', () => {
  const press = async (key: string, repeat = false) => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }));
    });
  };
  /** Moves the keyboard's row down to the row titled `title`. */
  const moveTo = async (host: Element, title: string) => {
    for (let i = 0; i < 5 && !rowIn(host, title)?.hasAttribute('data-current'); i++) await press('j');
    expect(rowIn(host, title)?.hasAttribute('data-current')).toBe(true);
  };

  test('an archived project keeps its issues but offers no new one in the header, groups or with C', async () => {
    screen.mobile = false;
    project.status = 'archived';
    const host = await render(issuesPage());
    expect(rowIn(host, 'Assigned issue')).toBeDefined();
    expect(host.querySelector('[aria-label="New issue"], [data-slot=group-add]')).toBeNull();
    await press('c');
    expect(document.querySelector('#issue-title')).toBeNull();
  });

  test("S and P open the row's status and priority menus; nothing opens before a row is chosen", async () => {
    screen.mobile = false;
    const host = await render(issuesPage());
    const trigger = (title: string, what: string) =>
      rowIn(host, title)!.querySelector<HTMLElement>(`[aria-label^="${what}:"]`)!;
    await press('s');
    expect(document.querySelector('[role=menu]')).toBeNull();
    await moveTo(host, 'Nobody has this one');
    await press('s');
    expect(trigger('Nobody has this one', 'Status').getAttribute('aria-expanded')).toBe('true');
    expect(trigger('Assigned issue', 'Status').getAttribute('aria-expanded')).not.toBe('true');
    expect(document.querySelector('[role=menu]')?.textContent).toContain('In progress');
    await press('Escape');
    await act(async () => {});
    await press('p');
    expect(trigger('Nobody has this one', 'Priority').getAttribute('aria-expanded')).toBe('true');
  });

  test('S, P and I do nothing while typing in a field, or with a dialog open', async () => {
    screen.mobile = false;
    const host = await render(issuesPage());
    await moveTo(host, 'Nobody has this one');
    const expanded = () => [
      ...host.querySelectorAll(
        '[aria-label^="Status:"][aria-expanded=true], [aria-label^="Priority:"][aria-expanded=true]',
      ),
    ];
    // Typed into a field: the letters are words, not shortcuts.
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    for (const key of ['s', 'p', 'i'])
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    expect(expanded()).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    field.remove();
    // A dialog open over the list (New issue, say) keeps them too.
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-open', '');
    for (const key of ['s', 'p', 'i']) await press(key);
    expect(expanded()).toEqual([]);
    expect(document.querySelector('[role=menu]')).toBeNull();
    expect(update).not.toHaveBeenCalled();
    dialog.remove();
    // With both gone, the same key works, so the test above is not passing for another reason.
    await press('s');
    expect(expanded()).toHaveLength(1);
  });

  test('I assigns the row to me, and does nothing on a row that is mine already', async () => {
    screen.mobile = false;
    const host = await render(issuesPage());
    await moveTo(host, 'Assigned issue');
    await press('i');
    expect(update).not.toHaveBeenCalled();
    await moveTo(host, 'Nobody has this one');
    // A held key repeats before the row updates: only the press counts.
    await press('i');
    await press('i', true);
    await press('i', true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ issueId: 'i2', assigneeId: 'm1' });
  });
});

test("a row's menu shows the S, P and I keys on a computer, and none in a phone's sheet", async () => {
  const { issueMenu } = await import('../src/issues/rowMenu');
  const shortcuts = (keys: boolean) =>
    issueMenu(
      { status: 'todo', priority: 0 },
      {
        setStatus: () => {},
        setPriority: () => {},
        assignMe: () => {},
        copyLink: () => {},
        copyBranch: () => {},
        keys,
      },
    ).flatMap((i) => ('shortcut' in i && i.shortcut ? [i.shortcut] : []));
  expect(shortcuts(true)).toEqual(['issue.status', 'issue.priority', 'issue.assignMe']);
  expect(shortcuts(false)).toEqual([]);
});
