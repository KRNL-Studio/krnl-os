/* What keeps the page of a hidden window from being put to sleep (src/shell/sleep.ts). It ends the page, so whatever would be lost
   with it holds it awake here. In a browser nothing asks. */

/** How long a page still counts as busy after its last piece of work: the answer has to be shown, and may start the next. */
const QUIET_MS = 60_000;
let holds = 0;
let doneAt = 0;

/** Something would be lost if this page ended now. Returns the function that lets go. */
export function holdAwake(): () => void {
  let on = true;
  holds++;
  return () => {
    if (!on) return;
    on = false;
    holds--;
    doneAt = Date.now();
  };
}

/** Holds the page until `work` has come to an end. */
export function awakeFor<T>(work: Promise<T>): Promise<T> {
  const done = holdAwake();
  work.then(done, done);
  return work;
}

/** One hold, on or off, for what only this page's memory has. */
export function holder(): (on: boolean) => void {
  let release: (() => void) | undefined;
  return (on) => {
    if (on) release ??= holdAwake();
    else {
      release?.();
      release = undefined;
    }
  };
}

/** Something is under way at this moment. */
export const working = () => holds > 0;
export const heldAwake = () => working() || Date.now() - doneAt < QUIET_MS;

const written = new WeakSet<EventTarget>();

/** Hears from the page's start which fields somebody writes in. A field that opens with words in it, such as a title, holds nobody's. */
export const hearWriting = () => document.addEventListener('input', (e) => void (e.target && written.add(e.target)), true);

/** Somebody has written in this field since it came. */
export const wroteIn = (field: Element) => written.has(field);
