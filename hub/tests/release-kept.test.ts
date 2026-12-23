// @vitest-environment happy-dom
// A release being written is still there after the page is left, and goes once it is saved or discarded.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const saved = {
  id: 'r1',
  title: 'Spring release',
  summary: '',
  body: 'Doors open.',
  version: '1',
  kind: 'improvement',
  audience: 'public',
  entryIds: [],
  state: 'draft',
  revision: 1,
  approvedRevision: null,
  createdAt: 1,
  updatedAt: 1,
};
const status = {
  linked: true,
  role: 'publisher',
  products: [{ productId: 'pr1', origin: '', name: 'Shop', slug: 'shop' }],
};
const command = vi.fn(async ({ command: name, args }: { command: string; args: object }) => ({
  ok: true,
  data:
    name === 'workspace.get'
      ? { releases: [saved], entries: [], destinations: [], deliveries: [], audiences: [], products: [{ id: 'pr1' }] }
      : { ...saved, ...args },
}));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>) => (getFunctionName(ref) === 'whatChanged:status' ? status : undefined),
  useMutation: () => async () => null,
  useAction: () => command,
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: true, retry: () => {} }),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn(), user: null }) }));

const { ReleaseDetail } = await import('../src/releases/ReleaseDetail');
const { answerConfirm, setConfirmHost } = await import('../src/lib/confirm');

const w = {
  workspace: { _id: 'w1', name: 'Northwind' },
  me: { _id: 'm1', role: 'owner', name: 'Maya' },
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  sessionStorage.clear();
  setConfirmHost(() => {});
  host = document.body.appendChild(document.createElement('div'));
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  setConfirmHost(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Opens the page as if for the first time. What was on screen before is gone. */
async function open(id: string) {
  root = createRoot(host);
  const page = h(Route, { path: '/w/w1/p/:projectId/releases/:releaseId', element: h(ReleaseDetail) });
  await act(async () =>
    root.render(
      h(
        WorkspaceContext.Provider,
        { value: w },
        h(MemoryRouter, { initialEntries: [`/w/w1/p/p1/releases/${id}`] }, h(Routes, null, page)),
      ),
    ),
  );
  await act(() => vi.advanceTimersByTimeAsync(1));
}
const leave = () => act(() => root.unmount());
const field = (id: string) => host.querySelector<HTMLTextAreaElement>(`#${id}`)!;
const type = (id: string, words: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(id), words);
    field(id).dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (name: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')]
      .find((el) => (el.getAttribute('aria-label') ?? el.textContent)!.trim() === name)!
      .click(),
  );

test.each(['r1', 'new'])('what is written in %s is still there after leaving', async (id) => {
  await open(id);
  await type('release-title', 'Doors at six');
  await type('release-summary', 'A line for the feed');
  await leave();
  await open(id);
  expect(field('release-title').value).toBe('Doors at six');
  expect(field('release-summary').value).toBe('A line for the feed');
  expect(host.textContent).toContain('Unsaved');
});

test('one draft is not shown in another release', async () => {
  await open('new');
  await type('release-title', 'Doors at six');
  await leave();
  await open('r1');
  expect(field('release-title').value).toBe('Spring release');
});

test('a saved release leaves nothing behind', async () => {
  await open('r1');
  await type('release-title', 'Doors at six');
  await press('Save');
  expect(command).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'release.update', args: expect.objectContaining({ title: 'Doors at six' }) }),
  );
  await leave();
  await open('r1');
  expect(field('release-title').value).toBe('Spring release');
});

test('discarding goes back to what was saved', async () => {
  await open('r1');
  await type('release-title', 'Doors at six');
  await press('More actions');
  await press('Discard changes…');
  await act(async () => answerConfirm(true));
  expect(field('release-title').value).toBe('Spring release');
  expect(host.textContent).not.toContain('Unsaved');
  await leave();
  await open('r1');
  expect(field('release-title').value).toBe('Spring release');
});
