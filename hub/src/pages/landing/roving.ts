import type { KeyboardEvent } from 'react';

/* The arrow keys of a tab list or a set of choices, as WAI-ARIA has them: an arrow moves to the next one and picks it (wrapping
   round), Home and End go to the first and last. Only the picked one is in the Tab order, so the set is one stop. */

/** The one a key goes to from `at`, or null for a key the set does not use. */
export function nextOf(key: string, at: number, count: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (at + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** A keydown on one of the set: pick the one the key goes to and move the focus there. */
export function rove(e: KeyboardEvent<HTMLElement>, at: number, count: number, pick: (i: number) => void) {
  const next = nextOf(e.key, at, count);
  if (next === null) return;
  e.preventDefault();
  pick(next);
  const role = e.currentTarget.getAttribute('role');
  const set = e.currentTarget.closest('[role="tablist"], [role="radiogroup"]');
  set?.querySelectorAll<HTMLElement>(`[role="${role}"]`)[next]?.focus();
}
