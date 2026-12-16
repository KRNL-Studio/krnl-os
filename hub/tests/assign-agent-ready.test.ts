// @vitest-environment happy-dom
// An issue page's Assign agent is ready at once (audit F34). It used to be off and read "Checking run access" until
// run access came back, on every first load of an issue. Now it is enabled while access is asked, and the Start a
// run dialog it opens still checks: Start stays off until access is known, and a refusal is said in the dialog.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';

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
  useMutation: () => vi.fn(),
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

const { AssignAgentButton } = await import('../src/issues/IssueDetail');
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

const assign = () => document.querySelector<HTMLButtonElement>('button[aria-label="Assign agent"]')!;
const off = (b: HTMLButtonElement) => b.disabled || b.getAttribute('aria-disabled') === 'true';

test('while run access is still being asked, Assign agent is enabled and says nothing about checking', async () => {
  const onOpen = vi.fn();
  await act(() => root.render(createElement(AssignAgentButton, { onOpen })));
  expect(assign()).not.toBeNull();
  expect(off(assign())).toBe(false);
  expect(assign().getAttribute('aria-description')).toBeNull();
  expect(document.body.innerHTML).not.toContain('Checking run access');
  await act(async () => assign().click());
  expect(onOpen).toHaveBeenCalledTimes(1);
});

test('once access is known and no agent may run, Assign agent is off and says why', async () => {
  backend.availability = [{ ...agent, access: { allowed: false, reason: REFUSED } }];
  const onOpen = vi.fn();
  await act(() => root.render(createElement(AssignAgentButton, { onOpen })));
  expect(off(assign())).toBe(true);
  expect(assign().getAttribute('aria-description')).toBe(REFUSED);
});

test('once access is known and an agent may run, Assign agent stays enabled', async () => {
  backend.availability = [{ ...agent, access: { allowed: true } }];
  await act(() => root.render(createElement(AssignAgentButton, { onOpen: () => {} })));
  expect(off(assign())).toBe(false);
  expect(assign().getAttribute('aria-description')).toBeNull();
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
