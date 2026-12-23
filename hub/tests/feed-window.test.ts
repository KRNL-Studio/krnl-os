// How the chat feed decides what to draw (src/chat/useFeedWindow.ts): only the rows near the screen, with empty space exactly as
// tall as the ones left out, so nothing the reader is looking at moves. The browser's side of it is in the verify journey
// `chat-feed`, on a real channel.
import { describe, expect, test } from 'vitest';
import { Heights, lookAt, partsOf, rangeOf } from '../src/chat/useFeedWindow';

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `m${from + i}`);
const all = (keys: string[], height: (i: number) => number) => {
  const heights = new Heights();
  keys.forEach((k, i) => heights.set(k, height(i)));
  return heights;
};

describe('how tall a row is', () => {
  test('one not drawn yet is taken to be the usual height, and keeps that guess until it is drawn', () => {
    const heights = new Heights();
    heights.set('a', 40);
    heights.set('b', 80);
    expect(heights.of('c')).toBe(60);
    heights.set('a', 400);
    // Changing the guess would move the page under the reader for a row they cannot see.
    expect(heights.of('c')).toBe(60);
    expect(heights.set('c', 60)).toBe(false);
    expect(heights.set('c', 90)).toBe(true);
    expect(heights.between(['a', 'b', 'c'], 1, 3)).toBe(170);
  });
});

describe('which rows are drawn', () => {
  test('a reader at the end sees new messages as they come', () => {
    const keys = rows(100);
    const view = { skip: 0, take: 20, end: 'm99' };
    expect(rangeOf(keys, view)).toEqual({ from: 80, to: 100 });
    expect(rangeOf(rows(103), view)).toEqual({ from: 80, to: 103 });
  });

  test('a reader further up keeps the same rows, whatever comes above or below', () => {
    const keys = rows(100);
    const view = { skip: 40, take: 20, end: 'm99' };
    const drawn = (list: string[]) => {
      const { from, to } = rangeOf(list, view);
      return [list[from], list[to - 1]];
    };
    expect(drawn(keys)).toEqual(['m40', 'm59']);
    // Three new messages at the end, and a page of older ones at the start.
    expect(drawn(rows(103))).toEqual(['m40', 'm59']);
    expect(drawn([...rows(50, 1000), ...keys])).toEqual(['m40', 'm59']);
  });

  test('the space left for the others is exactly as tall as they are, and a row being edited stays', () => {
    const keys = rows(60);
    const heights = all(keys, (i) => 30 + (i % 7) * 11);
    const total = heights.between(keys, 0, 60);
    const parts = partsOf(keys, { from: 40, to: 50 }, ['m3', null, 'not here'], heights);
    expect(parts.filter((p) => typeof p === 'number')).toEqual([3, ...Array.from({ length: 10 }, (_, i) => 40 + i)]);
    const drawn = parts.reduce<number>((sum, p) => sum + (typeof p === 'number' ? heights.of(keys[p]) : p.gap), 0);
    expect(drawn).toBe(total);
    // Each space is keyed by the row after it, so the rows keep their own elements as the window moves.
    expect(new Set(parts.map((p) => (typeof p === 'number' ? keys[p] : p.key))).size).toBe(parts.length);
  });

  test('from where the box is scrolled to, the rows on the screen and the one being read', () => {
    const keys = rows(100);
    const heights = all(keys, () => 50);
    // 200 px up from the end, in a box 300 px tall, with 10 px under the last row.
    const at = lookAt(keys, heights, { distance: 200, height: 300, tail: 10 });
    const { from, to } = at.within(0);
    // The bottom of the screen is 200 px up: rows 0 to 3 from the end are under it.
    expect([keys[from], keys[to - 1]]).toEqual(['m90', 'm96']);
    expect(at.reading({ from: 80, to: 100 })).toEqual({ key: 'm90', below: 460 });
    const wide = at.within(150);
    expect(wide.from).toBeLessThan(from);
    expect(wide.to).toBe(100);
  });

  test('a scroll faster than the drawing holds a row that is there, not one that is still a guess', () => {
    const keys = rows(100);
    const heights = all(keys, () => 50);
    // The top of the screen is 460 px up, past the oldest row drawn: what is above that one is empty space.
    const at = lookAt(keys, heights, { distance: 200, height: 300, tail: 10 });
    expect(at.reading({ from: 93, to: 100 })).toEqual({ key: 'm93', below: 310 });
    // Thrown so far that nothing drawn is on the screen: the row that will be at its top.
    expect(at.reading({ from: 97, to: 100 })).toEqual({ key: 'm90', below: 460 });
  });

  test('2,000 rows or none, there is always an answer', () => {
    expect(rangeOf([], { skip: 0, take: 20, end: undefined })).toEqual({ from: 0, to: 0 });
    expect(partsOf([], { from: 0, to: 0 }, [null], new Heights())).toEqual([]);
    expect(lookAt([], new Heights(), { distance: 0, height: 500, tail: 0 }).reading({ from: 0, to: 0 })).toBeNull();
    const many = rows(2000);
    const { from, to } = lookAt(many, all(many, () => 60), { distance: 60_000, height: 800, tail: 0 }).within(400);
    expect(to - from).toBeLessThan(40);
  });
});
