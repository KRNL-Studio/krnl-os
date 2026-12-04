import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { cn } from '@/lib/utils';

/**
 * A choice of two to five views (docs/design/kernel-ui-spec.md 3.7): a 28 px track on --fill-hover with a 2 px inset,
 * 24 px segments at 13/500 text-2, and the chosen one on the card ground (--ink-200 in dark) with --elev-1 and text-1.
 * The chosen ground is one indicator that slides between segments over --dur-base.
 *
 * A radiogroup with one tab stop: the arrow keys, Home and End move the choice. Icon-only segments are 28 x 24 and
 * carry a Hint with their label, which is also their accessible name.
 *
 * Phone (mobile.css, section 2e): a 44 px track with 40 px segments. `block` makes it fill its container with equal
 * segments, as it does inside the Display popover.
 */
export type SegmentedItem<V extends string> = { value: V; label: string; icon?: LucideIcon };

export type SegmentedControlProps<V extends string> = {
  'value': V;
  'onValueChange': (value: V) => void;
  'items': SegmentedItem<V>[];
  /** Icons only, each with its label as the accessible name and a Hint. */
  'iconOnly'?: boolean;
  /** Fill the container's width, segments sharing it equally. */
  'block'?: boolean;
  'aria-label'?: string;
  'className'?: string;
};

/** Where the indicator sits: the chosen segment's box inside the track, or null before it is measured. */
type Box = { left: number; width: number };

export function SegmentedControl<V extends string>({
  value,
  onValueChange,
  items,
  iconOnly,
  block,
  className,
  ...rest
}: SegmentedControlProps<V>) {
  const track = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box | null>(null);
  // The first placement does not slide in from nowhere: the indicator moves only once it has been placed.
  const [placed, setPlaced] = useState(false);
  const chosen = items.findIndex((i) => i.value === value);

  const measure = useCallback(() => {
    const el = track.current?.querySelectorAll<HTMLElement>('[role=radio]')[chosen];
    if (!el) return setBox(null);
    const next = { left: el.offsetLeft, width: el.offsetWidth };
    setBox((b) => (b && b.left === next.left && b.width === next.width ? b : next));
  }, [chosen]);

  useLayoutEffect(measure, [measure, items.length, iconOnly, block]);

  // Fonts arriving, a phone rotating or the popover opening all change the segments' widths.
  useLayoutEffect(() => {
    const el = track.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  useLayoutEffect(() => {
    if (box && !placed) {
      const id = requestAnimationFrame(() => setPlaced(true));
      return () => cancelAnimationFrame(id);
    }
  }, [box, placed]);

  const move = (e: KeyboardEvent, from: number) => {
    const last = items.length - 1;
    const keys: Record<string, number> = {
      ArrowRight: from === last ? 0 : from + 1,
      ArrowDown: from === last ? 0 : from + 1,
      ArrowLeft: from === 0 ? last : from - 1,
      ArrowUp: from === 0 ? last : from - 1,
      Home: 0,
      End: last,
    };
    const next = keys[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (next !== from) onValueChange(items[next].value);
    track.current?.querySelectorAll<HTMLElement>('[role=radio]')[next]?.focus();
  };

  return (
    <div
      ref={track}
      role="radiogroup"
      aria-label={rest['aria-label']}
      data-slot="segmented"
      data-block={block ? '' : undefined}
      className={cn(
        'relative isolate h-7 shrink-0 items-center gap-0.5 rounded-md bg-fill-hover p-0.5',
        block ? 'flex w-full' : 'inline-flex',
        className,
      )}
    >
      {box && (
        <span
          aria-hidden
          data-slot="segmented-indicator"
          className={cn(
            'absolute inset-y-0.5 left-0 -z-10 rounded-xs bg-card shadow-raised dark:bg-ink-200',
            placed && 'transition-[translate,width] duration-(--dur-base) ease-out',
          )}
          style={{ width: box.width, translate: `${box.left}px 0` }}
        />
      )}
      {items.map((item, i) => {
        const on = i === chosen;
        const Icon = item.icon;
        const segment = (
          <button
            key={item.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={iconOnly ? item.label : undefined}
            tabIndex={on || (chosen < 0 && i === 0) ? 0 : -1}
            data-slot="segment"
            onClick={() => !on && onValueChange(item.value)}
            onKeyDown={(e) => move(e, i)}
            className={cn(
              'inline-flex h-6 min-w-0 items-center justify-center gap-1.5 rounded-xs text-sm font-medium whitespace-nowrap transition-colors duration-(--dur-fast) select-none hover:duration-0 [&_svg]:size-3.5 [&_svg]:shrink-0',
              iconOnly ? 'w-7' : 'px-2',
              block && 'flex-1',
              on ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
              // Until the indicator is measured (and in tests), the chosen segment carries the ground itself.
              on && !box && 'bg-card shadow-raised dark:bg-ink-200',
            )}
          >
            {Icon && <Icon aria-hidden />}
            {!iconOnly && <span className="truncate">{item.label}</span>}
          </button>
        );
        return iconOnly ? (
          <Hint key={item.value} label={item.label}>
            {segment}
          </Hint>
        ) : (
          segment
        );
      })}
    </div>
  );
}
