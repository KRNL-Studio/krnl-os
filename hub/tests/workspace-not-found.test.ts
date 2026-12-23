// @vitest-environment happy-dom
// A link to a workspace that is not there is Not found (docs/design/kernel-ui-spec.md 3.18, principle 8). It used to
// jump to the start, which opened another workspace's Inbox, so a mistyped or old link looked like it worked.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { toast } from 'sonner';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

let answer: unknown = undefined;
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>, args: unknown) =>
    args !== 'skip' && getFunctionName(ref) === 'workspaces:get' ? answer : undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: true, retry: () => {} }),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn(), user: null }) }));

const { Shell } = await import('../src/shell/Shell');
const { leaving } = await import('../src/shell/leaving');
const { isIdOf } = await import('../src/lib/ids');
const { ThemeProvider } = await import('../src/lib/theme');

// A workspace's id (table 10017 in both backends) that no workspace has.
const ID = 'm570pc2nfafw9t8e6dc7v8p7xg8kc000';
// The shape of an id, but of another table (boards): both backends refuse it with a plain "Server Error".
const OTHER_TABLE = 'jd7a4b8c9e2f3g5h6k7m8n9p0q1r2s3t';
const LOST = 'This workspace does not exist, or it is not shared with you';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  answer = undefined;
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  toast.dismiss();
  leaving.clear();
});

const app = (path: string) =>
  h(
    ThemeProvider,
    null,
    h(
      MemoryRouter,
      { initialEntries: [path] },
      h(Routes, null, h(Route, { path: '/', element: h('p', null, 'Start') }), h(Route, { path: '/w/:workspaceId', element: h(Shell) })),
    ),
  );

test('the ids are what they say', () => {
  expect(isIdOf(ID, 'workspaces')).toBe(true);
  expect(OTHER_TABLE).toMatch(/^[0-9a-hjkmnp-tv-z]{32}$/);
  expect(isIdOf(OTHER_TABLE, 'workspaces')).toBe(false);
});

test('an unknown workspace is Not found, and stays on its link', async () => {
  answer = null;
  await act(async () => root.render(app(`/w/${ID}`)));
  expect(host.textContent).toContain(LOST);
  expect(host.textContent).not.toContain('Start');
});

test('a link with no workspace id is Not found too, with no call', async () => {
  // Were the backend asked, its error would show "This page could not load".
  answer = new Error('Server Error');
  for (const id of ['not-an-id', OTHER_TABLE]) {
    await act(async () => root.render(app(`/w/${id}`)));
    expect(host.textContent, id).toContain(LOST);
  }
});

test.each([
  ['a workspace that goes while open sends you back to the start, and says so', false],
  ['one you leave yourself says nothing more', true],
])('%s', async (_, left) => {
  if (left) leaving.add(ID);
  answer = {
    workspace: { _id: ID, name: 'Northwind', color: '#888888' },
    me: { _id: 'm1', role: 'owner', name: 'Maya Chen' },
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
    projects: [],
    channels: [],
    folders: [],
  };
  await act(async () => root.render(app(`/w/${ID}`)));
  expect(host.textContent).not.toContain(LOST);
  answer = null;
  await act(async () => root.render(app(`/w/${ID}`)));
  expect(host.textContent).toContain('Start');
  expect(host.textContent).not.toContain(LOST);
  expect(toast.getToasts().map((t) => 'title' in t && t.title)).toEqual(left ? [] : ['You no longer have access to Northwind']);
});
