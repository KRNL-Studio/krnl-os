// A refetch that brings back what is already shown must not hand components a new value: each new
// object re-renders every subscriber, and the workspace query alone re-renders the whole shell.
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function serve(answer: () => unknown) {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    return Response.json({
      results: calls.map(() => ({
        status: 'success',
        value: answer(),
        deps: [{ topic: 'project', tables: ['issues'] }],
      })),
    });
  });
  return fetch;
}

test('a refetch with the same answer keeps the value it already showed', async () => {
  let answer: unknown = { name: 'Atlas', members: [{ name: 'Rohan' }] };
  const fetch = serve(() => answer);
  const client = new ConvexReactClient('');
  const listener = vi.fn();
  client.subscribe('workspaces:get', {}, listener);
  await expect.poll(() => client.current('workspaces:get', {}).loaded).toBe(true);
  const first = client.current('workspaces:get', {}).value;
  expect(first).toEqual(answer);

  client.refresh('workspaces:get', {});
  await expect.poll(() => fetch.mock.calls.length).toBe(2);
  await client.query('barrier');
  expect(listener).toHaveBeenCalledTimes(1);
  expect(client.current('workspaces:get', {}).value).toBe(first);

  answer = { name: 'KRNL', members: [{ name: 'Rohan' }] };
  client.refresh('workspaces:get', {});
  await expect.poll(() => client.current('workspaces:get', {}).value).toEqual(answer);
  expect(client.current('workspaces:get', {}).value).not.toBe(first);
  client.close();
});

test('ten live writes in one window refresh a matching query once', async () => {
  vi.useFakeTimers();
  const fetch = serve(() => []);
  const client = new ConvexReactClient('');
  client.subscribe('issues:list', {}, vi.fn());
  await vi.advanceTimersByTimeAsync(1);
  fetch.mockClear();
  for (let i = 0; i < 10; i++) {
    client['changed']('project', ['issues']);
    await vi.advanceTimersByTimeAsync(4);
  }
  await vi.advanceTimersByTimeAsync(12);
  expect(fetch).toHaveBeenCalledTimes(1);
  client['changed']('project', ['issues']);
  await client.close();
  await vi.advanceTimersByTimeAsync(60);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('returning to a database shows the previous page while checking for changes', async () => {
  vi.useFakeTimers();
  let version = 1;
  serve(() => ({ version }));
  const client = new ConvexReactClient('');
  const query = client.watchQuery('databases:view', {});
  const stop = query.onUpdate(vi.fn());
  await vi.advanceTimersByTimeAsync(1);
  const first = query.localQueryResult();
  expect(first).toEqual({ version: 1 });
  stop();
  version++;
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  const leave = query.onUpdate(vi.fn());
  expect(query.localQueryResult()).toBe(first);
  await vi.advanceTimersByTimeAsync(1);
  expect(query.localQueryResult()).toEqual({ version: 2 });
  leave();
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(query.localQueryResult()).toEqual({ version: 2 });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(query.localQueryResult()).toBeUndefined();
  await client.close();
});

test('refusing one edit removes it even while a later edit to the same list is pending', async () => {
  const client = new ConvexReactClient('');
  client.prime('list', {}, [], { ref: 'list', args: {} });
  const second = Promise.withResolvers<Response>();
  const refusal = () => Response.json({ results: [{ status: 'error', errorMessage: 'Refused' }] });
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(refusal()).mockReturnValueOnce(second.promise);
  const edit = (id: string) =>
    client.mutation(
      'add',
      { id },
      {
        optimisticUpdate(store) {
          store.setQuery('list', {}, [...store.getQuery('list', {}), id]);
        },
      },
    );
  const first = edit('first');
  const last = edit('last');
  expect(client.current('list', {}).value).toEqual(['first', 'last']);
  await expect(first).rejects.toThrow('Refused');
  expect.soft(client.current('list', {}).value).toEqual(['last']);
  second.resolve(refusal());
  await expect(last).rejects.toThrow('Refused');
  expect(client.current('list', {}).value).toEqual([]);
  await client.close();
});
