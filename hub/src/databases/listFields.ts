/** A wide list's property columns: 112 px each, 16 px apart (spec 3.1). */
export const LIST_FIELD_WIDTH = 112;
const GAP = 16;

/** How many properties a wide list shows: as many columns as fit in 65% of its width, and at least one. */
export function listFieldCount(width: number) {
  return Math.max(1, Math.floor((width * 0.65 + GAP) / (LIST_FIELD_WIDTH + GAP)));
}
