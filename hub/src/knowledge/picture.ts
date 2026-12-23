import type { CanvasShape, LibraryItem, PageShape, TableShape } from '../../shared/api';

/* The small picture of what is inside a page, table, canvas or app page. The core sends lengths and places, never the words
   (krnl-api's library/shape.rs). Here they become blocks, and the blocks become dots, or plain bars in a theme without art. */

/** A block of a picture, in a space 100 wide and `HIGH` high: where it is, how dark, and whether it is in the accent. */
export type Block = { x: number; y: number; w: number; h: number; full: number; hot?: true };

const WIDE = 100;
export const HIGH = 74;
/** The left edge of the words, and how far a full line goes. */
const LEFT = 9;
const LINE = 80;
/** Letters in a full line of text. */
const LETTERS = 52;
const STEP = 7.4;

/** A full line of real text never ends in quite the same place twice. */
const ragged = (n: number) => LINE - ((n * 7) % 5) * 2.4;

function page(name: number, shape: PageShape): Block[] {
  const out: Block[] = [{ x: LEFT, y: 8, w: Math.min(LINE, Math.max(12, name * 2.7)), h: 5.6, full: 0.95 }];
  let y = 19;
  const line = (letters: number, x: number, h: number, full: number) => {
    out.push({ x, y, w: Math.max(4, Math.min(ragged(out.length), (letters / LETTERS) * LINE) - (x - LEFT)), h, full });
    y += STEP;
  };
  const text = (letters: number, x: number, full: number, most: number) => {
    for (let left = letters, n = 0; left > 0 && n < most; left -= LETTERS, n++) line(left, x, 3.6, full);
  };
  for (const [kind, length] of shape) {
    if (y > HIGH - 6) break;
    if (kind === 'h') {
      y += 1.4;
      line(length * 1.4, LEFT, 4.4, 0.86);
    } else if (kind === 'l') {
      out.push({ x: LEFT, y: y + 0.4, w: 2.8, h: 2.8, full: 0.9 });
      text(length, LEFT + 6, 0.36, 2);
    } else if (kind === 'q') {
      out.push({ x: LEFT, y: y - 0.6, w: 1.8, h: STEP - 1.2, full: 0.9 });
      text(length, LEFT + 6, 0.36, 1);
    } else if (kind === 'c') {
      out.push({ x: LEFT, y: y - 1.6, w: LINE, h: STEP, full: 0.09 });
      text(length, LEFT + 4, 0.5, 1);
    } else if (kind === 'd') {
      out.push({ x: LEFT, y: y + 1, w: LINE, h: 1.2, full: 0.5 });
      y += STEP;
    } else if (kind === 'i') {
      out.push({ x: LEFT, y, w: LINE, h: 21, full: 0.24 });
      y += 25;
    } else if (kind === 't') {
      for (let row = 0; row < Math.min(3, length); row++, y += STEP)
        for (let col = 0; col < 3; col++) out.push({ x: LEFT + col * 28, y, w: 24, h: 4.8, full: row ? 0.14 : 0.42 });
    } else if (kind === 'e') {
      out.push({ x: LEFT, y, w: LINE, h: 12, full: 0.12 });
      y += 16;
    } else {
      text(length, LEFT, 0.34, 4);
    }
  }
  return out.filter((b) => b.y + b.h < HIGH - 4);
}

function table({ of, rows }: TableShape): Block[] {
  const at = (row: number) => 8 + row * 10;
  return Array.from({ length: 6 }, (_, row): Block[] => {
    const base = { y: at(row), h: 5.8 };
    const [name, next] = rows[row] ?? [0, 0];
    const label: Block[] = [{ ...base, x: 8, ...(name ? { w: Math.min(32, Math.max(5, name * 1.7)), full: 0.42 } : { w: 32, full: 0.05 }) }];
    const ground: Block = { ...base, x: 46, w: 46, full: 0.05 };
    if (of === 'words') return [...label, ground, ...(next ? [{ ...base, x: 46, w: Math.min(46, Math.max(5, next * 1.7)), full: 0.24 }] : [])];
    return [...label, ground, ...(next ? [{ ...base, x: 46, w: Math.max(2, 46 * next), full: 0.95, hot: true as const }] : [])];
  }).flat();
}

/** The cards as they lie, all of them made to fit. */
function canvas(cards: CanvasShape): Block[] {
  const ground: Block = { x: 0, y: 0, w: WIDE, h: HIGH, full: 0.035 };
  if (!cards.length) return [ground];
  const [left, top] = [Math.min(...cards.map((c) => c[0])), Math.min(...cards.map((c) => c[1]))];
  const [across, down] = [Math.max(...cards.map((c) => c[0] + c[2])) - left, Math.max(...cards.map((c) => c[1] + c[3])) - top];
  const fit = Math.min(82 / across, 58 / down, 0.12);
  const [x0, y0] = [(WIDE - across * fit) / 2, (HIGH - down * fit) / 2];
  const largest = cards.reduce((most, c) => (c[2] * c[3] > most[2] * most[3] ? c : most));
  return [
    ground,
    ...cards.map((c): Block => {
      const [x, y, w, h, words] = c;
      const at = { x: x0 + (x - left) * fit, y: y0 + (y - top) * fit, w: Math.max(1, w * fit), h: Math.max(1, h * fit) };
      return c === largest ? { ...at, full: 0.92, hot: true } : { ...at, full: words ? 0.52 : 0.2 };
    }),
  ];
}

function app(kinds: readonly string[]): Block[] {
  const out: Block[] = [];
  let y = 8;
  let tile = 0;
  for (const kind of kinds) {
    if (y > HIGH - 14) break;
    if (kind === 'kpi_card' || kind === 'action_button') {
      const h = kind === 'kpi_card' ? 13 : 6;
      out.push({ x: LEFT + tile * 28, y, w: 24, h, full: 0.95, hot: true });
      if (++tile === 3) {
        tile = 0;
        y += h + 5;
      }
      continue;
    }
    if (tile) {
      tile = 0;
      y += 18;
    }
    if (kind === 'chart_block')
      // The bars say "a chart". They are not its numbers, so none of them is in the accent.
      for (let i = 0; i < 9; i++) out.push({ x: LEFT + i * 9.2, y: y + ((i * 5) % 7) * 2, w: 6, h: 22 - ((i * 5) % 7) * 2, full: 0.6 });
    else if (kind === 'board_view')
      for (let i = 0; i < 3; i++) out.push({ x: LEFT + i * 28, y, w: 24, h: 22 - i * 5, full: 0.3 });
    else if (kind === 'calendar_view')
      for (let i = 0; i < 14; i++) out.push({ x: LEFT + (i % 7) * 11.8, y: y + Math.floor(i / 7) * 11, w: 9, h: 8, full: 0.22 });
    else if (kind === 'data_table')
      for (let i = 0; i < 3; i++) out.push({ x: LEFT, y: y + i * 8, w: LINE, h: 4.8, full: i ? 0.16 : 0.42 });
    else out.push({ x: LEFT, y, w: LINE, h: 22, full: 0.14 });
    y += 28;
  }
  return out.filter((b) => b.y + b.h < HIGH - 3);
}

/** Nothing is drawn outside the frame, whatever the row says: a block a mile wide would take the machine a mile of dots. */
const within = (blocks: Block[]) =>
  blocks.flatMap((b) => {
    const [x, y] = [Math.max(0, b.x), Math.max(0, b.y)];
    const [w, h] = [Math.min(WIDE, b.x + b.w) - x, Math.min(HIGH, b.y + b.h) - y];
    return w > 0 && h > 0 ? [{ ...b, x, y, w, h }] : [];
  });

/** What a picture of this row shows, or nothing for a file, which has no lines to draw. */
export function blocksOf(item: LibraryItem): Block[] | undefined {
  const blocks = drawing(item);
  return blocks && within(blocks);
}

function drawing(item: LibraryItem): Block[] | undefined {
  switch (item.kind) {
    case 'page':
      return page(item.title.length, item.shape ?? []);
    case 'table':
      return table(item.shape ?? { of: 'words', rows: [] });
    case 'canvas':
      return canvas(item.shape ?? []);
    case 'app':
      return app(item.shape ?? []);
    case 'file':
      return undefined;
  }
}

/** Large sentences as they read from a distance, as in About me and the decisions: each as long and as dark as it is. */
export const sentences = (lines: { letters: number; full: number; hot?: boolean }[]): Block[] =>
  within(
    lines.map(({ letters, full, hot }, i) => ({ x: LEFT, y: 11 + i * 14.4, w: Math.min(LINE, Math.max(10, letters * 1.9)), h: 7, full, ...(hot && { hot: true as const }) })),
  );

/** Room between two dots of a row, in the picture's own units. */
const CELL = 1.9;

/** Draws the blocks across the whole canvas. With `plain` they are bars, and otherwise dots on a grid turned by 45 degrees. */
export function paint(g: CanvasRenderingContext2D, blocks: readonly Block[], { ink, act }: { ink: string; act: string }, plain: boolean) {
  const { width, height } = g.canvas;
  g.clearRect(0, 0, width, height);
  g.setTransform(width / WIDE, 0, 0, height / HIGH, 0, 0);
  if (plain) {
    for (const { x, y, w, h, full, hot } of blocks) {
      g.globalAlpha = Math.min(1, 0.06 + full * 0.9);
      g.fillStyle = hot ? act : ink;
      g.beginPath();
      g.roundRect(x, y, w, h, Math.min(w, h, 3) / 2);
      g.fill();
    }
    g.globalAlpha = 1;
    return;
  }
  const dots = [new Path2D(), new Path2D()];
  const step = CELL / 2;
  for (const { x, y, w, h, full, hot } of blocks) {
    const path = dots[hot ? 1 : 0];
    const r = CELL * 0.52 * Math.sqrt(full);
    for (let row = Math.ceil(y / step); row * step < y + h; row++) {
      const shift = row % 2 ? step : 0;
      for (let col = Math.ceil((x - shift) / CELL); col * CELL + shift < x + w; col++) {
        const [cx, cy] = [col * CELL + shift, row * step];
        path.moveTo(cx + r, cy);
        path.arc(cx, cy, r, 0, 7);
      }
    }
  }
  g.fillStyle = ink;
  g.fill(dots[0]);
  g.fillStyle = act;
  g.fill(dots[1]);
}
