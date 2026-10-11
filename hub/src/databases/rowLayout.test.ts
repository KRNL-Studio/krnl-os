import { expect, test } from 'vitest';
import { ROW_HEIGHT, TWO_LINE_ROW_HEIGHT, layoutRows, rowAt, rowBand, titleLines } from './rowLayout';

/** A monospaced test font: each character is 7 pixels wide. */
const measure = (text: string) => text.length * 7;

test('a title that fits its cell stays whole on one line', () => {
  expect(titleLines('Short title', 200, measure)).toEqual(['Short title']);
});

test('a long title wraps at a word boundary, then ends the second line in an ellipsis', () => {
  expect(titleLines('Ship the new table grid for the whole team today', 140, measure)).toEqual([
    'Ship the new table',
    'grid for the whole…',
  ]);
});

test('a title with no spaces breaks inside the word', () => {
  expect(titleLines('abcdefghijklmnopqrstuvwxyz0123456789', 70, measure)).toEqual(['abcdefghij', 'klmnopqrs…']);
});

test('rows are as tall as their titles need, and tops stack in display order', () => {
  const rows = [
    { title: 'Short', indent: 24 },
    { title: 'Ship the new table grid for the whole team today', indent: 24 },
    { title: null, indent: 24 },
    { title: 'Short again', indent: 44 },
  ];
  const layout = layoutRows(rows, 200, measure);
  // The title gets 200 - 66 - indent pixels: 110 at indent 24, 90 at indent 44.
  expect(layout.heights).toEqual([ROW_HEIGHT, TWO_LINE_ROW_HEIGHT, ROW_HEIGHT, ROW_HEIGHT]);
  expect(layout.tops).toEqual([0, ROW_HEIGHT, ROW_HEIGHT + TWO_LINE_ROW_HEIGHT, 2 * ROW_HEIGHT + TWO_LINE_ROW_HEIGHT]);
  expect(layout.total).toBe(3 * ROW_HEIGHT + TWO_LINE_ROW_HEIGHT);
  expect(layout.lines[0]).toEqual(['Short']);
  expect(layout.lines[2]).toBeUndefined();
});

test('a row finds its index from a pixel offset, and the rows that overlap a band', () => {
  const layout = layoutRows(
    [
      { title: 'a', indent: 0 },
      { title: 'b', indent: 0 },
      { title: 'c', indent: 0 },
    ],
    400,
    measure,
  );
  expect(rowAt(layout.tops, -5)).toBe(0);
  expect(rowAt(layout.tops, 0)).toBe(0);
  expect(rowAt(layout.tops, ROW_HEIGHT - 1)).toBe(0);
  expect(rowAt(layout.tops, ROW_HEIGHT)).toBe(1);
  expect(rowAt(layout.tops, 10_000)).toBe(2);
  expect(rowBand(layout, 40, 30)).toEqual({ first: 0, last: 2 });
  expect(rowBand(layout, 2 * ROW_HEIGHT, 10)).toEqual({ first: 2, last: 3 });
  expect(rowAt([], 10)).toBe(0);
});
