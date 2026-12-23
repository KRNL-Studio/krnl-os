// Whether somebody is at this window. KRNL Cloud puts a trial that nobody uses to sleep, and a tab left open must
// not look like a person (krnl-cloud gateway/idle.rs). So what a timer asks for while nobody is here says so.

/** On a request nobody made. It neither wakes a sleeping workspace nor keeps one awake. */
export const BACKGROUND = 'x-krnl-background';
/** On an answer from KRNL Cloud: the workspace sleeps or is waking, and nothing was sent to it. */
export const ASLEEP = 'x-krnl-asleep';
/** How long after the last sign of a person this window counts as left. */
export const AWAY_MS = 5 * 60_000;

let seenAt = Date.now();
let pointer = '';
const listeners = new Set<() => void>();

function seen() {
  seenAt = Date.now();
  for (const fn of [...listeners]) fn();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  for (const sign of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
    window.addEventListener(sign, seen, { capture: true, passive: true });
  // A page that changes under a pointer lying still sends a move from the same place.
  window.addEventListener(
    'pointermove',
    (e) => {
      const at = `${e.screenX},${e.screenY}`;
      if (at === pointer) return;
      pointer = at;
      seen();
    },
    { capture: true, passive: true },
  );
  window.addEventListener('focus', seen);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) seen();
  });
}

export const somebodyHere = () => Date.now() - seenAt < AWAY_MS;

/** Run `fn` at every sign of a person. Returns a function that stops it. */
export function onSomebody(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
