import { dueDay, dueName } from '@/lib/dates';
import { PriorityGlyph, StatusGlyph } from '@/components/StatusGlyph';

export const STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
export type Status = (typeof STATUSES)[number];
/** A list's groups, what moves now first. */
export const LIST_ORDER: readonly Status[] = ['triage', 'in_progress', 'in_review', 'todo', 'backlog', 'done', 'canceled'];

export const STATUS: Record<Status, { label: string }> = {
  triage: { label: 'Triage' },
  backlog: { label: 'Backlog' },
  todo: { label: 'To do' },
  in_progress: { label: 'In progress' },
  in_review: { label: 'In review' },
  done: { label: 'Done' },
  canceled: { label: 'Canceled' },
};

export const PRIORITIES = ['No priority', 'Urgent', 'High', 'Medium', 'Low'].map((label, value) => ({ value, label }));

/** Rows by their issue's status, each lot in the order it came. */
export function byStatus<R extends { issue: { status: Status } }>(rows: readonly R[]): Map<Status, R[]> {
  const by = new Map<Status, R[]>();
  for (const r of rows) {
    const own = by.get(r.issue.status);
    if (own) own.push(r);
    else by.set(r.issue.status, [r]);
  }
  return by;
}

/** A priority in a sentence. */
export const priorityWords = (level: number) =>
  ['no priority', 'urgent', 'high priority', 'medium priority', 'low priority'][priorityOf(level)];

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

/** A due date in a sentence or at the end of a row: "Friday" inside a week, "overdue 12 Dec" once it is late. */
export function dueWords(date: string, closed: boolean, now = new Date()): { text: string; overdue: boolean } {
  const day = new Date(date + 'T00:00:00');
  const overdue = !closed && date < localDay(now);
  return { text: overdue ? `overdue ${dueDay(day, now)}` : dueName(day, now), overdue };
}

/** The server refuses longer labels, or more of them (convex/issues.ts). */
export const LABEL_MAX = 30;
export const LABELS_MAX = 10;
