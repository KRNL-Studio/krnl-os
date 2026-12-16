/**
 * Where toasts sit on a computer (docs/design/kernel-ui-spec.md 3.17): bottom right, 16 px from the panel edge, so
 * 24 px from the window's. A box a person is about to act in, such as a composer with Send at its right end, carries
 * `data-toast-clear`, and toasts rise above it whenever they would cover it. No toast covers a primary action.
 */

/** The marker on a box toasts keep clear of. */
export const TOAST_CLEAR = '[data-toast-clear]';
/** The toasts' distance from the window's right and bottom edges, in CSS px: the panel's 8 px inset plus 16. */
export const TOAST_EDGE = 24;
/** Sonner's `--width` (src/components/ui/sonner.tsx). */
export const TOAST_WIDTH = 360;
/** The space left between a risen toast and the box it clears. */
export const TOAST_GAP = 8;

export type Box = { top: number; bottom: number; left: number; right: number };

/**
 * How far above the window's bottom edge the toasts' bottom goes, in CSS px. `band` is how tall the toasts are.
 * The toasts rise above every box marked to keep clear that they would overlap, and then above any box that rising
 * brought them onto; they never rise past the top of the window.
 */
export function toastBottom(view: { width: number; height: number }, clear: Box[], band: number): number {
  const left = view.width - TOAST_EDGE - TOAST_WIDTH;
  const right = view.width - TOAST_EDGE;
  const inColumn = clear.filter(
    (b) =>
      b.bottom > b.top && b.right > b.left && b.right > left && b.left < right && b.bottom > 0 && b.top < view.height,
  );
  let bottom = TOAST_EDGE;
  // Each pass that moves lifts the toasts above one more box, so there are at most as many passes as boxes.
  for (let pass = 0, moved = true; moved && pass <= inColumn.length; pass++) {
    moved = false;
    for (const b of inColumn) {
      const floor = view.height - bottom;
      if (b.top < floor && b.bottom > floor - band) {
        bottom = view.height - b.top + TOAST_GAP;
        moved = true;
      }
    }
  }
  return Math.max(TOAST_EDGE, Math.min(bottom, view.height - band - TOAST_EDGE));
}
