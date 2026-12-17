import { isMac } from '@/lib/keys';
import { cn } from '@/lib/utils';
import { STATUS_LABEL, type HomeStatus } from './status';
import { HOST_LABEL, isRemote, type HostType, type WorkspaceHome } from './types';

/** The name a home goes by: this machine's own core is "This Mac" or "This computer" (spec 4.2, 6.6). */
export function homeLabel(home: WorkspaceHome, mac = isMac): string {
  if (isRemote(home)) return home.name;
  return mac ? 'This Mac' : 'This computer';
}

/** The way back from another home to this machine's own. */
export const BACK_TO_LOCAL = `Back to ${isMac ? 'this Mac' : 'this computer'}`;

/** Whether a home's name already says where it runs, so a badge beside it would say it twice: "This Mac" is
 *  local by its name, and so are "KRNL Cloud" and "Work VPS". */
export function saysHost(label: string, hostType: HostType): boolean {
  if (hostType === 'local') return true;
  // Letters and digits of any script end a word, so "Cloudé" and "VPScan" do not say it and "my-vps" does.
  return new RegExp(`(?<![\\p{L}\\p{N}])${HOST_LABEL[hostType]}(?![\\p{L}\\p{N}])`, 'iu').test(label);
}

/**
 * Where a home runs, as a quiet tag: Local, VPS or Cloud, in sentence case and the sans face (spec 2.8: no uppercase
 * labels, mono only for machine facts). Given the `label` it sits beside, it shows only when that name does not
 * already say so.
 */
export function HostBadge({ hostType, label, className }: { hostType: HostType; label?: string; className?: string }) {
  if (label !== undefined && saysHost(label, hostType)) return null;
  return (
    <span
      data-host={hostType}
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded-xs border border-border px-1 text-2xs leading-none text-muted-foreground',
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
