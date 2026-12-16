import Papa from 'papaparse';
import {
  automatic,
  displayValue,
  parseCell,
  type CellValue,
  type DatabaseRow,
  type Property,
  type Values,
} from '../../shared/databases';

export type Coordinate = { row: number; column: number; id?: string };

export function bounds(a: Coordinate, b: Coordinate) {
  return {
    top: Math.min(a.row, b.row),
    bottom: Math.max(a.row, b.row),
    left: Math.min(a.column, b.column),
    right: Math.max(a.column, b.column),
  };
}

/**
 * A copied cell keeps its typed value, so pasting inside Atlas never has to re-read labels.
 * Option and relation labels travel with it, so a paste into another database still resolves.
 */
type CopiedCell = {
  type: Property['type'];
  value: CellValue | undefined;
  labels: string[];
  relationDatabase?: string;
  /** What the cell showed, in its own property's format: "29%", not 0.29. A paste into another type reads this. */
  text?: string;
};
type Copied = { text: string; rows: CopiedCell[][] };

/** The last range copied in this tab. Pasting the same text back uses the typed cells. */
let lastCopy: Copied | null = null;

const memberLabel = (value: unknown, members: { id: string; name: string }[]) =>
  members.find((m) => m.id === value)?.name ?? String(value);

function copiedCell(
  row: DatabaseRow | undefined,
  p: Property,
  members: { id: string; name: string }[],
  databaseId?: string,
): CopiedCell {
  const value = row?.values[p.id];
  if (['person', 'created_by', 'edited_by'].includes(p.type)) {
    const ids = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    return { type: p.type, value: ids, labels: ids.map((id) => memberLabel(id, members)) };
  }
  if (p.type === 'relation') {
    const links = row?.relations?.[p.id]?.rows ?? [];
    return {
      type: p.type,
      value: links.map((link) => link.id),
      labels: links.map((link) => link.title),
      relationDatabase: p.settings?.relation?.databaseId ?? databaseId,
    };
  }
  if (['select', 'status', 'multi_select'].includes(p.type)) {
    const ids = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    const options = p.settings?.options ?? [];
    return {
      type: p.type,
      value: p.type === 'multi_select' ? ids : (value ?? null),
      labels: ids.map((id) => options.find((o) => o.id === id)?.name ?? id),
    };
  }
  return { type: p.type, value: value ?? null, labels: [] };
}

/** Text for other apps: names for people, relations and options; commas stay inside each name. */
function plainText(cell: CopiedCell, p: Property): string {
  return cell.labels.length ? cell.labels.join(', ') : displayValue(cell.value, p);
}

/** Spreadsheets run text that starts like a formula; prefix those cells, but leave negative numbers alone. */
function spreadsheetSafe(text: string) {
  return /^[=+\-@\t\r]/.test(text) && !Number.isFinite(Number(text)) ? `'${text}` : text;
}

export function copyRange(
  rows: (DatabaseRow | undefined)[],
  properties: Property[],
  a: Coordinate,
  b: Coordinate,
  members: { id: string; name: string }[] = [],
  databaseId?: string,
) {
  const selection = bounds(a, b);
  const columns = properties.slice(selection.left, selection.right + 1);
  const copied: CopiedCell[][] = [];
  for (let r = selection.top; r <= selection.bottom; r++)
    copied.push(
      columns.map((p) => {
        const cell = copiedCell(rows[r], p, members, databaseId);
        return { ...cell, text: plainText(cell, p) };
      }),
    );
  const text = Papa.unparse(
    copied.map((cells) => cells.map((cell) => spreadsheetSafe(cell.text ?? ''))),
    { delimiter: '\t', newline: '\n', quotes: false },
  );
  lastCopy = { text, rows: copied };
  return text;
}

/** Option ids are per property: keep them only when the target has the same options, else match by name. */
function fromCopy(cell: CopiedCell, target: Property, databaseId?: string): CellValue {
  if (cell.type !== target.type) {
    if (target.type === 'relation' && cell.labels.length) return cell.labels;
    // The text as the source showed it: read with the target's property, a percent or currency would lose its format.
    return parseCell(cell.text ?? plainText(cell, target), target);
  }
  if (['select', 'status', 'multi_select'].includes(target.type)) {
    const options = target.settings?.options ?? [];
    const ids = (Array.isArray(cell.value) ? cell.value : cell.value == null ? [] : [cell.value]) as string[];
    const resolved = ids.map((id, i) => {
      if (options.some((o) => o.id === id)) return id;
      const name = cell.labels[i]?.toLowerCase();
      return options.find((o) => o.name.toLowerCase() === name)?.id ?? id;
    });
    return target.type === 'multi_select' ? resolved : (resolved[0] ?? null);
  }
  if (target.type === 'relation') {
    const sameDatabase =
      !!cell.relationDatabase && cell.relationDatabase === (target.settings?.relation?.databaseId ?? databaseId);
    return sameDatabase || !cell.labels.length ? ((cell.value as string[] | null) ?? null) : cell.labels;
  }
  return cell.value ?? null;
}

/** Splits pasted text into rows of values. Blank lines and blank cells are kept, so later rows keep their position. */
export function pasteRange(
  text: string,
  properties: Property[],
  column: number,
  members: { id: string; name: string }[] = [],
  databaseId?: string,
): Values[] {
  const typed = lastCopy && lastCopy.text === text ? lastCopy.rows : null;
  if (typed) {
    return typed.map((cells) =>
      Object.fromEntries(
        cells.flatMap((cell, i) => {
          const p = properties[column + i];
          if (!p || automatic(p.type)) return [];
          return [[p.id, fromCopy(cell, p, databaseId)]];
        }),
      ),
    );
  }
  const parsed = Papa.parse<string[]>(text.replace(/\r\n?/g, '\n'), { delimiter: '\t', skipEmptyLines: false });
  if (parsed.errors.length) throw new Error('Could not read the pasted range');
  // A clipboard that ends with a newline has one empty trailing row; it is a terminator, not data.
  const last = parsed.data[parsed.data.length - 1];
  const lines = parsed.data.length > 1 && last?.length === 1 && last[0] === '' ? parsed.data.slice(0, -1) : parsed.data;
  return lines.map((row) =>
    Object.fromEntries(
      row.flatMap((text, i) => {
        const p = properties[column + i];
        if (!p || automatic(p.type)) return [];
        const value = parseCell(text, p);
        return [
          [
            p.id,
            p.type === 'person' && Array.isArray(value)
              ? value.map(
                  (name) =>
                    members.find((m) => m.id === name || m.name.toLowerCase() === name.toLowerCase())?.id ?? name,
                )
              : value,
          ],
        ];
      }),
    ),
  );
}
