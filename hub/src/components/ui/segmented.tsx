import { useRef, type KeyboardEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * A choice of two to five views (docs/design/kernel-ui-spec.md 3.7): a 28 px track on --fill-hover, 24 px segments,
 * the chosen one on the card ground with --elev-1. A radiogroup; the arrow keys move the choice.
 *
 * Contract from wave 2.0 with a plain working fallback; wave 2e owns it and adds the sliding indicator and the
 * phone track.
 */
export type SegmentedItem<V extends string> = { value: V; label: string; icon?: LucideIcon };

export type SegmentedControlProps<V extends string> = {
  value: V;
  onValueChange: (value: V) => void;
  items: SegmentedItem<V>[];
  /** Icons only, each with its label as the accessible name (and a Hint, from wave 2e). */
  iconOnly?: boolean;
  'aria-label'?: string;
  className?: string;
};

export function SegmentedControl<V extends string>({ value, onValueChange, items, iconOnly, className, ...rest }: SegmentedControlProps<V>) {
  const ref = useRef<HTMLDivElement>(null);
  const move = (e: KeyboardEvent, from: number) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (from + step + items.length) % items.length;
    onValueChange(items[next].value);
    ref.current?.querySelectorAll<HTMLElement>('[role=radio]')[next]?.focus();
  };
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={rest['aria-label']}
      data-slot="segmented"
      className={cn('inline-flex h-7 items-center gap-0.5 rounded-md bg-fill-hover p-0.5', className)}
    >
      {items.map((item, i) => {
        const on = item.value === value;
        const Icon = item.icon;
        return (
          <button
            key={item.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={iconOnly ? item.label : undefined}
            tabIndex={on ? 0 : -1}
            onClick={() => onValueChange(item.value)}
            onKeyDown={(e) => move(e, i)}
            className={cn(
              'inline-flex h-6 items-center justify-center gap-1.5 rounded-xs text-sm font-medium transition-colors duration-(--dur-fast) select-none hover:duration-0',
              iconOnly ? 'w-7' : 'px-2',
              on ? 'bg-card text-foreground shadow-raised dark:bg-ink-200' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {Icon && <Icon className="size-3.5" aria-hidden />}
            {!iconOnly && item.label}
          </button>
        );
      })}
    </div>
  );
}
