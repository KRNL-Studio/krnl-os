// @vitest-environment happy-dom
// usePaginatedQuery after its arguments change (a History filter after Show more): the list starts again from the
// first page. It used to reset its pages in an effect, so the render with the new arguments first subscribed every
// loaded page with the new arguments and the old pages' cursors: queries nobody needed, each fetched in full.
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexProvider, useMutation, usePaginatedQuery } from '../src/backend/react';

type Args = { project?: string; paginationOpts: { numItems: number; cursor: string | null } };
const subscribed: Args[] = [];
const answers = new Map<string, unknown>();
const fake = {
  subscribe: (_name: string, args: Args) => {
    subscribed.push(args);
    return () => {};
  },
  // One answer object per arguments, as the real client keeps one per query.
  current: (_name: string, args: Args) => {
    const key = JSON.stringify(args);
    if (!answers.has(key)) {
      const at = Number(args.paginationOpts.cursor ?? 0);
      answers.set(key, {
        value: { page: [{ _id: `${args.project}-${at}` }], isDone: false, continueCursor: String(at + 1) },
        error: null,
        loaded: true,
      });
    }
    return answers.get(key);
  },
};

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let more: (n: number) => void = () => {};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  subscribed.length = 0;
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function List({ project }: { project: string }) {
  const list = usePaginatedQuery('history:list' as never, { project } as never, { initialNumItems: 40 });
  useEffect(() => {
    more = list.loadMore;
  });
  return createElement('p', null, list.results.map((r: { _id: string }) => r._id).join(','));
}

const show = (project: string) =>
  act(() => root.render(createElement(ConvexProvider, { client: fake as never }, createElement(List, { project }))));

test('new arguments start from the first page, with no page asked for at an old cursor', async () => {
  await show('a');
  await act(() => more(60));
  await act(() => more(60));
  expect(host.textContent).toBe('a-0,a-1,a-2');

  subscribed.length = 0;
  await show('b');
  expect(host.textContent).toBe('b-0');
  const forB = subscribed.filter((a) => a.project === 'b');
  expect(forB.length).toBeGreaterThan(0);
  expect(forB.every((a) => a.paginationOpts.cursor === null)).toBe(true);
});

test.each(['results', 'mutation'] as const)('%s keeps its identity across unrelated renders', async (field) => {
  const renders: Record<typeof field, unknown>[] = [];
  const update = () => {};
  function Probe() {
    const { results } = usePaginatedQuery('history:list' as never, {} as never, { initialNumItems: 10 });
    const mutation = useMutation('issues:update' as never).withOptimisticUpdate(update);
    useEffect(() => {
      renders.push({ results, mutation });
    });
    return null;
  }
  const render = () =>
    act(() => root.render(createElement(ConvexProvider, { client: fake as never }, createElement(Probe))));
  await render();
  await render();
  expect(renders[1][field]).toBe(renders[0][field]);
});
