// @vitest-environment happy-dom
// The knowledge page tools (WebMCP) stay registered while the person moves between pages. useNavigate gives a new
// function on every route change, and the tools used to be torn down and registered again each time: calls in
// flight failed, and a proposal under review could no longer be applied.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { KnowledgePageActions } from '../src/knowledge/webMcp';

const registered: KnowledgePageActions[] = [];
const stopped = vi.fn();
vi.mock('../src/knowledge/webMcp', () => ({
  registerKnowledgeWebMcp: (actions: KnowledgePageActions) => {
    registered.push(actions);
    return stopped;
  },
}));

const doc = { _id: 'd1', workspaceId: 'w1', title: 'Plan', archived: false };
const client = {
  query: vi.fn(async () => ({ doc, canEdit: true })),
  action: vi.fn(async (_fn: unknown, args: Record<string, unknown>) =>
    'markdown' in args ? null : { doc, markdown: '# Plan', revision: 3, baseVersion: 7 },
  ),
};
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => client,
}));

const { KnowledgeWebMcp } = await import('../src/knowledge/KnowledgeWebMcp');

const workspace = {
  workspace: { _id: 'w1', name: 'Verify' },
  me: { role: 'owner' },
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let go: (to: string) => void;

function Nav() {
  go = useNavigate();
  return null;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  registered.length = 0;
  stopped.mockClear();
  client.action.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w1/inbox'] },
        createElement(WorkspaceContext, { value: workspace }, createElement(Nav), createElement(KnowledgeWebMcp)),
      ),
    ),
  );
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('moving to another page keeps the tools registered', async () => {
  expect(registered).toHaveLength(1);
  await act(async () => go('/w/w1/issues'));
  await act(async () => go('/w/w1/docs'));
  expect(registered).toHaveLength(1);
  expect(stopped).not.toHaveBeenCalled();
});

test('the open tool goes to the page without tearing the tools down', async () => {
  await act(async () => {
    await registered[0].open('d1');
  });
  expect(registered).toHaveLength(1);
  expect(stopped).not.toHaveBeenCalled();
});

test('a proposal can still be applied after the person moves to another page', async () => {
  await act(async () => {
    await registered[0].proposeEdit('d1', '# Plan, revised');
  });
  const dialog = () => document.body.querySelector('[role="dialog"]');
  expect(dialog()?.textContent).toContain('Review proposed edit: Plan');
  await act(async () => go('/w/w1/issues'));
  const apply = [...document.body.querySelectorAll('button')].find((b) => b.textContent === 'Apply replacement')!;
  await act(async () => apply.click());
  expect(client.action).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ docId: 'd1', markdown: '# Plan, revised', expectedRevision: 3, baseVersion: 7 }),
  );
});
