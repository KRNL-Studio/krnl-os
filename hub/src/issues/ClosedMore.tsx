import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { CLOSED_PAGE } from '@/lib/opens';
import type { api } from '../../shared/api';
import type { Status } from './meta';

export type Columns = NonNullable<FunctionReturnType<typeof api.issues.list>>['columns'];

/**
 * Done and Canceled show their most recently closed issues first. When there are more, it says how many are shown
 * of how many, and loads the next ones on request.
 */
export function closedMore(status: Status, columns: Columns, onMore: () => void, sorted?: boolean) {
  if (status !== 'done' && status !== 'canceled') return undefined;
  const c = columns[status];
  const more = c.shown < c.total;
  if (!more && !c.capped) return undefined;
  if (!more) return <>Latest {c.shown.toLocaleString()} only</>;
  return (
    <>
      Latest {c.shown.toLocaleString()} of {c.total.toLocaleString()}
      {c.capped ? '+' : ''}
      {sorted && ', sorted among these'}
      <Button variant="ghost" onClick={onMore}>
        Show {Math.min(CLOSED_PAGE, c.total - c.shown || CLOSED_PAGE).toLocaleString()} more
      </Button>
    </>
  );
}

/** A group's count. A closed one not loaded in full says how many there are in all. */
export function countOf(status: Status, shown: number, columns: Columns) {
  if (status !== 'done' && status !== 'canceled') return shown.toLocaleString();
  const c = columns[status];
  if (c.shown >= c.total && !c.capped) return shown.toLocaleString();
  return `${shown.toLocaleString()} of ${c.total.toLocaleString()}${c.capped ? '+' : ''}`;
}
