/*
 * What the rows of a workspace export look like, as one digest: each carried table's validator in the hosted
 * engine's registry (hub/server/engine/registry.ts), less the fields an export leaves out of its rows. export.mts
 * writes it in the file's header and import-schema.mts writes it into krnl-import's row_schema.json, so the
 * desktop app refuses an export made under other validators before it reads a row.
 */
import { createHash } from 'node:crypto';

/** A hosted move keeps just these extra fields. Run tokens and the form URL stay behind. */
export function omissions(table: string, never: readonly string[], hostedMove: boolean) {
  if (!hostedMove) return never;
  if (table === 'apiKeys') return never.filter((f) => f !== 'tokenHash' && f !== 'hint');
  if (table === 'databaseForms') return never.filter((f) => f !== 'tokenHash');
  return never;
}

/** A table's validator less the fields an export leaves out of its rows; null for a table with none. */
export function carriedType(documentType: any, omitted: readonly string[]) {
  if (documentType === null) return null;
  const fields = Object.entries(documentType.value).filter(([field]) => !omitted.includes(field));
  return { ...documentType, value: Object.fromEntries(fields) };
}

/** JSON with each object's keys in order, so the same validators always give the same text. */
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v);

/** The SHA-256, in hex, of each carried table's `carriedType`, by table name. */
export function schemaDigest(types: Record<string, unknown>, hostedMove = false): string {
  // Earlier hosted exports did not check deletion or pairing, even in files with only forms.
  const schema = hostedMove ? { types, hostedMove: 2 } : types;
  return createHash('sha256').update(canonical(JSON.parse(JSON.stringify(schema)))).digest('hex');
}
