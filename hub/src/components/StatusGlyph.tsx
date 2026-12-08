import { cn } from '@/lib/utils';

/**
 * The glyphs a row's lead shows (docs/design/kernel-ui-spec.md 3.15 and 2.5). Status hues live only inside these
 * glyphs: a status is never a free-standing dot or a tinted pill in a list. Both are 14 px, drawn on a 14 unit box
 * so they sit crisp at 1x and 2x, and colour by `currentColor` so the row's lift rule reaches them.
 */

/** Issue statuses as stored (`issues/meta.ts`), plus the short names the spec uses. */
export type StatusKind =
  | 'triage'
  | 'backlog'
  | 'todo'
  | 'progress'
  | 'review'
  | 'done'
  | 'canceled'
  | 'in_progress'
  | 'in_review';

const NAME: Record<StatusKind, string> = {
  triage: 'Triage',
  backlog: 'Backlog',
  todo: 'Todo',
  progress: 'In progress',
  in_progress: 'In progress',
  review: 'In review',
  in_review: 'In review',
  done: 'Done',
  canceled: 'Canceled',
};

const HUE: Record<StatusKind, string> = {
  triage: 'text-status-info-fg',
  backlog: 'text-status-backlog-fg',
  todo: 'text-status-todo-fg',
  progress: 'text-status-progress-fg',
  in_progress: 'text-status-progress-fg',
  review: 'text-status-review-fg',
  in_review: 'text-status-review-fg',
  done: 'text-status-done-fg',
  canceled: 'text-status-backlog-fg',
};

/** The label a status reads as, for the text-2 word beside a glyph. */
export function statusName(s: StatusKind): string {
  return NAME[s];
}

/** A pie wedge from 12 o'clock, clockwise, as a fraction of the circle, inside the 14 unit ring. */
function wedge(fraction: number, r = 3.5): string {
  const a = fraction * 2 * Math.PI;
  const x = 7 + r * Math.sin(a);
  const y = 7 - r * Math.cos(a);
  return `M7 7 L7 ${7 - r} A${r} ${r} 0 ${fraction > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)} Z`;
}

/**
 * A 14 px status ring in the status hue: Backlog dashed, Todo empty, In progress half full, In review three quarters,
 * Done a filled disc with a check, Canceled a filled disc with a cross, Triage a ring round a dot.
 */
export function StatusGlyph({ s, className, label }: { s: StatusKind; className?: string; label?: string }) {
  const name = label ?? NAME[s];
  return (
    <svg
      viewBox="0 0 14 14"
      width="14"
      height="14"
      role="img"
      aria-label={name}
      data-slot="status-glyph"
      data-status={s}
      className={cn('size-3.5 shrink-0', HUE[s], className)}
      fill="none"
    >
      {s === 'done' || s === 'canceled' ? (
        <>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          {s === 'done' ? (
            <path d="M4.4 7.2 6.2 9 9.7 5.2" stroke="var(--background)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            <path d="M5 5 9 9M9 5 5 9" stroke="var(--background)" strokeWidth="1.5" strokeLinecap="round" />
          )}
        </>
      ) : (
        <>
          <circle
            cx="7"
            cy="7"
            r="5.75"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray={s === 'backlog' ? '2.26 1.35' : undefined}
          />
          {(s === 'progress' || s === 'in_progress') && <path d={wedge(0.5)} fill="currentColor" />}
          {(s === 'review' || s === 'in_review') && <path d={wedge(0.75)} fill="currentColor" />}
          {s === 'triage' && <circle cx="7" cy="7" r="2" fill="currentColor" />}
        </>
      )}
    </svg>
  );
}

/** Priorities as stored: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export type Priority = 0 | 1 | 2 | 3 | 4;

const PRIORITY_NAME = ['No priority', 'Urgent', 'High', 'Medium', 'Low'] as const;

/** How many of the three bars are filled for each priority. */
const FILLED: Record<number, number> = { 2: 3, 3: 2, 4: 1 };

export function priorityName(p: number): string {
  return PRIORITY_NAME[Number.isInteger(p) && p >= 0 && p <= 4 ? p : 0];
}

/**
 * Three 2 px bars, rising: text-3, with the filled ones text-1. Urgent is a 14 px --danger-fg square with a "!".
 * No priority is three short dashes in text-3. Anything else stored reads as no priority.
 */
export function PriorityGlyph({ p, className }: { p: number; className?: string }) {
  const level = Number.isInteger(p) && p >= 0 && p <= 4 ? p : 0;
  const name = PRIORITY_NAME[level];
  if (level === 1)
    return (
      <svg viewBox="0 0 14 14" width="14" height="14" role="img" aria-label={name} data-slot="priority-glyph" data-priority={1} className={cn('size-3.5 shrink-0 text-danger-fg', className)}>
        <rect x="0.75" y="0.75" width="12.5" height="12.5" rx="3" fill="currentColor" />
        <path d="M7 3.6v4.1" stroke="var(--background)" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="7" cy="10.1" r="0.95" fill="var(--background)" />
      </svg>
    );
  const filled = FILLED[level] ?? 0;
  const bars = [
    { x: 1.5, h: 5 },
    { x: 6, h: 8 },
    { x: 10.5, h: 11 },
  ];
  return (
    <svg viewBox="0 0 14 14" width="14" height="14" role="img" aria-label={name} data-slot="priority-glyph" data-priority={level} className={cn('size-3.5 shrink-0', className)}>
      {level === 0
        ? bars.map((b) => <rect key={b.x} x={b.x} y="6.25" width="2" height="1.5" rx="0.5" className="fill-current text-subtle-foreground" />)
        : bars.map((b, i) => (
            <rect
              key={b.x}
              x={b.x}
              y={12.5 - b.h}
              width="2"
              height={b.h}
              rx="0.5"
              className={cn('fill-current', i < filled ? 'text-foreground' : 'text-subtle-foreground opacity-40')}
            />
          ))}
    </svg>
  );
}
