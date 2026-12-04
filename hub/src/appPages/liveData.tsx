import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { localDay, viewerZone } from '../../shared/databases';
import type { UiDataSource } from '@/components/intelligent-ui';
import { feedState, nextPages, sourceOf, PAGE_ROWS, type DatabaseInfo, type FeedState, type RowsPage } from './feed';
import { useOptionalQuery } from './useOptionalQuery';

/** One page of a database's rows, read live, reported to the feed above it. */
function RowsReader({
  databaseId,
  index,
  cursor,
  onPage,
}: {
  databaseId: string;
  index: number;
  cursor: string | null;
  onPage: (index: number, page: RowsPage | 'gone' | undefined) => void;
}) {
  const [day] = useState(localDay);
  const [zone] = useState(viewerZone);
  const result = useOptionalQuery(api.databases.view, {
    databaseId: databaseId as Id<'databases'>,
    request: { today: day, timeZone: zone, cursor, limit: PAGE_ROWS },
  });
  const value = result.status === 'ok' ? (result.value as RowsPage) : result.status === 'loading' ? undefined : 'gone';
  useEffect(() => onPage(index, value), [index, value, onPage]);
  useEffect(() => () => onPage(index, undefined), [index, onPage]);
  return null;
}

/** Follows one database live: its properties, then its rows a page at a time, and reports where it is. */
function DatabaseFeed({
  databaseId,
  labels,
  onState,
}: {
  databaseId: string;
  labels?: Record<string, string>;
  onState: (databaseId: string, state: FeedState) => void;
}) {
  const opened = useOptionalQuery(api.databases.get, { databaseId: databaseId as Id<'databases'> });
  const [pages, setPages] = useState<(RowsPage | 'gone' | undefined)[]>([undefined]);
  const onPage = useCallback((index: number, page: RowsPage | 'gone' | undefined) => {
    setPages((all) => nextPages(all, index, page));
  }, []);
  const database =
    opened.status === 'ok'
      ? ((opened.value as { database?: DatabaseInfo } | null)?.database ?? null)
      : opened.status === 'loading'
        ? undefined
        : null;
  const gone = database === null || pages.includes('gone');
  const state = useMemo(
    () => (gone ? ({ status: 'gone' } as const) : feedState(database, pages as (RowsPage | undefined)[], labels)),
    [gone, database, pages, labels],
  );
  useEffect(() => onState(databaseId, state), [databaseId, state, onState]);
  if (gone || !database) return null;
  return (
    <>
      {pages.map((_, index) => {
        const before = index === 0 ? undefined : pages[index - 1];
        const cursor = index === 0 ? null : before && before !== 'gone' ? before.cursor : null;
        if (index > 0 && !cursor) return null;
        return (
          <RowsReader
            key={`${index}:${cursor ?? ''}`}
            databaseId={databaseId}
            index={index}
            cursor={cursor}
            onPage={onPage}
          />
        );
      })}
    </>
  );
}

export type LiveData = {
  source: UiDataSource;
  /** True until every database has loaded once, or is known to be gone. */
  loading: boolean;
  /** Databases with more rows than a page reads, by name. */
  truncated: { name: string; total: number }[];
};

/**
 * Reads the databases a page binds to, live: a renamed property shows its new name, a new row shows at
 * once, and a deleted property or database turns its blocks into a "Repair binding" card.
 */
export function LiveDatabases({
  workspaceId,
  databaseIds,
  children,
}: {
  workspaceId: Id<'workspaces'>;
  databaseIds: string[];
  children: (data: LiveData) => ReactNode;
}) {
  const members = useQuery(api.members.list, { workspaceId });
  const labels = useMemo(() => {
    const out: Record<string, string> = {};
    for (const { member } of members ?? []) if (member.name) out[member._id] = member.name;
    return out;
  }, [members]);
  const [feeds, setFeeds] = useState<Record<string, FeedState>>({});
  const onState = useCallback(
    (id: string, state: FeedState) => setFeeds((all) => (all[id] === state ? all : { ...all, [id]: state })),
    [],
  );
  const data = useMemo<LiveData>(() => {
    const shown = Object.fromEntries(databaseIds.map((id) => [id, feeds[id] ?? ({ status: 'loading' } as const)]));
    return {
      source: sourceOf(shown),
      loading: Object.values(shown).some((f) => f.status === 'loading'),
      truncated: Object.values(shown).flatMap((f) =>
        f.status === 'ready' && f.truncated ? [{ name: f.snapshot.name, total: f.total }] : [],
      ),
    };
  }, [databaseIds, feeds]);
  return (
    <>
      {databaseIds.map((id) => (
        <DatabaseFeed key={id} databaseId={id} labels={labels} onState={onState} />
      ))}
      {children(data)}
    </>
  );
}
