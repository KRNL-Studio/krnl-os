import {
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleEllipsis,
  Inbox,
  SignalHigh,
  SignalLow,
  SignalMedium,
  AlertOctagon,
  Minus,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { PriorityGlyph, StatusGlyph } from '@/components/StatusGlyph';

export const STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS: Record<Status, { label: string; icon: typeof Circle; className: string; tone: BadgeTone }> = {
  triage: { label: 'Triage', icon: Inbox, className: 'text-info-fg', tone: 'info' },
  backlog: { label: 'Backlog', icon: CircleDashed, className: 'text-status-backlog-fg', tone: 'backlog' },
  todo: { label: 'Todo', icon: Circle, className: 'text-status-todo-fg', tone: 'todo' },
  in_progress: { label: 'In progress', icon: CircleDot, className: 'text-status-progress-fg', tone: 'progress' },
  in_review: { label: 'In review', icon: CircleEllipsis, className: 'text-status-review-fg', tone: 'review' },
  done: { label: 'Done', icon: CircleCheck, className: 'text-status-done-fg', tone: 'done' },
  canceled: { label: 'Canceled', icon: CircleSlash, className: 'text-status-backlog-fg', tone: 'backlog' },
};

export const PRIORITIES = [
  { value: 0, label: 'No priority', icon: Minus, className: 'text-muted-foreground' },
  { value: 1, label: 'Urgent', icon: AlertOctagon, className: 'text-danger-fg' },
  { value: 2, label: 'High', icon: SignalHigh, className: 'text-foreground' },
  { value: 3, label: 'Medium', icon: SignalMedium, className: 'text-foreground' },
  { value: 4, label: 'Low', icon: SignalLow, className: 'text-foreground' },
];

/** A status as a pill: the same shape and palette wherever a status is shown. */
export function StatusPill({ status, className }: { status: Status; className?: string }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone} className={className}>
      {s.label}
    </Badge>
  );
}

/** A status as its 14 px glyph (spec 3.15): the hue lives only inside the glyph. */
export function StatusIcon({ status, className }: { status: Status; className?: string }) {
  return <StatusGlyph s={status} label={STATUS[status].label} className={className} />;
}

/** A stored priority as a known level. Anything else (written before the server refused bad values) shows as none. */
export function priorityOf(priority: number): number {
  return Number.isInteger(priority) && priority >= 0 && priority < PRIORITIES.length ? priority : 0;
}

/** A priority as its 14 px glyph: three bars, or the urgent square. */
export function PriorityIcon({ priority, className }: { priority: number; className?: string }) {
  return <PriorityGlyph p={priorityOf(priority)} className={className} />;
}

/** A calendar day as YYYY-MM-DD in the viewer's own zone (toISOString would give the UTC day). */
const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Done and cancelled: no longer due, so never overdue. */
export const isClosed = (status: string) => status === 'done' || status === 'canceled';

/** "Today", "Tomorrow", "22 Sep" in the viewer's own order, and whether it is overdue: an open issue
 * due before today. */
export function dueText(date: string, closed: boolean, now = new Date()): { label: string; overdue: boolean } {
  const t = localDay(now);
  const tomorrow = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const d = new Date(date + 'T00:00:00');
  const label =
    date === t
      ? 'Today'
      : date === tomorrow
        ? 'Tomorrow'
        : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return { label, overdue: !closed && date < t };
}

/** An issue's due date, and overdue in red while it is still open. */
export function DueLabel({ date, status }: { date: string; status: string }) {
  const { label, overdue } = dueText(date, isClosed(status));
  return (
    <span className={cn('text-xs whitespace-nowrap', overdue ? 'text-danger-fg' : 'text-subtle-foreground')}>
      {overdue ? `Overdue · ${label}` : label}
    </span>
  );
}

/** The server refuses longer labels, or more of them (convex/issues.ts). */
export const LABEL_MAX = 30;
export const LABELS_MAX = 10;
