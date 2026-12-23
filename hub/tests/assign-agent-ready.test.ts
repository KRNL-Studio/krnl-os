// @vitest-environment happy-dom
// An issue page's Assign agent is ready at once (audit F34). It used to be off and read "Checking run access" until
// run access came back, on every first load of an issue. Now it is enabled while access is asked, and the Start a
// run dialog it opens still checks: Start stays off until access is known, and a refusal is said in the dialog.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../shared/api';

const backend = vi.hoisted(() => ({
  // Undefined is a query still being asked. Nothing here resolves it unless a test sets it.
  availability: undefined as unknown,
  members: undefined as unknown,
  start: vi.fn(),
}));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>) => {
    const name = getFunctionName(ref);
    if (name === 'runLimits:availability') return backend.availability;
    if (name === 'members:list') return backend.members;
    return undefined;
  },
  useMutation: () => Object.assign(vi.fn(), { withOptimisticUpdate: () => vi.fn() }),
  useAction: () => backend.start,
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
  useConvex: () => ({ refresh: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w1' }, projects: [], me: { role: 'owner' }, perms: { agents: 'edit' } }),
}));
// The agent choice is the system Select, a popup this test does not open.
vi.mock('../src/components/OptionSelect', () => ({ OptionSelect: () => null }));

const { IssueMenu, runRefusal } = await import('../src/issues/IssueBody');
const { SummonDialog } = await import('../src/agents/SummonDialog');

const REFUSED = 'claude-code@rog runs only for its owner. Ask them to let you start runs on it.';
const agent = { agentId: 'a1', runner: true, device: 'rog' };

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  backend.availability = undefined;
  backend.members = undefined;
  backend.start.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const off = (b: HTMLElement) => b.hasAttribute('data-disabled') || b.getAttribute('aria-disabled') === 'true' || !!(b as HTMLButtonElement).disabled;
const data = { key: 'LAU-1', canEdit: false, issue: { _id: 'i1', title: 'Write the launch checklist' } };
const entry = { project: { _id: 'p1', status: 'active' }, perms: { agents: 'edit' } };
const onDoing = vi.fn();
/** The issue's "⋯", open. */
async function openMenu() {
  await act(() => root.render(createElement(MemoryRouter, null, createElement(IssueMenu, { data, entry, back: '/', onDoing } as never))));
  if (!document.querySelector('[role=menu]')) await act(async () => document.querySelector<HTMLElement>('[aria-label="More actions"]')!.click());
  return document.querySelector<HTMLElement>('[role=menu]')!;
}
const assign = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('[role=menuitem]')].find((i) => i.textContent === 'Assign agent')!;

test('while run access is still being asked, Assign agent is enabled and says nothing about checking', async () => {
  onDoing.mockClear();
  const menu = await openMenu();
  expect(off(assign(menu))).toBe(false);
  expect(menu.textContent).not.toMatch(/check/i);
  await act(async () => assign(menu).click());
  expect(onDoing).toHaveBeenCalledWith({ what: 'agent' });
});

test('once access is known and no agent may run, Assign agent is off and the menu says why above it', async () => {
  backend.availability = [{ ...agent, access: { allowed: false, reason: REFUSED } }];
  const menu = await openMenu();
  expect(off(assign(menu))).toBe(true);
  const why = 'Claude Code runs only for its owner. Ask them to let you start runs on it.';
  expect(menu.textContent.indexOf(why)).toBeGreaterThan(-1);
  expect(menu.textContent.indexOf(why)).toBeLessThan(menu.textContent.indexOf('Assign agent'));
});

test('a refusal is said only once access is known and no agent may start', () => {
  expect(runRefusal(undefined)).toBeNull();
  expect(runRefusal([{ access: { allowed: true } }, { access: { allowed: false, reason: REFUSED } }])).toBeNull();
  expect(runRefusal([])).toBe('No agent can be started now');
});

test('opened before access is known, the run dialog starts nothing until it is, and says when refused', async () => {
  backend.members = [
    { member: { _id: 'a1', kind: 'agent', name: 'claude-code@rog' }, status: { runner: true, lastSeen: 0 } },
  ];
  const props = {
    issueId: 'i1' as Id<'issues'>,
    projectId: 'p1' as Id<'projects'>,
    defaultPrompt: 'Work on LAU-1: Write the launch checklist.',
    onClose: () => {},
  };
  await act(() => root.render(createElement(SummonDialog, props)));
  const startButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Start')!;
  expect(startButton()).toBeDefined();
  expect(off(startButton())).toBe(true);
  await act(async () => startButton().click());
  expect(backend.start).not.toHaveBeenCalled();

  backend.availability = [{ ...agent, access: { allowed: false, reason: REFUSED } }];
  await act(() => root.render(createElement(SummonDialog, { ...props })));
  expect(off(startButton())).toBe(true);
  expect(document.querySelector('[role="status"]')?.textContent).toBe(REFUSED);
});
