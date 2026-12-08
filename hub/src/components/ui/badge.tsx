import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * The one pill for status and labels. `tone` picks the hue; `variant` picks the shape:
 * `soft` is a tinted pill with a dot (status), `outline` a neutral bordered tag (step, kind, label).
 * Status tones use the status palette; teal, orange and pink are for database select options only.
 * `accent` is a stronger neutral (a decision, an approved draft), not orange: orange is for what waits on you.
 */
export const BADGE_TONES = [
  'neutral',
  'accent',
  'info',
  'backlog',
  'todo',
  'progress',
  'review',
  'done',
  'blocked',
  'teal',
  'orange',
  'pink',
] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

const badgeVariants = cva(
  'inline-flex h-5 w-fit shrink-0 items-center gap-1.5 rounded-full px-2 text-xs leading-4 font-medium whitespace-nowrap tabular-nums select-none [&>svg]:size-3! [&>svg]:shrink-0',
  {
    variants: {
      tone: {
        neutral: '',
        accent: '',
        info: '',
        backlog: '',
        todo: '',
        progress: '',
        review: '',
        done: '',
        blocked: '',
        teal: '',
        orange: '',
        pink: '',
      },
      variant: {
        soft: '',
        outline: 'rounded-xs border bg-transparent px-1.5 font-normal',
      },
    },
    compoundVariants: [
      { variant: 'soft', tone: 'neutral', className: 'bg-ink-100 text-ink-700' },
      { variant: 'soft', tone: 'accent', className: 'bg-accent text-accent-foreground' },
      { variant: 'soft', tone: 'info', className: 'bg-info-bg text-info-fg' },
      { variant: 'soft', tone: 'backlog', className: 'bg-status-backlog-bg text-status-backlog-fg' },
      { variant: 'soft', tone: 'todo', className: 'bg-status-todo-bg text-status-todo-fg' },
      { variant: 'soft', tone: 'progress', className: 'bg-status-progress-bg text-status-progress-fg' },
      { variant: 'soft', tone: 'review', className: 'bg-status-review-bg text-status-review-fg' },
      { variant: 'soft', tone: 'done', className: 'bg-status-done-bg text-status-done-fg' },
      { variant: 'soft', tone: 'blocked', className: 'bg-status-blocked-bg text-status-blocked-fg' },
      { variant: 'soft', tone: 'teal', className: 'bg-hue-teal-bg text-hue-teal-fg' },
      { variant: 'soft', tone: 'orange', className: 'bg-hue-orange-bg text-hue-orange-fg' },
      { variant: 'soft', tone: 'pink', className: 'bg-hue-pink-bg text-hue-pink-fg' },
      { variant: 'outline', tone: 'neutral', className: 'border-border-strong text-muted-foreground' },
      { variant: 'outline', tone: 'accent', className: 'border-foreground/30 text-foreground' },
      { variant: 'outline', tone: 'info', className: 'border-info-fg/30 text-info-fg' },
      { variant: 'outline', tone: 'backlog', className: 'border-status-backlog-fg/30 text-status-backlog-fg' },
      { variant: 'outline', tone: 'todo', className: 'border-status-todo-fg/30 text-status-todo-fg' },
      { variant: 'outline', tone: 'progress', className: 'border-status-progress-fg/30 text-status-progress-fg' },
      { variant: 'outline', tone: 'review', className: 'border-status-review-fg/30 text-status-review-fg' },
      { variant: 'outline', tone: 'done', className: 'border-status-done-fg/30 text-status-done-fg' },
      { variant: 'outline', tone: 'blocked', className: 'border-status-blocked-fg/30 text-status-blocked-fg' },
      { variant: 'outline', tone: 'teal', className: 'border-hue-teal-fg/30 text-hue-teal-fg' },
      { variant: 'outline', tone: 'orange', className: 'border-hue-orange-fg/30 text-hue-orange-fg' },
      { variant: 'outline', tone: 'pink', className: 'border-hue-pink-fg/30 text-hue-pink-fg' },
    ],
    defaultVariants: {
      tone: 'neutral',
      variant: 'soft',
    },
  },
);

/** The dot that leads a soft pill; it takes the pill's text colour. */
const dotTone: Partial<Record<BadgeTone, string>> = {
  neutral: 'bg-ink-500',
  accent: 'bg-foreground',
  info: 'bg-info-fg',
  backlog: 'bg-status-backlog-fg',
  todo: 'bg-status-todo-fg',
  progress: 'bg-status-progress-fg',
  review: 'bg-status-review-fg',
  done: 'bg-status-done-fg',
  blocked: 'bg-status-blocked-fg',
  teal: 'bg-hue-teal-fg',
  orange: 'bg-hue-orange-fg',
  pink: 'bg-hue-pink-fg',
};

function Badge({
  className,
  tone = 'neutral',
  variant = 'soft',
  dot,
  children,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { dot?: boolean }) {
  const showDot = dot ?? (variant === 'soft' && tone !== 'neutral' && tone !== 'accent');
  return (
    <span data-slot="badge" data-tone={tone} data-variant={variant} className={cn(badgeVariants({ tone, variant }), className)} {...props}>
      {showDot && <span className={cn('size-1.5 shrink-0 rounded-full', dotTone[tone ?? 'neutral'])} aria-hidden />}
      {children}
    </span>
  );
}

export { Badge, badgeVariants };
