/* What the overlay takes from the keyboard on an app's page. The overlay shares the page with the app,
   so it never takes a bare letter, digit or symbol: the app's own shortcuts (KRNL OS opens New issue
   with C) keep working while dev mode is open. Everything the overlay does with a key on the page goes
   through overlayKey, so what it takes is in one place and tests/devmode-keys.test.ts covers all of it.

   Keys typed inside the overlay's own form (Enter to add, Esc to stop) are handled there, with focus. */

export type KeyPress = Pick<
  KeyboardEvent,
  'key' | 'code' | 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'defaultPrevented' | 'isComposing'
>;

export type KeyState = {
  /** The member may file pins. */
  canFile: boolean;
  /** Something of dev mode's is open that Escape closes: pin mode, the note, a pin, the menu, the Test panel. */
  open: boolean;
  /** The key went to a field on the page, which keeps Escape. */
  typing: boolean;
};

/** Alt+Shift+P (Option+Shift+P on a Mac) starts and ends pin mode; Escape closes what is open. */
export type KeyAction = 'pin' | 'escape';

export function overlayKey(e: KeyPress, state: KeyState): KeyAction | null {
  if (e.defaultPrevented || e.isComposing) return null;
  // By physical key: on a Mac, Option+Shift+P types a symbol, so `key` is not a P.
  if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyP') return state.canFile ? 'pin' : null;
  const bare = !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey;
  if (e.key === 'Escape' && bare && state.open && !state.typing) return 'escape';
  return null;
}
