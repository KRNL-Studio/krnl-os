import { expect, test } from 'vitest';
import {
  CHECK_GUTTER,
  ROW_HEIGHT,
  canvasHeight,
  TWO_LINE_ROW_HEIGHT,
  layoutRows,
  rowAt,
  rowBand,
  titleHit,
  titleIndent,
  titleLines,
} from './rowLayout';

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
  const layout = layoutRows(rows, 140, measure);
  // The title gets 140 - 12 - indent pixels: 104 at indent 24, 84 at indent 44.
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
  expect(rowBand(layout, 20, 30)).toEqual({ first: 0, last: 2 });
  expect(rowBand(layout, 2 * ROW_HEIGHT, 10)).toEqual({ first: 2, last: 3 });
  expect(rowAt([], 10)).toBe(0);
});

test('scrolled to the end, the canvas paints the last row whole, with a totals row and without one', () => {
  const layout = layoutRows(
    Array.from({ length: 40 }, () => ({ title: 'Row', indent: 24 })),
    400,
    measure,
  );
  const header = 34;
  const viewport = 500;
  for (const footer of [0, 37]) {
    const height = canvasHeight(viewport, header, footer, layout.total);
    // The scroller holds the header, the rows and the totals row; this is as far as it goes.
    const end = header + layout.total + footer - viewport;
    expect(rowBand(layout, end, height).last).toBe(40);
    expect(end + height).toBe(layout.total);
  }
});

test('a short table: the canvas is only as tall as its rows, so it never makes the scroller grow', () => {
  const layout = layoutRows([{ title: 'One', indent: 24 }], 400, measure);
  expect(canvasHeight(500, 34, 0, layout.total)).toBe(ROW_HEIGHT);
  expect(canvasHeight(500, 34, 37, layout.total)).toBe(ROW_HEIGHT);
  expect(canvasHeight(20, 34, 0, layout.total)).toBe(0);
});

test('a title cell starts with the checkbox, then the tree control only when the view has sub-items', () => {
  expect(titleIndent(0, false)).toBe(CHECK_GUTTER);
  expect(titleIndent(0, true)).toBe(CHECK_GUTTER + 24);
  expect(titleIndent(2, true)).toBe(CHECK_GUTTER + 40 + 24);
});

test('clicks in a title cell reach the checkbox, the tree control, Open and the row menu', () => {
  const at = (x: number, menu = true, depth = 0, tree = false) => titleHit(x, 240, { menu, depth, tree });
  expect(at(4)).toBe('check');
  expect(at(CHECK_GUTTER + 2)).toBe('cell');
  expect(at(CHECK_GUTTER + 2, true, 0, true)).toBe('toggle');
  expect(at(CHECK_GUTTER + 22, true, 1, true)).toBe('toggle');
  expect(at(120)).toBe('cell');
  // The menu is the last 28 pixels but 6; Open sits 4 pixels before it.
  expect(at(230)).toBe('menu');
  expect(at(200)).toBe('open');
  expect(at(220, false)).toBe('open');
  expect(at(236)).toBe('cell');
});
