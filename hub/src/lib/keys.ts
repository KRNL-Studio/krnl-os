/**
 * Rules every keyboard shortcut in the app follows, so one key never does two things.
 *
 * - The app's modifier is ⌘ on a Mac and Ctrl elsewhere. On a Mac, Ctrl+K and Ctrl+B are text
 *   editing keys (delete to the end of the line, move back a character), so they are left alone.
 * - A key that a focused control has already handled (it called preventDefault) is not handled again.
 * - Keys typed while an input method is composing belong to the input method.
 * - Single-key shortcuts never fire while typing, nor inside an open dialog, menu or list.
 */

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
