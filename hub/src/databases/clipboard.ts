import Papa from 'papaparse';
import {
  automatic,
  displayValue,
  parseCell,
  type DatabaseRow,
  type Property,
  type Values,
} from '../../shared/databases';
export type Coordinate = { row: number; column: number };
export function bounds(a: Coordinate, b: Coordinate) {
  return {
    top: Math.min(a.row, b.row),
    bottom: Math.max(a.row, b.row),
    left: Math.min(a.column, b.column),
    right: Math.max(a.column, b.column),
  };
}
export function copyRange(rows: (DatabaseRow | undefined)[], properties: Property[], a: Coordinate, b: Coordinate) {
  const selection = bounds(a, b);
  const cells: string[][] = [];
  for (let r = selection.top; r <= selection.bottom; r++)
    cells.push(
      properties.slice(selection.left, selection.right + 1).map((p) => displayValue(rows[r]?.values[p.id], p)),
    );
  return Papa.unparse(cells, { delimiter: '\t', newline: '\n', escapeFormulae: true });
}
export function pasteRange(text: string, properties: Property[], column: number): Values[] {
  const parsed = Papa.parse<string[]>(text, { delimiter: '\t', skipEmptyLines: 'greedy' });
  if (parsed.errors.length) throw new Error('Could not read the pasted range');
  return parsed.data.map((row) =>
    Object.fromEntries(
      row.flatMap((text, i) => {
        const p = properties[column + i];
        return p && !automatic(p.type) ? [[p.id, parseCell(text, p)]] : [];
      }),
    ),
  );
}
