import type { KeyboardEvent } from 'react';

/* The arrow keys of a tab list, as WAI-ARIA's tabs pattern has them: Left and Right move to the next tab and
   choose it (wrapping round), Home and End go to the first and last. Only the chosen tab is in the Tab order,
   so the list is one stop and the arrows move inside it. */

/** The tab after `at` that a key goes to, or null for a key the tab list does not use. */
export function nextTab(key: string, at: number, count: number): number | null {
  if (key === 'ArrowRight') return (at + 1) % count;
  if (key === 'ArrowLeft') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** The attributes of tab `i` when tab `at` is chosen: only the chosen one is in the Tab order. */
export function tabAttrs(i: number, at: number) {
  return { 'role': 'tab' as const, 'aria-selected': i === at, 'tabIndex': i === at ? 0 : -1 };
}

/** A tab's keydown: an arrow, Home or End chooses that tab with `pick` and moves the focus to it. */
export function onTabKey(e: KeyboardEvent<HTMLElement>, at: number, count: number, pick: (i: number) => void) {
  const next = nextTab(e.key, at, count);
  if (next === null) return;
  e.preventDefault();
  pick(next);
  const tabs = e.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]');
  tabs?.[next]?.focus();
}
