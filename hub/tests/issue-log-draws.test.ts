// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// How many of an issue's comments are drawn when something changes. Every one was drawn again for each comment that came
// in: with 250 of them a slow machine stood still for half a second. This counts work, not time.
const held = vi.hoisted(() => ({ activity: [] as unknown[] }));
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useConvex: () => ({ homeId: 'home' }),
  usePaginatedQuery: () => ({ results: held.activity, status: 'Exhausted', loadMore: vi.fn() }),
}));
vi.mock('../src/issues/optimistic', () => ({
  isNew: () => false,
  useComment: () => vi.fn(),
  useMoveIssues: () => vi.fn(),
  useUpdateIssue: () => vi.fn(),
}));
vi.mock('../src/shell/workspace', async (original) => ({
  ...(await original<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w1' }, projects: [], me: { _id: 'me', role: 'member', name: 'Sam Lee' } }),
}));
vi.mock('../src/chat/Markdown', () => ({
  Markdown: ({ body }: { body: string }) => {
    drawn.push(body);
    return createElement('p', null, body);
  },
}));
const { Log } = await import('../src/issues/IssueBody');

const said = (n: number, more = {}) => ({
  entry: { _id: `c${n}`, _creationTime: 1_000_000 + n, issueId: 'i1', kind: 'comment', body: `Comment ${n}`, ...more },
  author: { _id: 'bea', name: 'Bea Lind', kind: 'human' },
  names: { bea: 'Bea Lind' },
});
const file = (activityId: string, name: string) => ({
  storageId: name,
  name,
  size: 1,
  contentType: 'text/plain',
  activityId,
  createdBy: 'bea',
});
/** An answer as the server sends it again: the same words, and none of the same objects. */
const again = <T>(value: T): T => JSON.parse(JSON.stringify(value));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

/** What the page draws for an answer that has just come in, newest first as the server gives it. */
async function comes(activity: unknown[], files: unknown[] = []) {
  held.activity = again(activity);
  drawn.length = 0;
  const data = again({ issue: { _id: 'i1', projectId: 'p1', _creationTime: 1 } });
  await act(async () => root.render(createElement(Log, { data, files: again(files), canComment: false } as never)));
  return [...drawn];
}

test('a comment is drawn once, and again only when it changes', async () => {
  const old = Array.from({ length: 30 }, (_, i) => said(30 - i));
  expect(await comes(old)).toHaveLength(30);
  expect(await comes(old)).toEqual([]);

  // One comes in, one gets a file, one is written again: each is drawn alone.
  const more = [said(31), ...old];
  expect(await comes(more)).toEqual(['Comment 31']);
  expect(await comes(more, [file('c4', 'plan.txt')])).toEqual(['Comment 4']);
  expect(host.textContent).toContain('plan.txt');
  more[10] = said(21, { body: 'Comment 21, put better' });
  expect(await comes(more, [file('c4', 'plan.txt')])).toEqual(['Comment 21, put better']);
  expect([...host.querySelectorAll('.issue-said')]).toHaveLength(31);
});
