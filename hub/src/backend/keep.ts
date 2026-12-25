/**
 * The new answer, with every part that says what it said before as the object it was before. A live change brings a whole answer again,
 * and a list could not tell which of its rows was the one that changed. Now a row that says nothing new is the same row, and `memo` leaves
 * it as it is drawn.
 *
 * Rows are told by their ids, so one that has moved, or has a new one above it, stays too. Rows without an id are told by their place.
 * `next` is changed in place: it is fresh from the server, and nobody else has it.
 */
export function keep<T>(old: unknown, next: T): T {
  if (typeof next !== 'object' || next === null || typeof old !== 'object') return next;
  if (Array.isArray(next)) return Array.isArray(old) ? (keepRows(old, next) as T) : next;
  if (!plain(old) || !plain(next)) return next;
  let same = true;
  let more = 0;
  for (const name in next) {
    more++;
    const was = old[name];
    const now = next[name];
    // Most of a row is words and numbers, and a list has thousands of them.
    const kept = typeof now === 'object' && now !== null ? keep(was, now) : now;
    if (kept !== now) (next as Record<string, unknown>)[name] = kept;
    if (same && (!Object.is(kept, was) || (was === undefined && !(name in old)))) same = false;
  }
  if (same) for (const _ in old) more--;
  return same && !more ? (old as T) : next;
}

function keepRows(old: unknown[], next: unknown[]): unknown[] {
  let same = old.length === next.length;
  // Made at the first row that is not in its place, of the old rows from there on. Of rows with one id each takes the next.
  let byId: Map<unknown, unknown[]> | undefined;
  for (let i = 0; i < next.length; i++) {
    const id = idOf(next[i]);
    let was = old[i];
    if (id !== undefined && (byId || id !== idOf(was))) {
      byId ??= rowsById(old.slice(i));
      // A row that nobody had may still hold parts of the one in its place.
      was = byId.get(id)?.shift() ?? was;
    }
    next[i] = keep(was, next[i]);
    if (same && !Object.is(next[i], old[i])) same = false;
  }
  return same ? old : next;
}

function rowsById(rows: unknown[]) {
  const byId = new Map<unknown, unknown[]>();
  for (const row of rows) {
    const id = idOf(row);
    const had = byId.get(id);
    if (had) had.push(row);
    else byId.set(id, [row]);
  }
  return byId;
}

/** A row's own id, or those of the things in it: `{ author: { _id }, message: { _id } }`. */
function idOf(row: unknown): unknown {
  if (!plain(row)) return undefined;
  if (row._id !== undefined || row.id !== undefined) return row._id ?? row.id;
  let ids: string | undefined;
  for (const name in row) {
    const part = row[name];
    if (plain(part) && typeof part._id === 'string') ids = `${ids ?? ''} ${part._id}`;
  }
  return ids;
}

const plain = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && Object.getPrototypeOf(x) === Object.prototype;
