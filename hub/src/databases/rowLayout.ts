/** Row geometry for the table canvas. One pass decides every row's height, so the virtualizer and the painter agree. */

export const ROW_HEIGHT = 44;
/** A row whose title wraps to two lines. */
export const TWO_LINE_ROW_HEIGHT = 58;
export const TITLE_LINE_HEIGHT = 18;
/** Room kept free at the end of a title cell for the hover controls (Open and the row menu). */
export const TITLE_RESERVED = 66;
/** Indent per level of the subitem tree, plus the width of the expand control. */
export const TREE_INDENT = 20;
export const TREE_CONTROL_WIDTH = 24;

export type TextMeasure = (text: string) => number;

export type RowLayout = {
  /** Top edge of each row, in grid pixels from the first row. */
  tops: number[];
  heights: number[];
  /** The title split into lines, for rows that have a title column. */
  lines: (string[] | undefined)[];
  total: number;
};

/** The longest prefix of `text` that fits in `max` pixels, optionally followed by an ellipsis. */
function fittingPrefix(text: string, max: number, measure: TextMeasure, ellipsis: boolean) {
  const suffix = ellipsis ? '…' : '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, middle) + suffix) <= max) lo = middle;
    else hi = middle - 1;
  }
  return text.slice(0, lo);
}

/**
 * A title on at most two lines. Text that fits on one line stays whole. Longer text breaks at a
 * word boundary near the end of the first line; a second line that still does not fit ends in an ellipsis.
 */
export function titleLines(text: string, max: number, measure: TextMeasure): string[] {
  if (measure(text) <= max) return [text];
  let first = fittingPrefix(text, max, measure, false);
  const space = first.lastIndexOf(' ');
  if (space > first.length / 2) first = first.slice(0, space);
  const rest = text.slice(first.length).trimStart();
  const second = measure(rest) <= max ? rest : `${fittingPrefix(rest, max, measure, true).trimEnd()}…`;
  return [first, second];
}

/** Tops and heights for the rows in display order. `title` is null for a view without a title column. */
export function layoutRows(
  rows: readonly { title: string | null; indent: number }[],
  titleWidth: number,
  measure: TextMeasure,
): RowLayout {
  const tops = new Array<number>(rows.length);
  const heights = new Array<number>(rows.length);
  const lines = new Array<string[] | undefined>(rows.length);
  let y = 0;
  rows.forEach((row, i) => {
    let height = ROW_HEIGHT;
    if (row.title !== null) {
      const split = titleLines(row.title, Math.max(0, titleWidth - TITLE_RESERVED - row.indent), measure);
      lines[i] = split;
      if (split.length > 1) height = TWO_LINE_ROW_HEIGHT;
    }
    tops[i] = y;
    heights[i] = height;
    y += height;
  });
  return { tops, heights, lines, total: y };
}

/** The index of the row that contains grid height `y`. Binary search over the tops. */
export function rowAt(tops: readonly number[], y: number) {
  let lo = 0;
  let hi = tops.length - 1;
  let found = 0;
  while (lo <= hi) {
    const middle = (lo + hi) >> 1;
    if (tops[middle] <= y) {
      found = middle;
      lo = middle + 1;
    } else hi = middle - 1;
  }
  return found;
}

/** The first and one-past-last row that overlap the band from `top` to `top + height`. */
export function rowBand(layout: RowLayout, top: number, height: number) {
  const first = rowAt(layout.tops, top);
  let last = first;
  while (last < layout.tops.length && layout.tops[last] < top + height) last++;
  return { first, last };
}
