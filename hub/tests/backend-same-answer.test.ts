// A refetch that brings back what is already shown must not hand components a new value: each new
// object re-renders every subscriber, and the workspace query alone re-renders the whole shell.
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';

afterEach(() => vi.restoreAllMocks());

function serve(answer: () => unknown) {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    return Response.json({ results: calls.map(() => ({ status: 'success', value: answer(), deps: [] })) });
  });
  return fetch;
}

test('a refetch with the same answer keeps the value it already showed', async () => {
  let answer: unknown = { name: 'Atlas', members: [{ name: 'Rohit' }] };
  const fetch = serve(() => answer);
  const client = new ConvexReactClient('');
  const listener = vi.fn();
  client.subscribe('workspaces:get', {}, listener);
  await expect.poll(() => client.current('workspaces:get', {}).loaded).toBe(true);
  const first = client.current('workspaces:get', {}).value;
  expect(first).toEqual(answer);

  client.refresh('workspaces:get', {});
  await expect.poll(() => fetch.mock.calls.length).toBe(2);
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
  expect(client.current('workspaces:get', {}).value).toBe(first);

  answer = { name: 'KRNL', members: [{ name: 'Rohit' }] };
  client.refresh('workspaces:get', {});
  await expect.poll(() => client.current('workspaces:get', {}).value).toEqual(answer);
  expect(client.current('workspaces:get', {}).value).not.toBe(first);
  client.close();
});
