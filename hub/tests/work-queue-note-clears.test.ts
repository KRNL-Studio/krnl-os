// @vitest-environment happy-dom
// Work queue: a review note goes with the review it was written for. After "Request changes" lands, the note box is
// empty again, so "Cancel job" cannot go with that unrelated note and the next review does not start pre-filled.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const server = vi.hoisted(() => ({ mutate: vi.fn() }));
const row = {
  key: 'SIT-4',
  blocked: false,
  owner: 'Agent',
  reviewer: 'Sam Lee',
  issue: {
    _id: 'i4',
    title: 'Fix the footer',
    workQueue: {
      state: 'in_review',
      revision: 2,
      attempts: 1,
      maxAttempts: 3,
      budgetMinutes: 60,
      dependsOn: [],
      claimedBy: 'agent1',
      reviewerId: 'me',
    },
  },
};
vi.mock('../src/backend/react', () => ({
  useMutation: () => server.mutate,
  useQuery: (_: unknown, args: { projectId?: string }) => (args?.projectId ? { rows: [row] } : []),
}));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1' }, me: { _id: 'me', kind: 'human' }, projects: [] }),
}));
vi.mock('../src/shell/PageHeader', async () => {
  const { createElement: h } = await import('react');
  const pass = ({ children }: { children?: unknown }) => h('div', null, children as never);
  return { PageBody: pass, PageSection: pass };
});

const { WorkQueue } = await import('../src/issues/WorkQueue');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  server.mutate.mockReset().mockResolvedValue(null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

test('the review note is empty once Request changes lands', async () => {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(WorkQueue, { projectId: 'p1' as never, issues: [], canEdit: true, base: '/issues' }),
      ),
    ),
  );
  const note = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Review note SIT-4"]')!;
  expect(note).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Tests are missing.');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(buttonNamed('Cancel job')?.disabled).toBe(false);

  await act(async () => buttonNamed('Request changes')!.click());
  expect(server.mutate).toHaveBeenCalledWith(expect.objectContaining({ accept: false, note: 'Tests are missing.' }));
  expect(note.value).toBe('');
  expect(buttonNamed('Cancel job')?.disabled).toBe(true);
});

test('a refused review keeps the note to send again', async () => {
  server.mutate.mockRejectedValue(new Error('no'));
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(WorkQueue, { projectId: 'p1' as never, issues: [], canEdit: true, base: '/issues' }),
      ),
    ),
  );
  const note = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Review note SIT-4"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Tests are missing.');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => buttonNamed('Request changes')!.click());
  expect(note.value).toBe('Tests are missing.');
});
