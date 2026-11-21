import { automatic, type Property } from './databases';
import { inferredProperty, readCsv } from './databaseCsv';

export const IMPORT_HEADER_LIMIT = 200;

/** A label for import errors, bounded in UTF-16 units without splitting a character. */
export function importHeaderLabel(header: string) {
  let label = '';
  for (const char of header) {
    if (char === '\0') continue;
    if (label.length + char.length > IMPORT_HEADER_LIMIT) break;
    label += char;
  }
  return label;
}

export function importHeaderLabels(headers: string[], columns: (string | null)[]) {
  return headers.map((header, i) => columns[i] ? importHeaderLabel(header) : '');
}

/** CSV and public Sheets use the same editable mapping and inference. */
export function importMapping(csv: ReturnType<typeof readCsv>, properties: Property[], newId: () => string) {
  const title = properties.find((p) => p.type === 'title');
  if (!title) throw new Error('The database needs a title property.');
  const titleColumn = csv.headers.findIndex((h) => h.toLowerCase() === title.name.toLowerCase());
  return csv.headers.map((name, i) => {
    if (i === (titleColumn < 0 ? 0 : titleColumn)) return title;
    return (
      properties.find((p) => p.name.toLowerCase() === name.toLowerCase() && !automatic(p.type)) ??
      inferredProperty(
        name,
        csv.records.map((r) => r[i] ?? ''),
        newId(),
      )
    );
  });
}
