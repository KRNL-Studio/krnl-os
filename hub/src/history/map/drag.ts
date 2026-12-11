/**
 * Follows one pointer from its pointerdown on `el` until it lets go: `move` runs for each of that pointer's moves.
 * The drag ends on pointerup, and also on pointercancel or a lost capture (a touch the browser takes over to scroll,
 * a window that loses focus), which otherwise left the move listener on: the next hover or touch moved the map.
 */
export function followPointer(el: HTMLElement, down: PointerEvent, move: (e: PointerEvent) => void) {
  try {
    el.setPointerCapture(down.pointerId);
  } catch {
    // A synthetic event has no pointer to capture.
  }
  const mv = (e: PointerEvent) => {
    if (e.pointerId === down.pointerId) move(e);
  };
  const end = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return;
    el.removeEventListener('pointermove', mv);
    for (const type of ENDS) el.removeEventListener(type, end);
  };
  el.addEventListener('pointermove', mv);
  for (const type of ENDS) el.addEventListener(type, end);
}

const ENDS = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
