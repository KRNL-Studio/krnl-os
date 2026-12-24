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

/** A core that gives each answer a mark, and sends no answer to a window that sends that mark back. */
function marking(answer: () => unknown, mark: () => string) {
  const asked: Array<{ path: string; have?: string }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string) as { calls: typeof asked };
    asked.push(...calls);
    return Response.json({
      results: calls.map((c) => {
        const deps = [{ topic: `topic-${mark()}`, tables: ['issues'] }];
        if (c.have === undefined) return { status: 'success', value: answer(), deps };
        if (c.have === mark()) return { status: 'success', same: true, mark: mark(), deps };
        return { status: 'success', value: answer(), mark: mark(), deps };
      }),
    });
  });
  return asked;
}

test('an answer the core says is the same is kept, with what it listens to now', async () => {
  let answer: unknown = { name: 'Atlas' };
  let mark = 'one';
  const asked = marking(() => answer, () => mark);
  const client = new ConvexReactClient('');
  const listener = vi.fn();
  client.subscribe('workspaces:get', {}, listener);
  await expect.poll(() => client.current('workspaces:get', {}).loaded).toBe(true);
  const first = client.current('workspaces:get', {}).value;
  expect(first).toEqual({ name: 'Atlas' });

  client.refresh('workspaces:get', {});
  await expect.poll(() => asked.length).toBe(2);
  await client.query('barrier');
  expect(listener).toHaveBeenCalledTimes(1);
  expect(client.current('workspaces:get', {})).toEqual({ value: first, error: null, loaded: true });
  expect(client.current('workspaces:get', {}).value).toBe(first);

  answer = { name: 'KRNL' };
  mark = 'two';
  client.refresh('workspaces:get', {});
  await expect.poll(() => client.current('workspaces:get', {}).value).toEqual({ name: 'KRNL' });
  client.refresh('workspaces:get', {});
  await expect.poll(() => asked.filter((c) => c.path === 'workspaces:get').length).toBe(4);
  expect(asked.filter((c) => c.path === 'workspaces:get').map((c) => c.have)).toEqual(['', 'one', 'one', 'two']);
  // A question asked once is not kept, so its answer is always sent.
  expect(asked.find((c) => c.path === 'barrier')).not.toHaveProperty('have');
  client.close();
});

test('after a failed answer the whole one is asked for again', async () => {
  let fails = false;
  const asked: Array<string | undefined> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    for (const c of calls) asked.push(c.have);
    return Response.json({
      results: calls.map(() => (fails ? { status: 'error', errorMessage: 'No' } : { status: 'success', value: 'here', mark: 'one', deps: [] })),
    });
  });
  const client = new ConvexReactClient('');
  client.subscribe('docs:get', {}, vi.fn());
  await expect.poll(() => client.current('docs:get', {}).value).toBe('here');
  fails = true;
  client.refresh('docs:get', {});
  await expect.poll(() => client.current('docs:get', {}).error?.message).toBe('No');
  fails = false;
  client.refresh('docs:get', {});
  await expect.poll(() => client.current('docs:get', {}).error).toBe(null);
  expect(client.current('docs:get', {}).value).toBe('here');
  expect(asked).toEqual(['', 'one', '']);
  client.close();
});

test('a view changed row by row here is not taken for the answer the core gave', async () => {
  const row = (title: string) => ({ _id: 'row1', _creationTime: 1, position: 1, title, values: {} });
  let title = 'One';
  let held: PromiseWithResolvers<void> | null = null;
  const asked: Array<string | undefined> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    const results = calls.map((c: any) => {
      const deps = [{ topic: 'db', tables: ['databaseRows'] }];
      const value = { rows: [row(title)], cursor: null };
      if (c.path === 'databases:changedRows') return { status: 'success', value, deps };
      asked.push(c.have);
      return c.have === title
        ? { status: 'success', same: true, mark: title, deps }
        : { status: 'success', value, mark: title, deps };
    });
    if (calls.some((c: any) => c.path === 'databases:view')) await held?.promise;
    return Response.json({ results });
  });
  const client = new ConvexReactClient('');
  const args = { databaseId: 'db1', request: {} };
  const shown = () => client.current('databases:view', args).value?.rows[0].title;
  client.subscribe('databases:view', args, vi.fn());
  await expect.poll(shown).toBe('One');

  // One row changes, and only it is read. Then the change is taken back, and the whole view is asked for.
  title = 'Two';
  client['changed']('db', ['databaseRows', 'databaseRow:row1']);
  await expect.poll(shown).toBe('Two');
  title = 'One';
  client.refresh('databases:view', args);
  await expect.poll(shown).toBe('One');
  expect(asked).toEqual(['', '']);

  // The same, with the row read while the core compares the view.
  held = Promise.withResolvers<void>();
  client.refresh('databases:view', args);
  await expect.poll(() => asked.length).toBe(3);
  const entry = [...client['entries'].values()].find((e) => e.name === 'databases:view')!;
  title = 'Three';
  const { inflight } = entry;
  entry.inflight = null; // a row read that was already past its wait for this
  await client['patchDatabaseEntries']([entry], ['row1']);
  entry.inflight = inflight;
  expect(shown()).toBe('Three');
  held.resolve();
  held = null;
  await expect.poll(() => asked.length).toBe(4);
  await expect.poll(shown).toBe('Three');
  expect(asked.slice(2)).toEqual(['One', '']);
  client.close();
});
