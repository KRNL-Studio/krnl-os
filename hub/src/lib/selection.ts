import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { modalOpen, pageKey } from './keys';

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

/** Esc stops choosing while some are chosen, as in every list, unless a field, a menu or a dialog has it. */
export function useEscapeClears(active: boolean, clear: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !pageKey(e) || modalOpen()) return;
      e.preventDefault();
      clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, clear]);
}

/** "1 key", "2 keys". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** Which were skipped and why, by name, five at most per reason: "LAU-3, LAU-9: you can’t edit it. Jev: gone". */
export function skippedText<S extends { reason: string }>(skipped: readonly S[], nameOf: (s: S) => string) {
  const why = new Map<string, string[]>();
  for (const s of skipped) why.set(s.reason, [...(why.get(s.reason) ?? []), nameOf(s)]);
  return [...why]
    .map(([reason, which]) => `${which.slice(0, 5).join(', ')}${which.length > 5 ? ` and ${which.length - 5} more` : ''}: ${reason}`)
    .join('. ');
}

/** Says what a change to several did (KOB-147), and under it what was skipped and why. Nothing done is an error. */
export function manyToast(r: { done: number; skipped: readonly { id: string; reason: string }[] }, title: string, nameOf: (id: string) => string) {
  const description = r.skipped.length ? `Skipped ${skippedText(r.skipped, (s) => nameOf(s.id))}` : undefined;
  (r.done ? toast.success : toast.error)(title, description ? { description } : undefined);
}
