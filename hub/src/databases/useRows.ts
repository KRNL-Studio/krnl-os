import { useCallback, useEffect, useMemo, useState } from 'react';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { ViewRequest, ViewResult } from '../../shared/databases';

export type RowSource = { ref: any; args: any };

/** At most ten live pages. Cursor checkpoints cost a few bytes; retired rows leave the cache. */
export function useRows(databaseId: Id<'databases'>, request: ViewRequest, initial?: ViewResult, source?: RowSource) {
  const client = useConvex();
  const [pages, setPages] = useState([0]);
  const [revision, setRevision] = useState(0);
  const cursors = useMemo(() => new Map<number, string | null>([[0, null]]), []);
  const args = useMemo(
    () =>
      pages.map((index) => ({
        index,
        args: { databaseId, request: { ...request, cursor: cursors.get(index) ?? null, limit: 100 } },
      })),
    [databaseId, request, pages, cursors],
  );
  useEffect(() => {
    if (initial && args[0]?.index === 0)
      client.prime(api.databases.view, args[0].args, initial, source ?? { ref: api.databases.open, args: { databaseId } });
    const stops = args.map(({ index, args }) => {
      const watch = client.watchQuery(api.databases.view, args);
      const changed = () => {
        const page = watch.localQueryResult() as ViewResult | undefined;
        if (page?.cursor) cursors.set(index + 1, page.cursor);
        setRevision((v) => v + 1);
      };
      const stop = watch.onUpdate(changed);
      queueMicrotask(changed);
      return stop;
    });
    return () => stops.forEach((stop) => stop());
  }, [client, args, cursors, initial, databaseId, source]);
  const shown = args.map(
    ({ args }) => client.watchQuery(api.databases.view, args).localQueryResult() as ViewResult | undefined,
  );
  if (!shown[0] && pages[0] === 0 && initial) shown[0] = initial;
  const first = shown[0];
  const last = shown[shown.length - 1];
  const loading = shown.some((p) => !p);
  const hasMore = !!last?.cursor;
  const loadMore = () => {
    if (loading || !hasMore) return;
    setPages((ps) => [...ps, ps[ps.length - 1] + 1].slice(-10));
  };
  const loadPrevious = useCallback(() => {
    setPages((ps) => (ps[0] > 0 ? [ps[0] - 1, ...ps].slice(0, 10) : ps));
  }, []);
  const byId = new Map<string, ViewResult['rows'][number]>();
  for (const row of shown.flatMap((p) => p?.rows ?? [])) {
    const old = byId.get(row._id);
    if (!old || old.contextOnly && !row.contextOnly) byId.set(row._id, row);
  }
  const rows = [...byId.values()];
  void revision;
  return {
    rows,
    metadata: first,
    loading,
    hasMore,
    nextCursor: last?.cursor ?? null,
    loadMore,
    loadPrevious,
    offset: pages[0] * 100,
  };
}
