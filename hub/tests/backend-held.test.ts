// What a page holds of the answers it has read, in bytes. A large workspace's lists and pages are kept for half an hour after they are left,
// so a day's work in one held each of them as objects, and again as text.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { answerOf } from '../src/backend/answer';
import { ConvexReactClient } from '../src/backend/client';
import { markdownToBlocks } from './core';

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
const MB = 1_000_000;
/** What is held now that nothing else is kept alive, in bytes. */
async function held() {
  await new Promise((done) => setImmediate(done));
  // The engine keeps the last text a pattern was tried on.
  /x/.exec('x');
  collect();
  return process.memoryUsage().heapUsed;
}

let answers: Record<string, () => unknown>;
function open() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string) as { calls: { path: string }[] };
    return Response.json({ results: calls.map(({ path }) => ({ status: 'success', value: answers[path](), deps: [] })) });
  });
  return new ConvexReactClient('');
}
/** Opens a page that shows `name`. */
async function show(client: ConvexReactClient, name: string) {
  const leave = client.subscribe(name, {}, () => {});
  await expect.poll(() => client.current(name, {}).loaded).toBe(true);
  return leave;
}
afterEach(() => vi.restoreAllMocks());

/** Bytes held once `name` has been read. */
async function weigh(name: string) {
  const client = open();
  await show(client, 'small');
  const before = await held();
  await show(client, name);
  vi.mocked(fetch).mockClear();
  const after = await held();
  await client.close();
  return after - before;
}

test('an answer is held once, not as text as well', async () => {
  answers = { small: () => null, text: () => ({ content: 'a word '.repeat(1_000_000) }) };
  expect(await weigh('text')).toBeLessThan(9 * MB);
});

test('the rows of a list share the words they all have', async () => {
  const project = 'k17'.repeat(1_000);
  answers = { small: () => null, list: () => Array.from({ length: 4_000 }, (_, n) => ({ _id: `k${n}`, project })) };
  expect(await weigh('list')).toBeLessThan(2 * MB);
});

test("a page's facts are held without its text, with its first picture", async () => {
  const pictures = markdownToBlocks('![Map](atlas://file/f1)\n\n![Two](atlas://file/f2)');
  const page = (n: number) => {
    const words = 'a word '.repeat(n);
    const doc = { _id: 'j1', title: 'Long page', markdown: words, blocks: [{ words }, ...pictures], searchTail: words };
    return { doc, canEdit: true };
  };
  answers = { small: () => null, 'docs:get': () => page(500_000) };
  expect(await weigh('docs:get')).toBeLessThan(1 * MB);
  expect(answerOf('docs:get', page(1)).value).toEqual({ doc: { _id: 'j1', title: 'Long page', cover: 'atlas://file/f1' }, canEdit: true });
  // One in a list, or beside words, is inside another block. One whose file has yet to be chosen has no address.
  const inside = [{ type: 'image', props: { url: '' } }, { type: 'bulletListItem', children: pictures }];
  expect(answerOf('docs:get', { doc: { blocks: inside } }).value).toEqual({ doc: { cover: 'atlas://file/f1' } });
  const none = markdownToBlocks('No picture, only `![words](atlas://file/f3)`');
  expect(answerOf('docs:get', { doc: { _id: 'j2', blocks: none } }).value).toEqual({ doc: { _id: 'j2' } });
  expect(answerOf('docs:get', null).value).toBe(null);
  // A newer core leaves the text out itself, and names the picture.
  const lean = { doc: { _id: 'j3', cover: 'atlas://file/f4' }, canEdit: true };
  expect(answerOf('docs:get', structuredClone(lean)).value).toEqual(lean);
});

test('numbers and bytes JSON has no word for come out as they were', () => {
  const { value, links } = answerOf('x', { a: { $integer: 'AQAAAAAAAAA=' }, b: [{ $float: 'AAAAAAAA8H8=' }], c: null, d: false });
  expect(value).toEqual({ a: 1n, b: [Infinity], c: null, d: false });
  expect(links).toBe(false);
  expect(answerOf('x', [{ body: 'See /api/storage/f1' }]).links).toBe(true);
});
