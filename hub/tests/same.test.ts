import { expect, test } from 'vitest';
import { same } from '../src/lib/same';

test('two answers that say the same are the same, whatever their order of keys', () => {
  const row = { issue: { _id: 'i1', labels: ['seo', 'web'], due: undefined }, who: null, n: 0 };
  expect(same(row, JSON.parse(JSON.stringify(row)))).toBe(false); // JSON leaves `due` out.
  expect(same(row, structuredClone(row))).toBe(true);
  expect(same({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
});

test.each([
  [{ a: 1 }, { a: 2 }],
  [{ a: 1 }, { a: 1, b: undefined }],
  [{ a: undefined }, { b: undefined }],
  [
    ['a', 'b'],
    ['b', 'a'],
  ],
  [['a'], ['a', 'b']],
  [[], {}],
  [{}, []],
  [null, {}],
  [{ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 3 }] } }],
])('%j is not %j', (a, b) => {
  expect(same(a, b)).toBe(false);
});

test('what is not plain data is the same one, or it is not the same', () => {
  const run = () => 1;
  const held = new Map([['a', 1]]);
  expect(same({ run, held }, { run, held })).toBe(true);
  expect(same({ run }, { run: () => 1 })).toBe(false);
  expect(same({ held }, { held: new Map([['a', 1]]) })).toBe(false);
  expect(same(new Date(1), new Date(1))).toBe(false);
});
