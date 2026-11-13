import Papa from 'papaparse';
import { automatic, joinKnown, displayValue, parseCell, type CellValue, type Property, type Values } from './databases';

export function readCsv(text: string) {
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy' });
  const errors = parsed.errors.filter((error) => error.code !== 'UndetectableDelimiter');
  if (errors.length)
    throw new Error(`CSV${errors[0].row !== undefined ? ` row ${errors[0].row + 1}` : ''}: ${errors[0].message}`);
  // Exports escape a cell that starts like a formula with a leading apostrophe ('-5, '+91 …, '=SUM).
  // Reading takes it off again, so negative numbers and phone numbers come back as they were.
  const [head, ...records] = parsed.data.map((record) =>
    record.map((cell) => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell)),
  );
  if (!head?.length || head.length > 100 || records.length > 50_000)
    throw new Error('Use a header, at most 100 columns and 50,000 rows.');
  const names = new Set<string>();
  const headers = head.map((v, i) => {
    const base = v.trim() || `Column ${i + 1}`;
    let name = base;
    let n = 2;
    while (names.has(name.toLowerCase())) name = `${base} (${n++})`;
    names.add(name.toLowerCase());
    return name;
  });
  if (records.some((r) => r.length > headers.length)) throw new Error('A row has more cells than the header.');
  return { headers, records };
}
export function inferredProperty(name: string, cells: string[], id: string, title = false): Property {
  const values = cells.map((v) => v.trim()).filter(Boolean);
  const unique = [...new Set(values)];
  let type: Property['type'] = 'text';
  if (title) type = 'title';
  else if (values.length && values.every((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))) type = 'email';
  else if (values.length && values.every((v) => /^(true|false|yes|no)$/i.test(v))) type = 'checkbox';
  else if (values.length && values.every((v) => Number.isFinite(Number(v.replace(/[₹$,%\s]/g, ''))))) type = 'number';
  else if (values.length && values.every((v) => /^\d{4}-\d{2}-\d{2}(T.*)?$/.test(v) && Number.isFinite(Date.parse(v))))
    type = 'date';
  else if (values.length && values.every((v) => /^https?:\/\//.test(v))) type = 'url';
  else if (unique.length <= 20 && values.length >= 5 && unique.length <= values.length / 2) type = 'select';
  return {
    id,
    name,
    type,
    ...(type === 'select'
      ? {
          settings: {
            options: unique.map((name, i) => ({
              id: `o${i}`,
              name,
              color: ['#3b82f6', '#22c55e', '#a855f7', '#f59e0b'][i % 4],
            })),
          },
        }
      : {}),
  };
}
export function csvValues(
  record: string[],
  mapping: (Property | null)[],
  members: { id: string; name: string }[] = [],
): Values {
  const out: Values = {};
  for (const [i, property] of mapping.entries())
    if (property && !automatic(property.type)) {
      if (Object.prototype.hasOwnProperty.call(out, property.id)) throw new Error('Map each property to one column.');
      const value = parseCell(record[i] ?? '', property);
      // Exports write people by name. A name that matches no member is kept, and the write reports it.
      out[property.id] =
        property.type === 'person' && Array.isArray(value)
          ? value.map(
              (v) =>
                (
                  members.find((m) => m.id === v) ??
                  members.find(
                    (m) => typeof m.name === 'string' && m.name.length > 0 && m.name.toLowerCase() === v.toLowerCase(),
                  )
                )?.id ?? v,
            )
          : value;
    }
  return out;
}
export function csvOptions(property: Property, cells: string[]): Property {
  if (!['select', 'status', 'multi_select'].includes(property.type)) return { ...property, settings: undefined };
  const names = [
    ...new Set(
      cells
        // Options the property already has stay whole even when their names hold commas.
        .flatMap((v) =>
          property.type === 'multi_select'
            ? joinKnown(v.split(','), (name) => property.settings?.options?.some((o) => o.name === name) ?? false)
            : [v],
        )
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  if (names.length > 200) throw new Error('Use text for columns with more than 200 options.');
  return {
    ...property,
    settings: {
      options: names.map((name, i) => ({
        id: `o${i}`,
        name,
        color: '#3b82f6',
        ...(property.type === 'status' ? { group: 'todo' as const } : {}),
      })),
    },
  };
}

/** One exported CSV cell. People are written by name; relations are written by the caller, which has their titles. */
export function csvCell(value: CellValue | undefined, property: Property, members: { id: string; name: string }[]) {
  if (['person', 'created_by', 'edited_by'].includes(property.type))
    return (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
      .map((id) => members.find((m) => m.id === id)?.name ?? id)
      .join(', ');
  return displayValue(value, property);
}
