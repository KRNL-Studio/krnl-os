import { useMemo, useRef, useState } from 'react';

// Ticking rows to act on several at once, one model for every list (KOB-52).

/**
 * Checks or unchecks the row at `index`. With `range` (Shift), every row from the last one clicked
 * to this one takes this row's new state, as in a file list.
 */
export function toggleChecked(
  checked: ReadonlySet<string>,
  ids: readonly string[],
  index: number,
  anchor: number | null,
  range: boolean,
): Set<string> {
  const next = new Set(checked);
  const on = !checked.has(ids[index]);
  const from = range && anchor !== null ? Math.min(anchor, index) : index;
  const to = range && anchor !== null ? Math.max(anchor, index) : index;
  for (let i = from; i <= to; i++) {
    if (ids[i] === undefined) continue;
    if (on) next.add(ids[i]);
    else next.delete(ids[i]);
  }
  return next;
}

/** A list's checked rows, with the row last clicked as the start of a Shift range. That row is kept by its id, so
 *  a range still starts from it after the list is sorted again or shows another view; one gone from it starts none. */
export function useChecked() {
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  // The same functions every render, so a key handler that uses them is not bound again each time.
  const act = useMemo(
    () => ({
      /** Checks or unchecks the row at `index` of `ids` (an empty id is a row that cannot be checked). */
      toggle: (ids: readonly string[], index: number, range: boolean) => {
        // Read the anchor now: the state updater runs later, after the anchor has moved to this row.
        const at = anchor.current === null ? -1 : ids.indexOf(anchor.current);
        const from = at < 0 ? null : at;
        setChecked((current) => toggleChecked(current, ids, index, from, range));
        anchor.current = ids[index] || null;
      },
      all: (ids: readonly string[]) => setChecked(new Set(ids)),
      clear: () => {
        setChecked(new Set());
        anchor.current = null;
      },
    }),
    [],
  );
  return { checked, ...act };
}
