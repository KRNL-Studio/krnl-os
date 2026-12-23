import { automatic, type Property, type Values } from '../../shared/databases';

/** What a bulk action does to every checked row: set values, or archive the row with its sub-items. */
export type BulkEdit = { values: Values } | { archive: true };

/** The rowsUpdate calls for a bulk action, at most 500 rows each, as the server allows. */
export function bulkBatches<Row extends string>(rowIds: readonly Row[], edit: BulkEdit, size = 500) {
  const batches: { rowId: Row; values: Values; archived?: boolean; archiveChildren?: boolean }[][] = [];
  for (let i = 0; i < rowIds.length; i += size)
    batches.push(
      rowIds
        .slice(i, i + size)
        .map((rowId) =>
          'archive' in edit
            ? { rowId, values: {}, archived: true, archiveChildren: true }
            : { rowId, values: edit.values },
        ),
    );
  return batches;
}

/** Properties a bulk edit can set: typed values, not the title, automatic ones, files or relations. */
export const bulkEditable = (property: Property) =>
  property.type !== 'title' && !automatic(property.type) && !['files', 'relation'].includes(property.type);
