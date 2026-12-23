import { useSyncExternalStore } from 'react';

export type Band = { start: number; end: number };

/**
 * The rows near the screen, kept outside React. The grid asks only what it needs of them, such as whether the end is near, so the
 * header, the totals and the canvas are not drawn again for every few rows that go by.
 */
export function rowsInView() {
  let band: Band = { start: 0, end: 0 };
  const asks = new Set<() => void>();
  return {
    now: () => band,
    set: (next: Band) => {
      if (next.start === band.start && next.end === band.end) return;
      band = next;
      asks.forEach((ask) => ask());
    },
    subscribe: (ask: () => void) => {
      asks.add(ask);
      return () => void asks.delete(ask);
    },
  };
}
export type RowsInView = ReturnType<typeof rowsInView>;

/** An answer about the rows near the screen. What asks is drawn again only when the answer is another one. */
export function useInView<T>(view: RowsInView, answer: (band: Band) => T): T {
  const read = () => answer(view.now());
  return useSyncExternalStore(view.subscribe, read, read);
}
