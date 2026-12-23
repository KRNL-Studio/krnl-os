import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useConvex, usePaginatedQuery } from 'convex/react';
import { api } from '../../shared/api';
import type { Id, LibraryItem } from '../../shared/api';
import { FIRST_ITEMS } from '@/lib/opens';
import type { LibraryArgs } from './filters';

export type Sort = 'edited' | 'made' | 'name';
export const SORTS: { value: Sort; label: string }[] = [
  { value: 'edited', label: 'Last edited' },
  { value: 'made', label: 'Newest' },
  { value: 'name', label: 'Name' },
];

const SORT = 'atlas.library.sort';

/** How this person orders the library, on this device. */
export function useSort() {
  const [sort, set] = useState<Sort>(() => {
    try {
      const saved = localStorage.getItem(SORT);
      return SORTS.find((s) => s.value === saved)?.value ?? 'edited';
    } catch {
      return 'edited';
    }
  });
  const setSort = (next: Sort) => {
    set(next);
    try {
      localStorage.setItem(SORT, next);
    } catch {
      /* Without storage it lasts this visit. */
    }
  };
  return [sort, setSort] as const;
}

const MORE = 100;
/** Cards are asked for before the reader reaches them. */
const AHEAD = 60;
/** Cards drawn empty while the next ones come. */
const COMING = 12;
const MINUTE = 60_000;

/**
 * The library's items, in one order, asked for a page at a time as the reader goes down. `count` is how much room to keep: the
 * items there are and some that are coming, or as many as there were when the reader left (`from`).
 */
export function useLibrary({
  workspaceId,
  args,
  sort,
  keep,
  pictures,
  from = 0,
}: {
  workspaceId: Id<'workspaces'>;
  args: LibraryArgs;
  sort: Sort;
  keep: (row: LibraryItem) => boolean;
  pictures?: boolean;
  from?: number;
}) {
  const backend = useConvex();
  const { loadMore, ...come } = usePaginatedQuery(
    api.library.page,
    { workspaceId, ...args, sort, ...(pictures && { pictures }) },
    { initialNumItems: Math.min(MORE, Math.max(FIRST_ITEMS, from)) },
  );
  // The cards of what has just come are made a few at a time, so a key or a scroll never waits for all of them.
  const { results, status } = useDeferredValue(useMemo(() => ({ results: come.results, status: come.status }), [come.results, come.status]));
  const items = useMemo(() => {
    // An item that has just moved up can be in two pages until both have come again.
    const seen = new Set<string>();
    return results.filter((row) => !seen.has(row.id) && seen.add(row.id) && keep(row));
  }, [results, keep]);
  const [need, onNeed] = useState(from);
  const short = status === 'CanLoadMore' && items.length < need + AHEAD;
  useEffect(() => {
    if (short) loadMore(MORE);
  }, [short, loadMore, items.length]);
  // Only the first change of a canvas in a minute sends a notice (KOB-158), so a list with one that has just changed is asked for once
  // more, when that minute is over.
  useEffect(() => {
    if (!come.results.some((row) => row.kind === 'canvas' && Date.now() - row.editedAt < 2 * MINUTE)) return;
    const timer = window.setTimeout(() => backend.refreshEach(api.library.page), MINUTE);
    return () => window.clearTimeout(timer);
  }, [backend, come.results]);
  const all = status === 'Exhausted';
  return { items, loading: status === 'LoadingFirstPage', all, count: all ? items.length : Math.max(items.length + COMING, from), onNeed };
}
