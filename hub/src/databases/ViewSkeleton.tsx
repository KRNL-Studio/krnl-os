import type { ViewType } from '../../shared/databases';

export function ViewSkeleton({ type = 'table' }: { type?: ViewType }) {
  return (
    <div className={`db-view-skeleton db-view-skeleton-${type}`} role="status" aria-label="Loading database view">
      <span className="sr-only">Loading database view…</span>
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="db-skeleton-row animate-pulse">
          <span />
          <span />
          <span />
        </div>
      ))}
    </div>
  );
}
