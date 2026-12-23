/**
 * Where toasts sit (docs/design/kernel-ui-spec.md 3.17). On a computer: bottom right, 16 px from the panel edge, so
 * 24 px from the window's. On a phone: bottom centre, 16 px above the safe area (and the keyboard). A box a person is
 * about to act in, such as a composer with Send at its right end or a dialog's footer, carries `data-toast-clear`,
 * and toasts rise above it whenever they would cover it. On a phone a dialog is a bottom sheet, so toasts rise above
 * the whole sheet, and above any other sheet. No toast covers a primary action.
 */

/** The marker on a box toasts keep clear of. */
export const TOAST_CLEAR = '[data-toast-clear]';
/** A phone's dialog, sheet and menu sheet: each rises from the bottom or fills the screen there. */
export const PHONE_SHEETS = "[data-slot='dialog-content'], [data-slot='sheet-content'], [data-slot='menu-sheet'], [data-slot='side-panel']";
/** What toasts keep clear of on a phone: the marked boxes, an open dialog, sheet or menu sheet, and a list or popover
 *  opened from one (a select's options, a date's calendar), which would otherwise sit under the toast. */
export const TOAST_CLEAR_PHONE = `${TOAST_CLEAR}, ${PHONE_SHEETS}, [data-slot='select-content'], [data-slot='popover-content']`;

/** What holds the page out of reach while it is open. */
const MODAL = `${PHONE_SHEETS}, [data-slot='finder']`;

/**
 * Whether a box is out of reach behind an open dialog or sheet (the page's composer while a dialog is up): made inert,
 * or hidden from assistive tech while the topmost dialog or sheet does not hold it. A context menu or a list that
 * opens hides the rest of the page from assistive tech too, but the box is still there to press once it closes, so the
 * toasts keep clear of it then and do not start low and jump.
 */
export function behind(box: Element): boolean {
  if (box.closest('[inert]')) return true;
  if (!box.closest('[aria-hidden="true"]')) return false;
  const layers = document.querySelectorAll(MODAL);
  const top = layers[layers.length - 1];
  return !!top && !top.contains(box);
}

/** The toasts' distance from the window's right and bottom edges on a computer, in CSS px: the panel's 8 px inset
 *  plus 16. */
export const TOAST_EDGE = 24;
/** The toasts' distance from the bottom of the screen on a phone, above the safe area, in CSS px. */
export const TOAST_EDGE_PHONE = 16;
/** Sonner's `--width` (src/components/ui/sonner.tsx). */
export const TOAST_WIDTH = 360;
/** The space left between a risen toast and the box it clears. */
export const TOAST_GAP = 8;

export type Box = { top: number; bottom: number; left: number; right: number };

/** The column the toasts take, how far above the window's bottom edge they sit when nothing is in the way, and the
 *  least room they keep above them (`edge` when not given). On a phone with the keyboard up `edge` takes the keyboard
 *  in, and `top` does not, so toasts can still rise above a sheet that sits on the keyboard. */
export type Place = { left: number; right: number; edge: number; top?: number };

/** Bottom right on a computer. */
export const corner = (width: number): Place => ({ left: width - TOAST_EDGE - TOAST_WIDTH, right: width - TOAST_EDGE, edge: TOAST_EDGE });

/**
 * How far above the window's bottom edge the toasts' bottom goes, in CSS px. `band` is how tall the toasts are.
 * The toasts rise above every box marked to keep clear that they would overlap, and then above any box that rising
 * brought them onto; they never rise past the top of the window.
 */
export function toastBottom(view: { width: number; height: number }, clear: Box[], band: number, place: Place = corner(view.width)): number {
  const { left, right, edge, top = edge } = place;
  const inColumn = clear.filter(
    (b) =>
      b.bottom > b.top && b.right > b.left && b.right > left && b.left < right && b.bottom > 0 && b.top < view.height,
  );
  let bottom = edge;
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
  return Math.max(edge, Math.min(bottom, view.height - band - top));
}
