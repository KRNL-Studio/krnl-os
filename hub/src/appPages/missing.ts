/**
 * Functions a backend said it does not have, remembered per client, so a page does not ask it again on every
 * visit. The legacy hosted backend has no App Pages (`templates:list`, `uiPages:list`), and each page that might
 * show them used to ask afresh. It has no attachments either (`attachments:limits`); the composer's own memory of
 * that (attachments/useUploads.ts) can move to this one.
 *
 * The answer is kept for one client (one home: a home switch opens a new client, which starts from nothing),
 * and only until something suggests the backend may have changed under a tab that stays open: the network
 * coming back, the tab waking after a while hidden, or RECHECK_MS passing (a server updated in place, such as
 * the move from the legacy backend to the core). Then the next page asks once more.
 */

/** How long a "not here" answer is trusted before the backend is asked again. */
export const RECHECK_MS = 10 * 60_000;
/** A tab hidden for longer than this may have missed an update of its backend. */
const WAKE_MS = 30_000;

type Known = Map<string, number>;
const known = new WeakMap<object, Known>();
/** Raised whenever the backend may have changed: every answer from an earlier generation is forgotten. */
let generation = 0;
const born = new WeakMap<object, number>();
/** Answers already counted. A client keeps its last answer for a while, so after the memory is forgotten the next
 *  render can still see the old "not here" before the fresh answer comes: that one must not count again. */
const counted = new WeakSet<object>();

function table(client: object): Known {
  let t = known.get(client);
  if (!t || born.get(client) !== generation) {
    t = new Map();
    known.set(client, t);
    born.set(client, generation);
  }
  return t;
}

/** True when this client's backend said, recently enough, that it has no function `name`. */
export function knownMissing(client: object, name: string, now: number = Date.now()): boolean {
  const at = table(client).get(name);
  return at !== undefined && now - at < RECHECK_MS;
}

/** Remembers that this client's backend has no function `name`, from `answer`, the error it gave. */
export function rememberMissing(client: object, name: string, answer: object, now: number = Date.now()): void {
  if (counted.has(answer)) return;
  counted.add(answer);
  table(client).set(name, now);
}

/** Forgets every remembered answer, for every client: the backend may have changed. */
export function forgetMissing(): void {
  generation += 1;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  let hiddenAt = 0;
  window.addEventListener('online', forgetMissing);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > WAKE_MS) forgetMissing();
  });
}
