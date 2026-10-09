import { automatic, type Property } from './databases';
import { inferredProperty, readCsv } from './databaseCsv';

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
