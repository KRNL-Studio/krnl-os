import { aiName } from '@/lib/aiName';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { localDay, viewerZone } from '../../shared/databases';
import type { UiDataSource } from '@/components/intelligent-ui';
import { errorText } from '@/lib/errors';
import { isGoneError } from './core';
import {
  feedState,
  heldState,
  nextPages,
  sourceOf,
  PAGE_ROWS,
  type DatabaseInfo,
  type FailedRead,
  type FeedState,
  type RowsPage,
} from './feed';
import { useOptionalQuery } from './useOptionalQuery';

/** One page of rows as it reads: not yet, gone, failed, or read. */
type Page = RowsPage | FailedRead | 'gone' | undefined;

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
  onPage: (index: number, page: Page) => void;
}) {
  const [day] = useState(localDay);
  const [zone] = useState(viewerZone);
  const result = useOptionalQuery(api.databases.view, {
    databaseId: databaseId as Id<'databases'>,
    request: { today: day, timeZone: zone, cursor, limit: PAGE_ROWS },
  });
  const status = result.status;
  const rows = result.status === 'ok' ? (result.value as RowsPage) : undefined;
  const failure = result.status === 'error' ? result.error : null;
  // One object per answer: a new one each render would report a change each render.
  const value = useMemo<Page>(() => {
    if (status === 'ok') return rows;
    if (status === 'loading') return undefined;
    if (failure && isGoneError(failure)) return 'gone';
    return { failed: failure ? errorText(failure) : 'This database could not be read.', cursor: null };
  }, [status, rows, failure]);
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
  const [pages, setPages] = useState<Page[]>([undefined]);
  const onPage = useCallback((index: number, page: Page) => {
    setPages((all) => nextPages(all, index, page));
  }, []);
  const openFailure = opened.status === 'error' && !isGoneError(opened.error) ? errorText(opened.error) : null;
  const database =
    opened.status === 'ok'
      ? ((opened.value as { database?: DatabaseInfo } | null)?.database ?? null)
      : opened.status === 'loading' || openFailure !== null
        ? undefined
        : null;
  const gone = database === null || pages.includes('gone');
  const failed = openFailure ?? pages.find((p): p is FailedRead => typeof p === 'object' && 'failed' in p)?.failed;
  const state = useMemo((): FeedState => {
    if (gone) return { status: 'gone' };
    if (failed !== undefined) return { status: 'failed', message: failed };
    return feedState(database, pages as (RowsPage | undefined)[], labels);
  }, [gone, failed, database, pages, labels]);
  useEffect(() => onState(databaseId, state), [databaseId, state, onState]);
  // A failed page of rows stays mounted, so it reads again when its answer changes.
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
  /** Why a database that may still be there could not be read. While any is, the page shows only that. */
  failures: string[];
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
    for (const { member } of members ?? []) if (member.name) out[member._id] = member.kind === 'agent' ? aiName(member.name) : member.name;
    return out;
  }, [members]);
  const [feeds, setFeeds] = useState<Record<string, FeedState>>({});
  const onState = useCallback(
    (id: string, state: FeedState) =>
      setFeeds((all) => {
        const next = heldState(all[id], state);
        return all[id] === next ? all : { ...all, [id]: next };
      }),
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
      failures: Object.values(shown).flatMap((f) => (f.status === 'failed' ? [f.message] : [])),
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
