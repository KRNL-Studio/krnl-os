import { useEffect, useState, type ReactNode } from 'react';

/**
 * The three states of a page's data (docs/design/kernel-ui-spec.md 3.13). Nothing for the first 150 ms, then the
 * skeleton; the children once there is data; `empty` only for a result known to be empty, never while loading.
 * Errors are not its business: the query throws and PanelBoundary catches it.
 *
 * Contract from wave 2.0; wave 2c owns it.
 */
export type PaginatedStatus = 'LoadingFirstPage' | 'CanLoadMore' | 'LoadingMore' | 'Exhausted';

export type QueryStateProps<T> = {
  /** useQuery's result: undefined while loading. */
  data: T | undefined;
  /** usePaginatedQuery's status, when the data is a page. */
  status?: PaginatedStatus;
  /** Whether a result counts as empty. By default an empty array does. */
  isEmpty?: (data: T) => boolean;
  skeleton: ReactNode;
  empty: ReactNode;
  children: (data: T) => ReactNode;
};

/** How long a load may take before the skeleton shows, so a quick one never flashes. */
export const SKELETON_DELAY_MS = 150;

const defaultEmpty = (d: unknown) => Array.isArray(d) && d.length === 0;

export function QueryState<T>({ data, status, isEmpty = defaultEmpty, skeleton, empty, children }: QueryStateProps<T>) {
  const loading = data === undefined || status === 'LoadingFirstPage';
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setLate(true), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [loading]);
  if (loading) return late ? <>{skeleton}</> : null;
  return <>{isEmpty(data) ? empty : children(data)}</>;
}
