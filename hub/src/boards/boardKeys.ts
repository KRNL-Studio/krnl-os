import { plainKey } from '@/lib/keys';

/*
 * The board's own keys, wherever the keyboard is on the board page (QH-12). Keys typed in the canvas go to the
 * canvas, but a key pressed on the page around it (just after renaming the board in the header, say) reached the
 * app's own single keys, and N made a knowledge page and left the board. On a board page the board is the page:
 * its single keys do the same thing wherever focus is, as long as nothing is being typed and no dialog or menu
 * is open (plainKey). The page claims the key and hands it to the canvas, which runs it as its own.
 */

/** The canvas's keys without ⌘ (BINDINGS in public/canvas/app.js; tests/boardKeys.test.ts keeps them in step). */
export const BOARD_KEYS: readonly { key?: string; code?: string; shift?: boolean }[] = [
  { key: 'n' },
  { key: 'h' },
  { key: 'l' },
  { key: 'k' },
  { key: 'i' },
  { key: 's' },
  { code: 'Digit1', shift: true },
  { code: 'Digit0', shift: true },
  { key: 't', shift: true },
  { key: 'l', shift: true },
  { key: 'c' },
  { code: 'Digit2', shift: true },
  { key: 'm' },
];

export type BoardKey = { key: string; code: string; shiftKey: boolean };

/** The key as the canvas reads it, when it is one of the board's own keys and the page may act on it; else null. */
export function boardKey(e: KeyboardEvent): BoardKey | null {
  if (!plainKey(e) || e.repeat) return null;
  const hit = BOARD_KEYS.some(
    (b) => (b.key ? e.key.toLowerCase() === b.key : e.code === b.code) && !!b.shift === e.shiftKey,
  );
  return hit ? { key: e.key, code: e.code, shiftKey: e.shiftKey } : null;
}
