/**
 * Functions a backend said it does not have, remembered per client, so a page does not ask it again on every
 * visit. Older cores may lack App Pages or attachments.
 *
 * The answer is kept for one client (one home: a home switch opens a new client, which starts from nothing),
 * and only until something suggests the backend may have changed under a tab that stays open: the network
 * coming back, the tab waking or RECHECK_MS passing. Then the next page asks again. A page already showing
 * "not here" asks again by itself: it listens (`onForgetMissing`) and waits out its answer (`missingUntil`).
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

/** When this client's "not here" for `name` stops being trusted, or undefined when none is held. */
export function missingUntil(client: object, name: string): number | undefined {
  const at = table(client).get(name);
  return at === undefined ? undefined : at + RECHECK_MS;
}

/** Remembers that this client's backend has no function `name`. Only for an answer that came while asking: a client
 *  keeps its last answer for a while, so one it already held may be from before the backend changed. */
export function rememberMissing(client: object, name: string, now: number = Date.now()): void {
  table(client).set(name, now);
}

const listeners = new Set<() => void>();

/** Calls `listener` whenever every answer is forgotten; returns the way to stop. */
export function onForgetMissing(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Forgets every remembered answer, for every client: the backend may have changed. Pages showing "not here" are
 *  told, so they ask again. */
export function forgetMissing(): void {
  generation += 1;
  for (const listener of [...listeners]) listener();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  let hiddenAt = 0;
  window.addEventListener('online', forgetMissing);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > WAKE_MS) forgetMissing();
  });
}
