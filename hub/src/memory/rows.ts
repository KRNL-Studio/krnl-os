/* A line gets a new id each time its words change. The row on screen must stay the same one through that, or a caret in it would be
   lost, so rows have keys of their own. */

export type Row = {
  key: string;
  /** The line it shows. */
  id: string;
  /** The line has gone, and the row stays for what is being written in it. */
  gone?: true;
};

/**
 * The rows for the lines there are now. A line whose id is new, in the place of one that has gone, is the same line with new words
 * and keeps its row. A row in `held` has something unsaved in it, so it stays when its line goes.
 */
export function rowsFor(before: readonly Row[], ids: readonly string[], held: ReadonlySet<string>): Row[] {
  const place = new Map(before.map((row, at) => [row.id, at]));
  const now = new Set(ids);
  const out: Row[] = [];
  let next = 0;
  const passed = (to: number) => {
    for (; next < to; next++) {
      const row = before[next];
      if (!now.has(row.id) && held.has(row.key)) out.push({ ...row, gone: true });
    }
  };
  for (const id of ids) {
    const at = place.get(id);
    if (at !== undefined) {
      passed(at);
      out.push({ key: before[at].key, id });
      next = Math.max(next, at + 1);
      continue;
    }
    const stood = before[next];
    if (stood && !stood.gone && !now.has(stood.id)) {
      out.push({ key: stood.key, id });
      next++;
    } else out.push({ key: id, id });
  }
  passed(before.length);
  return out;
}

export const sameRows = (a: readonly Row[], b: readonly Row[]) =>
  a.length === b.length && a.every((row, i) => row.key === b[i].key && row.id === b[i].id && row.gone === b[i].gone);
