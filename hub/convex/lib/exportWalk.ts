import type { TableNames } from '../_generated/dataModel';
import schema from '../schema';
import { fail } from './access';
import { cascade, edgesOf, type Link } from './purge';
import { takeVisible } from './scan';

/*
 * The walk behind an export. It reads a table's rows the way the cascade map (lib/purge.ts) says they
 * hang off a parent, so the map says how an export finds rows as well as how a purge removes them, and
 * the map's tests cover both. From the root (a workspace, or a person) it goes down one link per level,
 * in index order, and pages by a cursor that is the position of the row it stopped at on every level.
 *
 * A position is `[f, t, id]`: the value of the one index field after the ones the link fixes (or the
 * creation time, when there is none), the creation time, and the id. A fourth item marks an explicit
 * null, since the first item also uses null to serialise a missing key. Indexes end in creation time and id,
 * so that is the whole sort key. A page starts at `f` and skips the rows at or before the position, so it
 * needs no more than a range on one field, and a row deleted since the last page costs nothing.
 *
 * Nothing here decides what a person may read. Every row goes through `takeVisible` with a check the
 * caller supplies, and the walk only descends into a parent the caller's `enter` accepts.
 */

/** Whether a table's rows are exported to anyone. A table that is left out is never walked, as a parent either. */
export const exportable = (table: TableNames) => !('skip' in cascade[table].export);

export type Row = { _id: string; _creationTime: number; [field: string]: any };
export type Pos = [f: unknown, t: number, id: string, explicitNull?: true, legacyNull?: true];

/** Rows read in one call at most, visible or not: the work of a page is bounded. */
export const READ_BUDGET = 1500;
/** Rows one page holds at most. */
export const PAGE_ROWS = 200;
/** Characters of row JSON one page holds, once it holds a row. The API answers in at most 4.5 MB. */
export const PAGE_BYTES = 800_000;

/** One step down: the rows of `table` under a parent, through an index whose first fields the parent fixes. */
export type Hop = {
  table: TableNames;
  index: string;
  /** Field of the table, and where its value comes from on the parent (`_id` is the parent's own id). */
  eq: [field: string, from: string][];
  /** The index field after the fixed ones, or null when the index ends there. */
  extra: string | null;
  /** The row that the next level hangs from, when it is not this one (a membership leads to its workspace). */
  next?: (row: Row) => Promise<Row | null>;
};

type IndexDef = { indexDescriptor: string; fields: string[] };
const indexesOf = (table: string): IndexDef[] =>
  (schema as unknown as { tables: Record<string, { export(): { indexes: IndexDef[] } }> }).tables[table].export()
    .indexes;

function hopFor(child: TableNames, link: Extract<Link, { index: string }>): Hop | null {
  const index = indexesOf(child).find((i) => i.indexDescriptor === link.index);
  if (!index) return null;
  const fixed = Object.keys(link.eq);
  const rest = index.fields.slice(fixed.length);
  // Two free fields would need a range on both. The map has a shorter way down to such a table.
  if (rest.length > 1) return null;
  return { table: child, index: link.index, eq: Object.entries(link.eq), extra: rest[0] ?? null };
}

const paths = new Map<string, Hop[] | null>();

/**
 * The hops from a root table to a table: the shortest way through the map, using only links that can be
 * walked by a cursor and tables `usable` accepts on the way (a table that is left out of exports is never
 * a parent). Null when the table cannot be reached.
 */
export function hopsFrom(root: TableNames, target: TableNames, usable: (table: TableNames) => boolean): Hop[] | null {
  const key = `${root}>${target}`;
  if (paths.has(key)) return paths.get(key)!;
  let found: Hop[] | null = null;
  const seen = new Set<TableNames>([root]);
  let level: { table: TableNames; hops: Hop[] }[] = [{ table: root, hops: [] }];
  while (!found && level.length) {
    const next: typeof level = [];
    for (const { table, hops } of level) {
      for (const { child, link } of edgesOf(table)) {
        if ('held' in link || seen.has(child) || !usable(child)) continue;
        const hop = hopFor(child, link);
        if (!hop) continue;
        seen.add(child);
        if (child === target) {
          found = [...hops, hop];
          break;
        }
        next.push({ table: child, hops: [...hops, hop] });
      }
      if (found) break;
    }
    level = next;
  }
  paths.set(key, found);
  return found;
}

/* ------------------------------------------------------------------ scanning */

/** The untyped view of the database, as lib/purge.ts reads through: the map names tables and indexes as text. */
export type Db = {
  query(table: string): { withIndex(index: string, range: (q: any) => any): AsyncIterable<Row> };
  get(table: string, id: string): Promise<Row | null>;
  normalizeId?(table: string, id: string): string | null;
};

export const posOf = (hop: Hop, row: Row): Pos => {
  const key: unknown = hop.extra ? row[hop.extra] : row._creationTime;
  const pos: Pos = [key ?? null, row._creationTime, row._id];
  if (key === null) pos.push(true);
  return pos;
};

/** Rows under a parent in index order, from a position (the row itself too, when `inclusive`). */
async function* scan(db: Db, hop: Hop, parent: Row, from: Pos | null, inclusive: boolean): AsyncGenerator<Row> {
  const fixed = hop.eq.map(([field, source]) => [field, source === '_id' ? parent._id : parent[source]] as const);
  const key = from?.[3] ? null : (from?.[0] ?? undefined);
  const rows = db.query(hop.table).withIndex(hop.index, (q) => {
    let range = fixed.reduce((r, [field, value]) => r.eq(field, value), q);
    if (from) range = range.gte(hop.extra ?? '_creationTime', key);
    return range;
  });
  for await (const row of rows) {
    if (from && (hop.extra ? row[hop.extra] : row._creationTime) === key) {
      const [, t, id] = from;
      if (row._creationTime < t || (row._creationTime === t && (inclusive ? row._id < id : row._id <= id))) continue;
    }
    yield row;
  }
}

/** A row of the walk: a parent being read (`leaf` false), or a row of the table being exported. */
export type Step = { depth: number; row: Row; pos: Pos[]; leaf: boolean };

/**
 * Every row of the last hop beneath `parent`, in order, with the parents on the way down yielded too
 * (so that reading them counts against the budget). `enter` says whether to look beneath a parent.
 * `resume` is the positions a previous page stopped at: parents are resumed at, leaves after.
 */
export async function* walk(
  db: Db,
  hops: Hop[],
  parent: Row,
  resume: Pos[] | null,
  enter: (depth: number, row: Row) => Promise<boolean>,
  canResumeLeaf: (row: Row) => Promise<boolean> = async () => true,
  depth = 0,
  path: Pos[] = [],
): AsyncGenerator<Step> {
  const hop = hops[depth];
  const leaf = depth === hops.length - 1;
  let from = resume?.[depth] ?? null;
  if (from?.[4]) {
    const [, created, id] = from;
    const anchor = db.normalizeId?.(hop.table, id) === null ? null : await db.get(hop.table, id);
    if (!anchor || anchor._creationTime !== created ||
        hop.eq.some(([field, source]) => anchor[field] !== parent[source]) ||
        !(leaf ? await canResumeLeaf(anchor) : await enter(depth, anchor))) {
      return expired();
    }
    const recovered = posOf(hop, anchor);
    if (recovered[0] !== null) return expired();
    from = recovered;
  }
  let first = true;
  for await (const row of scan(db, hop, parent, from, !leaf)) {
    const resumed = first && from !== null && row._id === from[2];
    first = false;
    const pos = [...path, posOf(hop, row)];
    yield { depth, row, pos, leaf };
    if (leaf) continue;
    const below = hop.next ? await hop.next(row) : row;
    if (below && (await enter(depth, row)))
      yield* walk(db, hops, below, resumed ? resume : null, enter, canResumeLeaf, depth + 1, pos);
  }
}

/* ------------------------------------------------------------------ cursors */

export type CursorScope = string;

/** A cursor names what it belongs to, so one cannot be carried to another table, workspace or person. */
export function encodeCursor(scope: CursorScope, pos: Pos[]) {
  return JSON.stringify({ v: 2, scope, pos });
}

export function decodeCursor(cursor: string | null, scope: CursorScope): Pos[] | null {
  if (!cursor) return null;
  let parsed: { v?: number; scope?: string; pos?: unknown };
  try {
    if (cursor.length > 8_000) throw new Error();
    parsed = JSON.parse(cursor);
  } catch {
    return invalid();
  }
  const ok =
    (parsed.v === 1 || parsed.v === 2) &&
    parsed.scope === scope &&
    Array.isArray(parsed.pos) &&
    parsed.pos.length > 0 &&
    parsed.pos.length <= 8 &&
    parsed.pos.every(
      (p) =>
        Array.isArray(p) &&
        (p.length === 3 || (p.length === 4 && p[0] === null && p[3] === true)) &&
        // The value of an index field is a plain value, never an object that a query would read as something else.
        (p[0] === null || ['string', 'number', 'boolean'].includes(typeof p[0])) &&
        Number.isFinite(p[1]) &&
        typeof p[2] === 'string' &&
        p[2].length < 100,
    );
  if (!ok) return invalid();
  return (parsed.pos as Pos[]).map((p) =>
    parsed.v === 1 && p[0] === null && p.length === 3 ? [p[0], p[1], p[2], undefined, true] : p,
  );
}

/** A cursor that is not this export's: made for another table, workspace or person, or not made by us. */
const invalid = (): never => fail('bad_request', 'That export cursor is not valid here');

const expired = (): never => fail('export_cursor_expired', 'The export must restart this table');

/* ------------------------------------------------------------------ one page */

export type Taken<T> = { value: T; chars: number };

/**
 * One page of a walk. `take` is the exporter's check on a row of the exported table: null when the row
 * is not theirs to read, otherwise the row as it will be sent and its size. Rows that are refused do not
 * count towards the page, so they cannot push visible ones out of it (`takeVisible`); at most
 * READ_BUDGET rows are read in all. The cursor is where the next page starts, or null when the walk is
 * done. A page holds at least one row if there is one, and stops once its rows are PAGE_BYTES long.
 */
export async function pageOf<T>(steps: AsyncIterable<Step>, take: (step: Step) => Promise<Taken<T> | null>) {
  const at = { last: null as Pos[] | null, before: null as Pos[] | null, full: false };
  async function* read() {
    for await (const step of steps) {
      if (at.full) return;
      at.before = at.last;
      at.last = step.pos;
      yield step;
    }
  }
  const taken = new Map<Step, T>();
  let chars = 0;
  const found = await takeVisible(
    read(),
    PAGE_ROWS,
    async (step) => {
      if (!step.leaf) return false;
      const got = await take(step);
      if (!got) return false;
      if (taken.size && chars + got.chars > PAGE_BYTES) {
        at.full = true;
        return false;
      }
      chars += got.chars;
      taken.set(step, got.value);
      return true;
    },
    READ_BUDGET,
  );
  const rows = found.rows.map((step) => ({ step, value: taken.get(step)! }));
  let cursor: Pos[] | null = null;
  // The last row of a full page is where the next starts. A page that ran out of room (bytes or budget)
  // starts again at the step it stopped on, which was not finished.
  if (at.full) cursor = at.before;
  else if (found.truncated) cursor = rows.length === PAGE_ROWS ? rows[PAGE_ROWS - 1].step.pos : at.before;
  return { rows, cursor };
}
