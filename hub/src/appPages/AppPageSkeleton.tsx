import { Card } from '@/components/ui/card';
import { Skeleton, barWidth } from '@/components/ui/skeleton';

/**
 * An App Page while it loads (spec 3.13): the shape most pages have, three number cards over a table, at the
 * blocks' own sizes, so the page does not jump when it arrives. `title` adds the 20/600 title row the route draws.
 */
export function AppPageSkeleton({ title = false, compact = false }: { title?: boolean; compact?: boolean }) {
  return (
    <div data-slot="app-page-skeleton" aria-busy className="flex min-w-0 flex-col">
      {title && (
        <div aria-hidden className="mb-6 flex h-8 items-center gap-2">
          <Skeleton className="size-5" />
          <Skeleton className="h-4 w-48" />
        </div>
      )}
      <div aria-hidden className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].slice(0, compact ? 2 : 3).map((i) => (
          <Card key={i} className="flex flex-col gap-3 p-4 max-sm:[&:nth-child(n+2)]:hidden">
            <Skeleton className="h-2.5" style={{ width: barWidth(i) }} />
            <Skeleton className="h-5.5 w-24" />
            <Skeleton className="h-2.25 w-16" />
          </Card>
        ))}
      </div>
      {!compact && (
        <Card aria-hidden className="mt-3 flex flex-col gap-0 p-4">
          <Skeleton className="mb-4 h-2.5 w-32" />
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex h-9 items-center gap-6">
              <Skeleton className="h-2.5" style={{ width: barWidth(i + 1) }} />
              <Skeleton className="ml-auto h-2.5 w-16" />
            </div>
          ))}
        </Card>
      )}
      <span className="sr-only">Loading the page</span>
    </div>
  );
}
