import type { DatabaseRow } from '../../shared/databases';
import { isEmptyValue } from './presentation';

/** A wide list's property columns: 112 px each, 16 px apart (spec 3.1). */
export const LIST_FIELD_WIDTH = 112;
const GAP = 16;

/** How many properties a wide list shows: as many columns as fit in 65% of its width, and at least one. */
export function listFieldCount(width: number) {
  return Math.max(1, Math.floor((width * 0.65 + GAP) / (LIST_FIELD_WIDTH + GAP)));
}

/**
 * The values a narrow list shows on a row's second line: the first `max` that are set. An unticked checkbox counts
 * as not set, as an empty value does, so the line names what the row has.
 */
export function narrowFields<P extends { id: string; type: string }>(
  row: Pick<DatabaseRow, 'values' | 'computedErrors'>,
  fields: P[],
  max = 2,
): P[] {
  return fields
    .filter((p) =>
      row.computedErrors?.[p.id]
        ? true
        : p.type === 'checkbox'
          ? row.values[p.id] === true
          : !isEmptyValue(row.values[p.id]),
    )
    .slice(0, max);
}
