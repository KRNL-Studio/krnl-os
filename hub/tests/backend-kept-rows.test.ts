// A live change brings a whole list again. Every row in it was a new object, so a list could not tell which one had changed and drew
// them all. A row that says nothing new is now the very object it was.
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import { keep } from '../src/backend/keep';

type Issue = { issue: { _id: string; title: string; labels: string[] }; key: string };
const issue = (n: number): Issue => ({ issue: { _id: `k${n}`, title: `Issue ${n}`, labels: ['a'] }, key: `KRN-${n}` });
/** How many rows of `now` are the very objects they were in `before`, wherever they stood. */
const kept = (before: readonly unknown[], now: readonly unknown[]) => now.filter((row) => before.includes(row)).length;

let rows: Issue[];
let refuse = false;
async function open() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string) as { calls: { kind: string }[] };
    const deps = [{ topic: 'project', tables: ['issues'] }];
    return Response.json({
      results: calls.map(({ kind }) => {
        if (kind === 'query') return { status: 'success', value: { rows, canEdit: true }, deps };
        return refuse ? { status: 'error', errorMessage: 'Refused' } : { status: 'success', value: null, writes: deps };
      }),
    });
  });
  const client = new ConvexReactClient('');
  client.subscribe('issues:list', {}, () => {});
  await expect.poll(() => client.current('issues:list', {}).loaded).toBe(true);
  const shown = (): Issue[] => client.current('issues:list', {}).value.rows;
  /** The list as the server has it now, asked for again as after a live change. */
  const again = async (next: Issue[]) => {
    rows = next;
    client.refresh('issues:list', {});
    await expect.poll(shown).toEqual(next);
    return shown();
  };
  return { client, shown, again };
}

afterEach(() => {
  vi.restoreAllMocks();
  refuse = false;
});

test('only the rows that say something new are new', async () => {
  rows = Array.from({ length: 100 }, (_, n) => issue(n));
  const { client, shown, again } = await open();

  const first = shown();
  const edited = await again(
    rows.map((row, n) => (n === 40 ? { ...row, issue: { ...row.issue, title: 'Another title' } } : row)),
  );
  expect(kept(first, edited)).toBe(99);
  expect(edited[40].issue.labels).toBe(first[40].issue.labels);

  const added = await again([issue(100), ...rows]);
  expect(kept(edited, added)).toBe(100);

  const moved = await again([...rows.slice(1), rows[0]]);
  expect(kept(added, moved)).toBe(101);

  const fewer = await again(rows.filter((_, n) => n !== 7));
  expect(kept(moved, fewer)).toBe(100);
  await client.close();
});

test.each([false, true])(
  'a change shown at once gives way to the server, and leaves the other rows alone (refused: %s)',
  async (refused) => {
    rows = [issue(0), issue(1), issue(2)];
    refuse = refused;
    const { client, shown } = await open();
    const first = shown();
    const rename = (title: string) => (row: Issue) =>
      row.issue._id === 'k1' ? { ...row, issue: { ...row.issue, title } } : row;
    const written = client.mutation(
      'issues:update',
      {},
      {
        optimisticUpdate(store) {
          const list = store.getQuery('issues:list', {});
          store.setQuery('issues:list', {}, { ...list, rows: list.rows.map(rename('Mine')) });
        },
      },
    );
    expect(shown().map((row) => row.issue.title)).toEqual(['Issue 0', 'Mine', 'Issue 2']);
    if (!refused) rows = rows.map(rename('Mine, as saved'));
    await written.catch(() => {});
    await expect.poll(() => shown()[1].issue.title).toBe(refused ? 'Issue 1' : 'Mine, as saved');
    expect(kept(first, shown())).toBe(refused ? 3 : 2);
    await client.close();
  },
);

test('a message is told by its own id, and not by who wrote it', () => {
  const said = (n: number) => ({ author: { _id: 'm1', name: 'Ada' }, message: { _id: `j${n}`, body: `Message ${n}` } });
  const old = [said(3), said(2), said(1)];
  const now = keep(old, [said(4), said(3), said(2)]);
  expect(kept(old, now)).toBe(2);
  expect(now).toEqual([said(4), said(3), said(2)]);
});

test('a list of a fixed length keeps every row but the one that came in', () => {
  const notice = (n: number) => ({ _id: `n${n}`, title: `Notice ${n}`, from: { name: 'Ada' } });
  const old = [5, 4, 3, 2, 1].map(notice);
  const now = keep(old, [6, 5, 4, 3, 2].map(notice));
  expect(now).toEqual([6, 5, 4, 3, 2].map(notice));
  expect(kept(old, now)).toBe(4);
});

test('a row whose ids say something else keeps the parts that do not', () => {
  const row = (assignee: string) => ({ issue: { _id: 'k1', title: 'Issue 1' }, assignee: { _id: assignee } });
  const old = [row('m1')];
  const now = keep(old, [row('m2')]);
  expect(now).toEqual([row('m2')]);
  expect(now[0].issue).toBe(old[0].issue);
});

test('rows without an id are told by their place', () => {
  const day = (n: number, count = n) => ({ day: `Day ${n}`, count });
  const old = [1, 2, 3].map((n) => day(n));
  const edited = keep(old, [day(1), day(2, 20), day(3)]);
  expect(edited).toEqual([day(1), day(2, 20), day(3)]);
  expect(kept(old, edited)).toBe(2);

  const longer = keep(old, [day(1), day(2), day(3), day(4)]);
  expect(longer).toEqual([day(1), day(2), day(3), day(4)]);
  expect(kept(old, longer)).toBe(3);

  // One on top moves them all: what each says is right, and none is taken for another.
  const pushed = keep(old, [day(0), day(1), day(2), day(3)]);
  expect(pushed).toEqual([day(0), day(1), day(2), day(3)]);
  expect(kept(old, pushed)).toBe(0);

  const mixed = keep([{ _id: 'a' }, day(1)], [day(1), { _id: 'a' }]);
  expect(mixed).toEqual([day(1), { _id: 'a' }]);
});

test('what is not the same is never taken for it', () => {
  const day = new Date(0);
  for (const [old, next] of [
    [{ a: 1 }, { a: 1, b: undefined }],
    [
      { a: 1, b: undefined },
      { a: 1, c: undefined },
    ],
    [[1, 2], [1]],
    [[], {}],
    [{ a: null }, { a: {} }],
    [{ at: day }, { at: new Date(0) }],
    ['1', 1],
  ])
    expect(keep(old, next)).toBe(next);
});

test('rows that repeat an id all stay when a new one comes in above them', () => {
  const ran = (n: number, id: string) => ({ _id: id, n });
  const old = [ran(1, 'a'), ran(2, 'b'), ran(3, 'a'), ran(4, 'a')];
  const now = keep(old, [ran(0, 'c'), ran(1, 'a'), ran(2, 'b'), ran(3, 'a'), ran(4, 'a')]);
  expect(now.map((row) => row.n)).toEqual([0, 1, 2, 3, 4]);
  expect(kept(old, now)).toBe(4);

  // One more than there were: it says what the server says, whichever row it was told by.
  const more = keep(old, [ran(9, 'a'), ...[1, 3, 4, 5].map((n) => ran(n, 'a'))]);
  expect(more.map((row) => row.n)).toEqual([9, 1, 3, 4, 5]);
});

test('two rows with one id each keep what they say', () => {
  const old = [
    { _id: 'a', n: 1 },
    { _id: 'a', n: 2 },
  ];
  expect(
    keep(old, [
      { _id: 'a', n: 2 },
      { _id: 'a', n: 1 },
    ]),
  ).toEqual([
    { _id: 'a', n: 2 },
    { _id: 'a', n: 1 },
  ]);
  expect(
    keep(old, [
      { _id: 'a', n: 1 },
      { _id: 'a', n: 2 },
    ]),
  ).toBe(old);
});
