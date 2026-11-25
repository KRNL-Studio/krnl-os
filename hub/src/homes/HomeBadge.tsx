import { cn } from '@/lib/utils';
import { STATUS_LABEL, type HomeStatus } from './status';
import { HOST_LABEL, type HostType } from './types';

/** Where a home runs, as a quiet tag: Local, VPS or Cloud. */
export function HostBadge({ hostType, className }: { hostType: HostType; className?: string }) {
  return (
    <span
      data-host={hostType}
      className={cn(
        'inline-flex h-4.5 shrink-0 items-center rounded-sm border border-border px-1 font-mono text-2xs leading-none text-muted-foreground uppercase',
        className,
      )}
    >
      {HOST_LABEL[hostType]}
    </span>
  );
}

const DOT: Record<HomeStatus, string> = {
  online: 'bg-success-fg',
  offline: 'bg-status-blocked-fg',
  checking: 'bg-ink-400 animate-pulse',
};

/** Whether a home answers: green when it does, red when it does not, grey while it is asked. */
export function StatusDot({ status, className }: { status: HomeStatus; className?: string }) {
  return (
    <span
      className={cn('relative inline-flex size-2 shrink-0 rounded-full', DOT[status], className)}
      data-status={status}
      title={STATUS_LABEL[status]}
    >
      <span className="sr-only">{STATUS_LABEL[status]}</span>
    </span>
  );
}
