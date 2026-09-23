import { Circle, CircleCheck, CircleDashed, CircleDot, CircleSlash, CircleEllipsis, SignalHigh, SignalLow, SignalMedium, AlertOctagon, Minus } from 'lucide-react';
import { cn } from '@/lib/utils';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS: Record<Status, { label: string; icon: typeof Circle; className: string }> = {
  backlog: { label: 'Backlog', icon: CircleDashed, className: 'text-muted-foreground' },
  todo: { label: 'Todo', icon: Circle, className: 'text-foreground/70' },
  in_progress: { label: 'In progress', icon: CircleDot, className: 'text-amber-600 dark:text-amber-400' },
  in_review: { label: 'In review', icon: CircleEllipsis, className: 'text-sky-600 dark:text-sky-400' },
  done: { label: 'Done', icon: CircleCheck, className: 'text-emerald-600 dark:text-emerald-400' },
  canceled: { label: 'Canceled', icon: CircleSlash, className: 'text-muted-foreground' },
};

export const PRIORITIES = [
  { value: 0, label: 'No priority', icon: Minus, className: 'text-muted-foreground' },
  { value: 1, label: 'Urgent', icon: AlertOctagon, className: 'text-red-600 dark:text-red-400' },
  { value: 2, label: 'High', icon: SignalHigh, className: 'text-foreground' },
  { value: 3, label: 'Medium', icon: SignalMedium, className: 'text-foreground' },
  { value: 4, label: 'Low', icon: SignalLow, className: 'text-foreground' },
];

export function StatusIcon({ status, className }: { status: Status; className?: string }) {
  const s = STATUS[status];
  return <s.icon className={cn('size-4 shrink-0', s.className, className)} aria-label={s.label} role="img" />;
}

export function PriorityIcon({ priority, className }: { priority: number; className?: string }) {
  const p = PRIORITIES[priority] ?? PRIORITIES[0];
  return <p.icon className={cn('size-4 shrink-0', p.className, className)} aria-label={p.label} role="img" />;
}

/** "Today", "Tomorrow", "Mon 22 Sep" and overdue in red. */
export function DueLabel({ date, done }: { date: string; done?: boolean }) {
  const today = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const t = iso(today);
  const tomorrow = iso(new Date(today.getTime() + 86400000));
  const overdue = !done && date < t;
  const d = new Date(date + 'T00:00:00');
  const label = date === t ? 'Today' : date === tomorrow ? 'Tomorrow' : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return <span className={cn('text-xs', overdue ? 'font-medium text-red-600 dark:text-red-400' : 'text-muted-foreground')}>{overdue ? `Overdue · ${label}` : label}</span>;
}
