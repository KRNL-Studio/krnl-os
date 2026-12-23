import { Skeleton, barWidth } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { ViewType } from '../../shared/databases';

/**
 * A view's rows while they load, in the view's own shape (docs/design/kernel-ui-spec.md 3.13): a table's 32 px header
 * and 36 px rows split by hairlines, a board's columns of cards, or a gallery's cards. Widths follow the row index.
 */
export function ViewSkeleton({ type = 'table', className }: { type?: ViewType; className?: string }) {
  if (type === 'board' || type === 'gallery')
    return (
      <div role="status" className={cn('db-skeleton flex gap-3 overflow-hidden', className)}>
        <span className="sr-only">Loading the view</span>
        {Array.from({ length: 4 }, (_, column) => (
          <div key={column} aria-hidden className="flex w-64 shrink-0 flex-col gap-2">
            {type === 'board' && (
              <div className="flex h-8 items-center">
                <Skeleton className="h-2.5" style={{ width: 64 + column * 12 }} />
              </div>
            )}
            {Array.from({ length: type === 'board' ? 3 - (column % 2) : 1 }, (_, n) => (
              <div key={n} className="flex h-24 flex-col gap-3 rounded-lg border border-border p-3">
                <Skeleton className="h-2.5" style={{ width: barWidth(column + n + 2) }} />
                <Skeleton className="h-2" style={{ width: barWidth(column + n) }} />
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  const columns = type === 'list' ? [1] : [1, 0.6, 0.6, 0.5, 0.5];
  return (
    <div role="status" className={cn('db-skeleton', className)}>
      <span className="sr-only">Loading the view</span>
      <div aria-hidden>
        {type !== 'list' && (
          <div className="flex h-8 items-center gap-6 border-b border-border-strong">
            {columns.map((w, i) => (
              <span key={i} className="flex" style={{ width: `${w * 15}rem` }}>
                <Skeleton className="h-2" style={{ width: 40 + i * 6 }} />
              </span>
            ))}
          </div>
        )}
        {Array.from({ length: 8 }, (_, row) => (
          <div key={row} className="flex h-9 items-center gap-6 border-b border-border">
            {columns.map((w, i) => (
              <span key={i} className="flex" style={{ width: `${w * 15}rem` }}>
                <Skeleton className="h-2.5" style={{ width: barWidth(row + i) }} />
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
