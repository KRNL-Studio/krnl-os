// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../shared/api';

const mock = vi.hoisted(() => ({
  mine: false,
  handoff: false,
  notices: [],
  decide: vi.fn(),
}));
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(mock.decide, { withOptimisticUpdate: () => mock.decide }),
  useAction: () => mock.decide,
  useConvex: () => ({ refresh: vi.fn() }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0]) => {
    switch (getFunctionName(ref)) {
      case 'issues:get':
        return { key: 'LAU-1', issue: { title: 'Review the brief' } };
      case 'inbox:list':
        return mock.notices;
      case 'inbox:handoffs':
        return mock.handoff ? [{ id: 'note', doing: 'Check the proof', state: '', next: '', links: [], to: 'person', writtenBy: 'Editor via Sam' }] : [];
      case 'runRequests:list':
        return ['one', 'two'].map((_id) => ({
          _id,
          _creationTime: 1700000000000,
          mine: mock.mine,
          messageId: _id,
          issueId: _id,
          agent: 'Scout',
          owner: 'Sam',
          asker: 'Bea',
          device: 'Mac',
          place: '#launch',
          prompt: '/new Review the brief',
          files: [],
          expiresAt: 1800000000000,
        }));
      case 'runLimits:releaseHolds':
        return { runs: [], cursor: null };
      case 'members:list':
        return [{ member: { _id: 'bot', name: 'Scout', kind: 'agent', agent: {}, _creationTime: 1 } }];
      default:
        return [];
    }
  },
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w' },
    projects: [],
    channels: [],
    me: { _id: 'me', role: 'owner', name: 'Sam' },
    perms: { agents: 'edit' },
  }),
  useShellActions: () => ({}),
}));
vi.mock('../src/shell/locality', () => ({ inDesktopWindow: () => false, useLocality: () => ({ local: false }) }));

const { Inbox } = await import('../src/inbox/Inbox');
const { Runs: AgentsPage } = await import('../src/agents/Runs');
const { SourceRequests } = await import('../src/agents/RunRequests');
const { RunLimitsDialog } = await import('../src/agents/DeviceRunLimits');

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mock.mine = false;
  mock.handoff = false;
  mock.decide.mockReset().mockResolvedValue(undefined);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function button(name: string, parent: ParentNode = document) {
  return [...parent.querySelectorAll('button')].find((b) => b.textContent === name)!;
}

test('the asker sees and can withdraw just the request on this issue', async () => {
  mock.mine = true;
  act(() => root.render(h(SourceRequests, { issueId: 'one' as Id<'issues'> })));
  expect(document.body.textContent).toContain('Waiting for Sam to send your request to Scout');
  expect(document.querySelectorAll('button')).toHaveLength(1);
  await act(async () => button('Withdraw').click());
  expect(mock.decide).toHaveBeenCalledWith({ requestId: 'one', decision: 'withdraw' });
});

test('Inbox stays occupied until the last hand-off leaves', async () => {
  const render = () => act(() => root.render(h(MemoryRouter, null, h(Inbox))));
  // What a person can see: the page keeps the words for an empty Inbox ready, and hidden.
  const text = () => {
    const seen = document.body.cloneNode(true) as HTMLElement;
    seen.querySelectorAll('[hidden]').forEach((el) => el.remove());
    return seen.textContent;
  };
  mock.mine = true;
  mock.handoff = true;
  render();
  // My own request waits on someone else.
  expect(text()).not.toContain('Review the brief');
  expect(text()).toContain('Check the proof');
  expect(text()).not.toContain('Nothing needs you');
  mock.handoff = false;
  render();
  expect(text()).toContain('Nothing needs you');
});

test('Agents gives each request a row and reviews it before sending or dismissing', async () => {
  await act(async () => root.render(h(MemoryRouter, null, h(AgentsPage))));
  const rows = document.querySelectorAll<HTMLElement>('[aria-label="Run requests"] [data-slot="list-row"]');
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain('Bea asked for a run of Scout');
  for (const action of ['Send', 'Dismiss']) {
    await act(async () => button(action, rows[0]).click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('/new Review the brief');
    expect(dialog.textContent).toContain('#launch');
    if (action === 'Send') expect(dialog.querySelector('textarea')).toBeNull();
    await act(async () => button(action, dialog).click());
    expect(mock.decide).toHaveBeenLastCalledWith({
      requestId: 'one',
      decision: action.toLowerCase(),
      ...(action === 'Send' && { level: 'chat' }),
    });
  }
});

test('the standing access warning is visible before allowing anyone', async () => {
  await act(async () =>
    root.render(
      h(RunLimitsDialog, {
        device: {
          keyId: 'key',
          label: 'Mac',
          access: { used: 0, limit: null },
          usage: [],
          settings: { allowed: [], dailyLimit: 20, overrides: [] },
        } as never,
        members: [{ member: { kind: 'human', name: 'Bea', _id: 'bea' } }] as never,
        onClose: vi.fn(),
      }),
    ),
  );
  const field = document.querySelector('fieldset')!;
  expect(field.textContent).toContain('without asking, using your Claude Code or Codex sign-in');
  expect(field.textContent).toContain('API key or a plan that permits sharing');
  expect(field.textContent).toContain('approve requests one at a time');
  expect(field.querySelector('[role=checkbox]')?.getAttribute('aria-checked')).toBe('false');
});
