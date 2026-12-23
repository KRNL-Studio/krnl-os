import { useEffect, useState, type ReactNode } from 'react';

/**
 * The three states of a page's data, as one pattern (docs/design/kernel-ui-spec.md 3.13):
 *
 * - loading: nothing for the first 150 ms, so a quick load never flashes, then the skeleton in the final layout;
 * - empty: only for a result known to be empty, never while loading;
 * - data: the children, called with the data.
 *
 * Errors are not its business: the query throws and PanelBoundary catches it, so the header stays and the panel
 * says the page could not load. A missing record (`null`) counts as empty by default, so a record page passes its
 * NotFound as `empty`.
 *
 * ```tsx
 * <PageHeading title={title} actions={…} />
 * <QueryState data={issues} skeleton={<PageSkeleton kind="list" />} empty={<Empty line="No issues" />}>
 *   {(rows) => <PageBody><List …>{rows.map(…)}</List></PageBody>}
 * </QueryState>
 * ```
 */
export type PaginatedStatus = 'LoadingFirstPage' | 'CanLoadMore' | 'LoadingMore' | 'Exhausted';

export type QueryStateProps<T> = {
  /** useQuery's result: undefined while loading. For several queries, pass `whenAll(a, b)`. */
  data: T | undefined;
  /** usePaginatedQuery's status, when the data is a page. */
  status?: PaginatedStatus;
  /** Whether a result counts as empty. By default an empty array and `null` do. */
  isEmpty?: (data: T) => boolean;
  skeleton: ReactNode;
  empty: ReactNode;
  children: (data: NonNullable<T>) => ReactNode;
};

/** How long a load may take before the skeleton shows, so a quick one never flashes. */
export const SKELETON_DELAY_MS = 150;

/** The default empty test: no rows, or no record. */
export const isEmptyResult = (d: unknown) => d === null || (Array.isArray(d) && d.length === 0);

/** Whether a query (or a page of one) is still loading. Empty is never decided while this is true. */
export const isLoading = (data: unknown, status?: PaginatedStatus) => data === undefined || status === 'LoadingFirstPage';

/** How many are on screen. */
let showing = 0;

/**
 * True once `loading` has lasted SKELETON_DELAY_MS. For a screen that draws its own skeleton inside a layout it
 * already has (a side panel, a section of a page): show the skeleton when this is true, nothing before. One that
 * takes over from another, as when a page's code has come and its data has not, shows at once, so it does not blink.
 */
export function useSkeletonDelay(loading: boolean): boolean {
  const [late, setLate] = useState(() => loading && showing > 0);
  const shown = loading && late;
  useEffect(() => {
    if (!shown) return;
    showing++;
    return () => void showing--;
  }, [shown]);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setLate(true), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [loading]);
  return shown;
}

/**
 * Several queries as one: undefined while any of them loads, otherwise the results as a tuple. So a page that needs
 * a project and its issues still has one loading state, not two skeletons arriving one after the other.
 */
export function whenAll<T extends readonly unknown[]>(...results: T): { [K in keyof T]: Exclude<T[K], undefined> } | undefined {
  return results.some((r) => r === undefined) ? undefined : (results as { [K in keyof T]: Exclude<T[K], undefined> });
}

export function QueryState<T>({ data, status, isEmpty = isEmptyResult, skeleton, empty, children }: QueryStateProps<T>) {
  const loading = isLoading(data, status);
  const late = useSkeletonDelay(loading);
  if (loading) return late ? <>{skeleton}</> : null;
  const value = data as T;
  if (value === null || isEmpty(value)) return <>{empty}</>;
  return <>{children(value as NonNullable<T>)}</>;
}
