/** Row geometry for the table canvas. One pass decides every row's height, so the virtualizer and the painter agree. */

export const ROW_HEIGHT = 52;
/** A row whose title wraps to two lines. */
export const TWO_LINE_ROW_HEIGHT = 60;
export const TITLE_LINE_HEIGHT = 20;
/** Room kept at the end of a title cell. The hover controls (Open and the row menu) sit over the text. */
export const TITLE_RESERVED = 12;
/** Indent per level of the subitem tree, plus the width of the expand control. */
export const TREE_INDENT = 20;
export const TREE_CONTROL_WIDTH = 24;
/** The row checkbox sits at the start of every title cell. */
export const CHECK_GUTTER = 30;
export const CHECK_SIZE = 16;
export const NAME_COLUMN_WIDTH = 240;
export const COLUMN_WIDTH = 160;
/** Option pills and relation chips inside a cell: Badge's height (h-5). */
export const PILL_HEIGHT = 20;

/** Where a title cell's hover controls sit, in pixels from the cell's left edge. */
export function titleControls(width: number, menu: boolean) {
  const menuBox = menu ? { left: width - 28, width: 22 } : null;
  const open = { left: (menuBox ? menuBox.left : width - 6) - 4 - 44, width: 44 };
  return { open, menu: menuBox };
}

/** What a click at `x` (from the title cell's left edge) means. */
export function titleHit(
  x: number,
  width: number,
  { menu, depth, tree }: { menu: boolean; depth: number; tree: boolean },
): 'check' | 'toggle' | 'open' | 'menu' | 'cell' {
  if (x < CHECK_GUTTER) return 'check';
  const toggleLeft = CHECK_GUTTER + depth * TREE_INDENT;
  if (tree && x >= toggleLeft && x < toggleLeft + TREE_CONTROL_WIDTH) return 'toggle';
  const controls = titleControls(width, menu);
  if (controls.menu && x >= controls.menu.left && x < controls.menu.left + controls.menu.width) return 'menu';
  if (x >= controls.open.left && x < controls.open.left + controls.open.width) return 'open';
  return 'cell';
}

/** Where the title text starts: after the checkbox, and after the tree control when the view has sub-items. */
export const titleIndent = (depth: number, tree: boolean) =>
  CHECK_GUTTER + (tree ? depth * TREE_INDENT + TREE_CONTROL_WIDTH : 0);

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

export type TitleSplit = (text: string, max: number) => string[];

/** `titleLines` for a grid. It keeps its answers: a page of rows is added to those there, and their titles are not measured again. */
export function titleSplitter(measure: TextMeasure): TitleSplit {
  const kept = new Map<string, { max: number; lines: string[] }>();
  return (text, max) => {
    const old = kept.get(text);
    if (old?.max === max) return old.lines;
    const lines = titleLines(text, max, measure);
    // Twice the rows a table holds.
    if (kept.size >= 2000) kept.clear();
    kept.set(text, { max, lines });
    return lines;
  };
}

/** Tops and heights for the rows in display order. `title` is null for a view without a title column. */
export function layoutRows(
  rows: readonly { title: string | null; indent: number }[],
  titleWidth: number,
  splitTitle: TitleSplit,
): RowLayout {
  const tops = new Array<number>(rows.length);
  const heights = new Array<number>(rows.length);
  const lines = new Array<string[] | undefined>(rows.length);
  let y = 0;
  rows.forEach((row, i) => {
    let height = ROW_HEIGHT;
    if (row.title !== null) {
      const split = splitTitle(row.title, Math.max(0, titleWidth - TITLE_RESERVED - row.indent));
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

/**
 * How tall the row canvas is: the scroller's height under the sticky header, less the totals row when there
 * is one, and never taller than the rows. The rows' own box sets how far the scroller goes, so the canvas can't
 * stretch it, and at the end of the scroll the canvas's lower edge is the last row's lower edge.
 */
export function canvasHeight(viewport: number, header: number, footer: number, total: number) {
  return Math.max(0, Math.min(viewport - header - footer, total));
}

/** The first and one-past-last row that overlap the band from `top` to `top + height`. */
export function rowBand(layout: RowLayout, top: number, height: number) {
  const first = rowAt(layout.tops, top);
  let last = first;
  while (last < layout.tops.length && layout.tops[last] < top + height) last++;
  return { first, last };
}

/** Refresh the accessible rows in batches. The painter uses the exact band on every scroll. */
export function rowWindow(layout: RowLayout, top: number, height: number) {
  const { first, last } = rowBand(layout, top, height);
  const start = Math.max(0, Math.floor(first / 8) * 8 - 2);
  const end = Math.min(layout.tops.length, Math.ceil(last / 8) * 8 + 2);
  return { start, end };
}

/** Shortcuts, dead keys and input method events must never overwrite a cell. */
export function replacementKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing'>) {
  return !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && Array.from(event.key).length === 1;
}
