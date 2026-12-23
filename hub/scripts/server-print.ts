// Draws the mark as a print for the pages the core writes itself (krnl-api/src/theme.rs). They run no script and load no file, so it
// is one small SVG made of dots, and the page's stylesheet gives it the theme's colours.
// Run it after changing a ridge in src/shell/mark.ts or the dots in src/print/app/still.ts. A test fails until you have.
//   npx tsx scripts/server-print.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeField } from '../src/print/app/field';
import { strips } from '../src/print/app/still';

export const file = new URL('../../krnl/crates/krnl-cloud/src/ui/print.svg', import.meta.url);

const SIZE = 640;
const CELL = 13;
/** Two dots this close in width share a line of the file. */
const WIDTH = 2;

type Dot = { x: number; y: number; r: number };
/** Stands in for the browser's own, and keeps the dots it is given. */
class Dots {
  dots: Dot[] = [];
  moveTo() {}
  arc(x: number, y: number, r: number) {
    this.dots.push({ x, y, r });
  }
}

export function drawPrint(): string {
  const layers: Dot[][] = [];
  const canvas = { fillStyle: '', fill: (layer: Dots) => void layers.push(layer.dots) };
  const colours = { bg: '#000000', deep: '#000000', ink: '#000000', hot: '#000000', figure: '#000000' };
  const before = globalThis.Path2D;
  globalThis.Path2D = Dots as unknown as typeof Path2D;
  try {
    const sheet = {
      width: SIZE,
      height: SIZE,
      center: [SIZE * 0.52, SIZE / 2] as const,
      zoom: 2.35,
      spread: 330,
      cell: CELL,
    };
    const work = strips(canvas as unknown as CanvasRenderingContext2D, colours, makeField('mark'), sheet, SIZE * 2);
    while (!work.next().done);
  } finally {
    globalThis.Path2D = before;
  }
  const figure = layers.pop()!;
  const third = (from: number, to: number) => layers.slice(from, to).flat();
  return [
    `<svg class="print" aria-hidden="true" viewBox="0 0 ${SIZE} ${SIZE}">`,
    group('low', third(0, 3), CELL),
    group('mid', third(3, 6), CELL),
    group('high', third(6, layers.length), CELL),
    group('figure', figure, CELL * 0.8),
    '</svg>',
  ].join('');
}

/** Dots stand on a grid, so counted in its steps every place is a small whole number. */
function group(name: string, dots: Dot[], cell: number): string {
  const step = cell / Math.SQRT2;
  const widths = new Map<number, Dot[]>();
  for (const dot of dots) {
    const width = Math.max(WIDTH, Math.round((2 * dot.r) / WIDTH) * WIDTH);
    widths.set(width, [...(widths.get(width) ?? []), dot]);
  }
  const lines = [...widths].map(([width, some]) => {
    let [px, py] = [0, 0];
    const path = some
      .map((dot) => [Math.round(dot.x / step), Math.round(dot.y / step)])
      .sort((a, b) => a[1] - b[1] || a[0] - b[0])
      .map(([x, y]) => {
        const to = `m${x - px} ${y - py}h0`;
        [px, py] = [x, y];
        return to;
      });
    return `<path stroke-width="${(width / step).toFixed(2)}" d="${path.join('')}"/>`;
  });
  return `<g class="${name}" transform="scale(${step.toFixed(3)})">${lines.join('')}</g>`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(file, drawPrint() + '\n');
