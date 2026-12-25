import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { errorText } from '@/lib/errors';
import type { UiCellValue } from '../schema';

export type Values = Record<string, UiCellValue>;
type Edits = Record<string, { value: UiCellValue; written: boolean }>;
/** Presses this close together are written once. */
const PAUSE = 400;

/**
 * Values entered by hand, shown at once and written a moment later in one go. When the row is not there yet the first
 * write makes it, and what is entered before it arrives waits for it, so a day never gets two rows. `now` is what the
 * core says is in the row: once a value is written, it is the core's word that is shown.
 */
export function useEdits(rowId: string | undefined, now: Values, write: (rowId: string | undefined, values: Values) => Promise<void>): [Values, (id: string, value: UiCellValue) => void] {
  const [edits, setEdits] = useState<Edits>({});
  const waiting = useRef<Values>({});
  const at = useRef({ rowId, write, busy: false, making: false, timer: 0 });
  const send = useCallback(async () => {
    const it = at.current;
    window.clearTimeout(it.timer);
    if (it.busy) return;
    it.busy = true;
    // More may be entered while this is written. It goes next, unless the row it belongs in has not arrived.
    while (Object.keys(waiting.current).length && (it.rowId || !it.making)) {
      const values = waiting.current;
      waiting.current = {};
      it.making = !it.rowId;
      const still = (e: Edits[string], id: string) => id in values && Object.is(values[id], e.value);
      try {
        await it.write(it.rowId, values);
        setEdits((all) => Object.fromEntries(Object.entries(all).map(([id, e]) => [id, still(e, id) ? { ...e, written: true } : e])));
      } catch (e) {
        it.making = false;
        toast.error(errorText(e));
        setEdits((all) => Object.fromEntries(Object.entries(all).filter(([id, edit]) => !still(edit, id))));
      }
    }
    it.busy = false;
  }, []);
  useEffect(() => {
    Object.assign(at.current, { rowId, write });
    if (!rowId) return;
    at.current.making = false;
    void send();
  }, [rowId, write, send]);
  // Leaving the block writes what is still waiting.
  useEffect(() => () => void send(), [send]);

  const [seen, setSeen] = useState(now);
  if (seen !== now) {
    setSeen(now);
    setEdits((all) => Object.fromEntries(Object.entries(all).filter(([, e]) => !e.written)));
  }
  const edit = useCallback(
    (id: string, value: UiCellValue) => {
      setEdits((all) => ({ ...all, [id]: { value, written: false } }));
      waiting.current = { ...waiting.current, [id]: value };
      window.clearTimeout(at.current.timer);
      at.current.timer = window.setTimeout(() => void send(), PAUSE);
    },
    [send],
  );
  return [{ ...now, ...Object.fromEntries(Object.entries(edits).map(([id, e]) => [id, e.value])) }, edit];
}
