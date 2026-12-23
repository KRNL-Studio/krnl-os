import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConvex } from 'convex/react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import {
  comparesDays,
  localDay,
  stableSerialize,
  viewerZone,
  type ViewRequest,
  type ViewResult,
} from '../../shared/databases';

export type RowSource = { ref: any; args: any };

type Row = ViewResult['rows'][number];

/** The rows of the pages, each once. The same list for the same pages: the grid measures and draws again when it changes. */
function rowsOf() {
  let last: { pages: (ViewResult | undefined)[]; rows: Row[] } | undefined;
  return (pages: (ViewResult | undefined)[]) => {
    if (last?.pages.length === pages.length && last.pages.every((page, i) => page === pages[i])) return last.rows;
    const byId = new Map<string, Row>();
    for (const page of pages)
      for (const row of page?.rows ?? []) {
        const old = byId.get(row._id);
        if (!old || (old.contextOnly && !row.contextOnly)) byId.set(row._id, row);
      }
    last = { pages, rows: [...byId.values()] };
    return last.rows;
  };
}

/** At most ten live pages. Cursor checkpoints cost a few bytes; retired rows leave the cache. */
export function useRows(databaseId: Id<'databases'>, request: ViewRequest, initial?: ViewResult, source?: RowSource) {
  const client = useConvex();
  const [collect] = useState(rowsOf);
  const [pages, setPages] = useState([0]);
  const [revision, setRevision] = useState(0);
  const cursors = useMemo(() => new Map<number, string | null>([[0, null]]), []);
  // The viewer's day and time zone go only with a filter that needs them. `initial` was asked for without them: for any other
  // request it is the first page itself, and its cursor, which is good for that one request, finds the second.
  const byDay = useMemo(() => comparesDays(request.filters), [request.filters]);
  const args = useMemo(
    () =>
      pages.map((index) => ({
        index,
        args: {
          databaseId,
          request: {
            ...request,
            ...(byDay && { today: request.today ?? localDay(), timeZone: request.timeZone ?? viewerZone() }),
            cursor: cursors.get(index) ?? null,
            limit: 100,
          },
        },
      })),
    [databaseId, request, byDay, pages, cursors],
  );
  // The pages being watched. One that is still wanted stays: to watch it anew asks for it again, and every page that was
  // loaded used to be asked for each time another came.
  const watched = useRef(new Map<string, () => void>());
  useEffect(() => {
    if (initial && !byDay && args[0]?.index === 0)
      client.prime(
        api.databases.view,
        args[0].args,
        initial,
        source ?? { ref: api.databases.open, args: { databaseId } },
      );
    const old = watched.current;
    const now = new Map<string, () => void>();
    for (const { index, args: asked } of args) {
      const key = stableSerialize([index, asked]);
      const kept = old.get(key);
      old.delete(key);
      if (kept) {
        now.set(key, kept);
        continue;
      }
      const watch = client.watchQuery(api.databases.view, asked);
      const changed = () => {
        const page = watch.localQueryResult() as ViewResult | undefined;
        const next = page?.cursor ?? null;
        // A live insert or move can shift a record across this page's boundary. The following page
        // must start from the new cursor, or that record is skipped, so re-key it. A boundary that
        // no longer exists retires the later pages instead of restarting them from the top.
        if (page && (cursors.get(index + 1) ?? null) !== next) {
          if (next) cursors.set(index + 1, next);
          else cursors.delete(index + 1);
          setPages((ps) => {
            if (next) return ps.includes(index + 1) ? [...ps] : ps;
            const kept = ps.filter((p) => p <= index);
            return kept.length === ps.length ? ps : kept;
          });
        }
        setRevision((v) => v + 1);
      };
      now.set(key, watch.onUpdate(changed));
      queueMicrotask(changed);
    }
    for (const stop of old.values()) stop();
    watched.current = now;
  }, [client, args, byDay, cursors, initial, databaseId, source]);
  useEffect(
    () => () => {
      for (const stop of watched.current.values()) stop();
      watched.current = new Map();
    },
    [client],
  );
  const shown = args.map(
    ({ args }) => client.watchQuery(api.databases.view, args).localQueryResult() as ViewResult | undefined,
  );
  if (!shown[0] && pages[0] === 0 && !byDay) shown[0] = initial;
  const loading = shown.some((p) => !p);
  // With a filter by day it is still something to look at until the first page is there.
  if (!shown[0] && pages[0] === 0) shown[0] = initial;
  const first = shown[0];
  const last = shown[shown.length - 1];
  const hasMore = !!last?.cursor;
  const loadMore = () => {
    if (loading || !hasMore) return;
    setPages((ps) => [...ps, ps[ps.length - 1] + 1].slice(-10));
  };
  const loadPrevious = useCallback(() => {
    setPages((ps) => (ps[0] > 0 ? [ps[0] - 1, ...ps].slice(0, 10) : ps));
  }, []);
  const rows = collect(shown);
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
