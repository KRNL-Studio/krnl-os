/* The pure part of an App Page's live data (liveData.tsx): how a database's pages of rows join into the
   snapshot the renderer reads. No React, so it is tested on its own. */
import type { Property, ViewResult } from '../../shared/databases';
import {
  snapshotFromKrnl,
  type UiCellValue,
  type UiDataSource,
  type UiDatabaseSnapshot,
} from '@/components/intelligent-ui';

/** Rows one view read returns at most (the core's cap). */
export const PAGE_ROWS = 500;
/** Pages of rows a page reads from one database: 5,000 rows. Past that it says so rather than add up part. */
export const MAX_PAGES = 10;

export type RowsPage = { rows: ViewResult['rows']; cursor: string | null; total: number };
export type DatabaseInfo = { _id: string; name: string; properties: Property[] };

/** One database as a page sees it: loading, gone (or out of reach), or its properties and rows. */
export type FeedState =
  | { status: 'loading' }
  | { status: 'gone' }
  | { status: 'ready'; snapshot: UiDatabaseSnapshot; total: number; truncated: boolean };

/** Builds a feed's state from what has loaded so far. Pure, for tests. */
export function feedState(
  database: DatabaseInfo | null | undefined,
  pages: (RowsPage | undefined)[],
  labels?: Record<string, string>,
): FeedState {
  if (database === null) return { status: 'gone' };
  if (!database || !pages.length || pages.some((p) => !p)) return { status: 'loading' };
  const loaded = pages as RowsPage[];
  const last = loaded[loaded.length - 1];
  const rows = loaded.flatMap((p) => p.rows) as {
    _id: string;
    values: Record<string, UiCellValue>;
    archived?: boolean;
  }[];
  return {
    status: 'ready',
    snapshot: snapshotFromKrnl(database, rows, labels),
    total: loaded[0].total,
    truncated: !!last.cursor,
  };
}

/** The data source the renderer reads: a database that is gone reads as missing, so its blocks offer a repair. */
export function sourceOf(feeds: Record<string, FeedState>): UiDataSource {
  return {
    getDatabase: (id) => {
      const feed = feeds[id];
      return feed?.status === 'ready' ? feed.snapshot : undefined;
    },
  };
}

/**
 * The pages a feed reads after page `index` reports `page`. One that ends with a cursor asks for the next,
 * up to the cap; one that ends without drops those after it. A reader that has gone (undefined) past the end
 * changes nothing. Pure, for tests.
 */
export function nextPages<P extends { cursor: string | null }>(
  all: (P | 'gone' | undefined)[],
  index: number,
  page: P | 'gone' | undefined,
) {
  if (all[index] === page || (page === undefined && index >= all.length)) return all;
  const next = all.slice();
  next[index] = page;
  if (page === undefined) return next;
  if (page !== 'gone' && page.cursor && index + 1 < MAX_PAGES) {
    while (next.length < index + 2) next.push(undefined);
  } else next.length = index + 1;
  return next;
}
