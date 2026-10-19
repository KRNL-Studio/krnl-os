// Every table that holds a stored file claims it. A table missing from MEDIA_TABLES would have its
// files deleted by the nightly sweep a day after upload, and could have them taken by a board.
import { expect, test } from 'vitest';
import schema from '../convex/schema';
import { MEDIA_TABLES } from '../convex/lib/media';

/** Whether a validator, at any depth, is an id of a stored file. */
function holdsFile(v: { type: string; tableName?: string; value?: unknown }): boolean {
  if (v.type === 'id') return v.tableName === '_storage';
  if (v.type === 'object') return Object.values(v.value as Record<string, { fieldType: never }>).some((f) => holdsFile(f.fieldType));
  if (v.type === 'array') return holdsFile(v.value as never);
  if (v.type === 'union') return (v.value as never[]).some(holdsFile);
  if (v.type === 'record') return holdsFile((v.value as { fieldType: never }).fieldType);
  return false;
}

test('every table with a stored file in it is a media table', () => {
  const tables = (schema as unknown as { tables: Record<string, { validator: { json: never } }> }).tables;
  const holding = Object.entries(tables).filter(([, t]) => holdsFile(t.validator.json)).map(([name]) => name).sort();
  expect(holding).toEqual([...MEDIA_TABLES].sort());
});
