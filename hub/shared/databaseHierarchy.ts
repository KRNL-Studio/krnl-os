import type { DatabaseRow } from './databases';

/** A bounded page window may include ancestors supplied only as context. */
export function nestedRows(rows: DatabaseRow[], collapsed: Set<string>): DatabaseRow[] {
  const children = new Map<string | undefined, DatabaseRow[]>();
  const ids = new Set(rows.map((r) => r._id));
  for (const row of rows) {
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : undefined;
    const siblings = children.get(parent) ?? [];
    siblings.push(row);
    children.set(parent, siblings);
  }
  const out: DatabaseRow[] = [];
  const visit = (parent: string | undefined, depth: number) => {
    if (depth >= 5) return;
    for (const row of children.get(parent) ?? []) {
      out.push(row);
      if (!collapsed.has(row._id)) visit(row._id, depth + 1);
    }
  };
  visit(undefined, 0);
  return out;
}
