/**
 * The cold start's reveal clock (docs/design/kernel-ui-spec.md 5.7 b). The app can show the loading screen several
 * times in a row while it starts (session, then code, then data), and each one mounts a new ColdStart. They share
 * this clock, so the mark builds once and later screens carry on from where it got to instead of starting again.
 */
export const REVEAL_MS = 600;

let revealStart: number | null = null;

/** When the reveal began in this page, starting it now if it has not begun. */
export function revealBegan(): number {
  revealStart ??= performance.now();
  return revealStart;
}

/** True once a reveal in this page has run its course. */
export function revealed(): boolean {
  return revealStart !== null && performance.now() - revealStart >= REVEAL_MS;
}

/** For tests: forget that the mark was revealed. */
export function resetReveal() {
  revealStart = null;
}
