import { Skeleton } from '@/components/ui/skeleton';
import { useSkeletonDelay } from '@/shell/QueryState';

/** A page's text while it or its editor loads: three lines at the column's width. */
export function BodySkeleton() {
  if (!useSkeletonDelay(true)) return null;
  return (
    <div role="status" aria-label="Loading the page" className="docs-line grid gap-3">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}
