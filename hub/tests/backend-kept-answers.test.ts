// What is kept of the pages somebody has left. An answer nobody shows is kept as text, which takes a small part of the room that its
// thousands of parts did in the Mac's web view, and the text of all of them together has a limit. Its topics are left too: each was a
// channel here and in the core.
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient, eitherSignal } from '../src/backend/client';

const MB = 1024 * 1024;
type Call = { kind: string; path: string; have?: string };
let answers: Record<string, unknown>;
/** The core's mark of each answer. */
let marks: Record<string, string>;
let asked: Call[];
/** Holds a change back until the test lets the core answer it. */
let saved: Promise<void>;
let client: ConvexReactClient;

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  marks = {};
  saved = Promise.resolve();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string) as { calls: Call[] };
    asked.push(...calls);
    if (calls.some((c) => c.kind === 'mutation')) await saved;
    return Response.json({
      results: calls.map(({ path, have }) => {
        const deps = [{ topic: path, tables: ['docs'] }];
        return have && have === marks[path] ? { status: 'success', same: true, mark: have, deps } : { status: 'success', value: answers[path], mark: marks[path], deps };
      }),
    });
  });
  client = new ConvexReactClient('');
});
afterEach(async () => {
  await client.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const live = () => [...client['entries'].values()].map((e) => e.name);
const kept = () => [...client['kept'].keys()].map((key) => key.split('|')[0]);
/** The bytes of text held, counted one by one. */
const bytes = () => [...client['kept'].values()].reduce((sum, { text }) => sum + text.length, 0);
const show = (name: string, onChange = () => {}) => client.subscribe(name, {}, onChange);
async function visit(name: string) {
  const leave = show(name);
  await vi.advanceTimersByTimeAsync(1);
  leave();
}

test('an answer nobody shows is kept as text alone, and is there at once when somebody comes back', async () => {
  answers = { page: { title: 'Runbook', blocks: [{ _id: 'a', text: 'First, naïve' }] } };
  marks = { page: 'one' };
  const join = vi.spyOn(client as any, 'join');
  const part = vi.spyOn(client as any, 'leave');
  const leave = show('page');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(live()).toEqual(['page']);
  expect(join.mock.calls).toEqual([['page']]);

  leave();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(live()).toEqual([]);
  expect(part.mock.calls).toEqual([['page']]);
  expect(kept()).toEqual(['page']);
  expect(bytes()).toBe(new TextEncoder().encode(JSON.stringify(['one', answers.page])).length);

  const back = client.current('page', {});
  expect(back).toEqual({ value: answers.page, error: null, loaded: true });
  // The core says that it is still the same, so nothing is drawn again.
  const drawn = vi.fn();
  show('page', drawn);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked.map((c) => c.have)).toEqual(['', 'one']);
  expect(drawn).not.toHaveBeenCalled();
  expect(client.current('page', {}).value).toBe(back.value);
  expect(bytes()).toBe(0);
});

test('a change made meanwhile is there a moment after the page is', async () => {
  answers = { page: { title: 'Runbook' } };
  marks = { page: 'one' };
  await visit('page');
  await vi.advanceTimersByTimeAsync(60_000);
  answers = { page: { title: 'Runbook, second edition' } };
  marks = { page: 'two' };
  show('page');
  expect(client.current('page', {}).value).toEqual({ title: 'Runbook' });
  await vi.advanceTimersByTimeAsync(1);
  expect(client.current('page', {}).value).toEqual(answers.page);
});

test('a look at an answer nobody shows brings nothing back for good', async () => {
  answers = { page: { title: 'Runbook' } };
  await visit('page');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(client.current('page', {}).value).toEqual(answers.page);
  client.refresh('page', {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(live()).toEqual([]);
  expect(kept()).toEqual(['page']);
  expect(asked).toHaveLength(1);
});

test('one is let go of after half an hour, or before its links to files stop working', async () => {
  answers = { page: 'words', files: ['/api/storage/one'] };
  await visit('page');
  await visit('files');
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(client.current('files', {}).loaded).toBe(true);
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  expect(client.current('files', {}).loaded).toBe(false);
  expect(client.current('page', {}).loaded).toBe(true);
  // Looks at it along the way do not keep it for longer.
  await vi.advanceTimersByTimeAsync(21 * 60_000);
  expect(client.current('page', {}).loaded).toBe(false);
});

test('numbers that JSON cannot hold come back as they were', async () => {
  answers = { totals: { most: { $float: 'AAAAAAAA8H8=' } } };
  await visit('totals');
  expect(client.current('totals', {}).value).toEqual({ most: Infinity });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kept()).toEqual(['totals']);
  expect(client.current('totals', {}).value).toEqual({ most: Infinity });
});

test('the text kept has a limit, and what was seen longest ago goes first', async () => {
  answers = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`page ${i}`, 'x'.repeat(MB)]));
  for (const name of Object.keys(answers)) {
    await visit(name);
    await vi.advanceTimersByTimeAsync(15_000);
  }
  expect(bytes()).toBeLessThanOrEqual(8 * MB);
  expect(client['keptBytes']).toBe(bytes());
  expect(kept()).toEqual(['page 13', 'page 14', 'page 15', 'page 16', 'page 17', 'page 18', 'page 19']);
});

test('the page left last is kept, however large it is', async () => {
  answers = { 'small': 'x', 'very large': 'x'.repeat(9 * MB) };
  await visit('small');
  await visit('very large');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kept()).toEqual(['very large']);
  expect(client.current('very large', {}).value).toBe(answers['very large']);
});

test('a change that is still on its way shows once in a list that is come back to', async () => {
  answers = { list: ['first'], people: { a: 'Asha' }, 'issues:add': null };
  await visit('list');
  await visit('people');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(kept()).toEqual(['list', 'people']);
  let answer!: () => void;
  saved = new Promise((done) => (answer = done));
  const add = (words: string) =>
    client.mutation('issues:add', {}, {
      optimisticUpdate: (store) => {
        // It reads who made it from an answer nobody shows, and adds to every list there is.
        const { a } = store.getQuery('people', {});
        for (const q of store.getAllQueries('list')) store.setQuery('list', q.args, [...q.value, `${words} by ${a}`]);
      },
    });
  const done = [add('second'), add('third')];
  show('list');
  expect(client.current('list', {}).value).toEqual(['first', 'second by Asha', 'third by Asha']);
  answers.list = ['first', 'second by Asha', 'third by Asha'];
  answer();
  await vi.advanceTimersByTimeAsync(1);
  await Promise.all(done);
  expect(client.current('list', {}).value).toEqual(answers.list);
});

test('a request that is over leaves nothing on the signal that ends them all', async () => {
  answers = { page: 'x' };
  const show = client.subscribe('page', {}, () => {});
  for (let i = 0; i < 20; i++) {
    client.refresh('page', {});
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(asked.length).toBeGreaterThanOrEqual(20);
  expect(getEventListeners(client.signal, 'abort')).toHaveLength(0);
  show();
  const [one, all] = [new AbortController(), new AbortController()];
  const either = eitherSignal(one.signal, all.signal, null);
  all.abort('closed');
  expect(either.reason).toBe('closed');
});
