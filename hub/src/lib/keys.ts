/**
 * Rules every keyboard shortcut in the app follows, so one key never does two things.
 *
 * - The app's modifier is ⌘ on a Mac and Ctrl elsewhere. On a Mac, Ctrl+K and Ctrl+B are text
 *   editing keys (delete to the end of the line, move back a character), so they are left alone.
 * - A key that a focused control has already handled (it called preventDefault) is not handled again.
 * - Keys typed while an input method is composing belong to the input method.
 * - Single-key shortcuts never fire while typing, nor inside an open dialog, menu or list.
 * - A sequence ("G then I") follows the single-key rules, and the key that completes it goes nowhere else.
 */
import { useEffect, useRef } from 'react';

export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

type Keyish = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
};

/** ⌘ on a Mac, Ctrl elsewhere, and not both. */
function modKey(e: Keyish) {
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** Claim a shortcut once. Held keys stay consumed, but do not act again. */
export function modifierShortcut(
  e: Keyish & Pick<KeyboardEvent, 'shiftKey' | 'defaultPrevented' | 'repeat' | 'preventDefault'>,
  key: string,
) {
  if (!modKey(e) || e.key.toLowerCase() !== key || e.altKey || e.shiftKey || e.defaultPrevented || composing(e)) return false;
  e.preventDefault();
  return !e.repeat;
}

/** An input method is mid-composition: Enter accepts the word, it does not submit. */
export function composing(e: Keyish | { nativeEvent: Keyish }) {
  const n = 'nativeEvent' in e ? e.nativeEvent : e;
  return !!n.isComposing || n.keyCode === 229;
}

const elementOf = (target: EventTarget | null) => (target instanceof Element ? target : null);

/** The key went to somewhere text is typed. */
export function typingIn(target: EventTarget | null) {
  const el = elementOf(target);
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement)
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type);
  return !!el.closest(
    '[contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"], [role="searchbox"]',
  );
}

/** The key went into an open dialog, menu or list, which handles its own keys. */
export function insideOverlay(target: EventTarget | null) {
  return !!elementOf(target)?.closest(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"]',
  );
}

/** The key went to a control that acts on Enter or Space itself (a button, a link, a checkbox…). */
export function onControl(target: EventTarget | null) {
  return !!elementOf(target)?.closest(
    'button, a[href], summary, label, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="menuitem"], [role="treeitem"], [role="gridcell"], [role="row"]',
  );
}

/** A page-level single-key shortcut (c, /, j, k, Escape…) may act on this key. */
export function pageKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || composing(e)) return false;
  return !typingIn(e.target) && !insideOverlay(e.target);
}

/** A modal dialog other than `except` is open. */
export function modalOpen(except?: Element | null) {
  return [...document.querySelectorAll('[role="dialog"][data-open], [role="alertdialog"][data-open]')].some(
    (d) => d !== except && !except?.contains(d),
  );
}

/** A shell shortcut must leave typing and open dialogs alone. */
export function shellShortcut(e: KeyboardEvent, key: string) {
  return !typingIn(e.target) && !insideOverlay(e.target) && !modalOpen() && modifierShortcut(e, key);
}

/** A page-level single key with no dialog open: what the shell's and the lists' plain keys check. */
export function plainKey(e: KeyboardEvent) {
  return pageKey(e) && !modalOpen();
}

/** How long the second key of a sequence ("G then I") waits after the first, in milliseconds. */
export const SEQUENCE_MS = 1000;

export type SequenceBinding<T> = { keys: readonly [string, string]; value: T };

type SequenceKey = Pick<KeyboardEvent, 'key' | 'timeStamp' | 'shiftKey'>;

/**
 * Two-key sequences such as G then I. `press` takes each key that may act and returns the value the key completes,
 * or null. A first key waits SEQUENCE_MS, timed by the events' own `timeStamp`, so the window is the person's typing
 * and not when a handler happened to run. A key that completes nothing may start a sequence of its own. Shift is
 * never part of one.
 */
export function sequences<T>(source: readonly SequenceBinding<T>[] | (() => readonly SequenceBinding<T>[])) {
  const list = typeof source === 'function' ? source : () => source;
  const norm = (k: string) => k.toLowerCase();
  let first: { key: string; at: number } | null = null;
  const press = (e: SequenceKey): T | null => {
    const key = norm(e.key);
    const held = first;
    first = null;
    if (e.shiftKey || key.length !== 1) return null;
    if (held && e.timeStamp - held.at <= SEQUENCE_MS) {
      const hit = list().find((b) => norm(b.keys[0]) === held.key && norm(b.keys[1]) === key);
      if (hit) return hit.value;
    }
    if (list().some((b) => norm(b.keys[0]) === key)) first = { key, at: e.timeStamp };
    return null;
  };
  /** Forget a first key: something else took the keyboard. */
  const reset = () => {
    first = null;
  };
  return { press, reset };
}

/**
 * Bind sequences for the whole window. The listener runs in the capture phase, so the key that completes a sequence
 * is claimed (preventDefault) before any page sees it: the I of G then I never also reaches a page's own I.
 * Sequences follow the single-key rules: never while typing or composing, never in a dialog, menu or list, never
 * with a modifier.
 */
export function useKeySequences<T>(bindings: readonly SequenceBinding<T>[], onMatch: (value: T) => void, enabled = true) {
  const latest = useRef(onMatch);
  // Read at each key, so new bindings (a live workspace update) never drop a G pressed a moment before.
  const current = useRef(bindings);
  useEffect(() => {
    latest.current = onMatch;
    current.current = bindings;
  });
  useEffect(() => {
    if (!enabled) return;
    const seq = sequences(() => current.current);
    const onKey = (e: KeyboardEvent) => {
      if (!plainKey(e)) return seq.reset();
      const hit = seq.press(e);
      if (hit === null) return;
      e.preventDefault();
      latest.current(hit);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);
}

/** What a list does with a key (spec 4.5): J and K or the arrows move, Enter opens, X selects, E edits, H hides. */
export type ListAction = 'down' | 'up' | 'open' | 'select' | 'edit' | 'hide';

const LIST_LETTERS: Record<string, ListAction> = { j: 'down', k: 'up', x: 'select', e: 'edit', h: 'hide' };

/**
 * The list action a key asks for, or null. Plain keys only, outside fields, overlays and open dialogs. A focused
 * button, link or row control keeps Enter and the arrows for itself, so Enter on "Assign" never also opens the row.
 */
export function listKey(e: KeyboardEvent): ListAction | null {
  if (!plainKey(e) || e.shiftKey || composing(e)) return null;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter') {
    if (onControl(e.target)) return null;
    return e.key === 'Enter' ? 'open' : e.key === 'ArrowDown' ? 'down' : 'up';
  }
  return e.key.length === 1 ? (LIST_LETTERS[e.key.toLowerCase()] ?? null) : null;
}

/** Bind the list keys a list handles. A key it has no handler for is left to others. */
export function useListKeys(handlers: Partial<Record<ListAction, () => void>>, enabled = true) {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const action = listKey(e);
      const run = action && latest.current[action];
      if (!run) return;
      e.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

/**
 * Run `fn` for a shell-wide single key once every page has seen the key. A page that handles the same key (C on the
 * issues list opens its own New issue) calls preventDefault, and the shell then leaves it. Window listeners run in
 * the order they were added, not by who is nearer the page, so the shell asks once the dispatch is over.
 */
export function afterPages(e: KeyboardEvent, fn: () => void) {
  setTimeout(() => {
    if (!e.defaultPrevented) fn();
  }, 0);
}
