import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { cn } from '@/lib/utils';

/**
 * One tab stop for a short set of views. The ink indicator follows the selected
 * segment. Each segment keeps its accessible name when it shows only an icon.
 */
export type SegmentedItem<V extends string> = { value: V; label: string; accessibleName?: string; preview?: React.ReactNode; icon?: LucideIcon };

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
        'relative isolate shrink-0 items-stretch gap-0.5 rounded-lg bg-muted p-(--work-segment-inset)',
        block ? 'flex w-full' : 'inline-flex',
        className,
      )}
    >
      {box && (
        <span
          aria-hidden
          data-slot="segmented-indicator"
          className={cn(
            'absolute inset-y-(--work-segment-inset) left-0 -z-10 rounded-md bg-foreground',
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
            aria-label={item.accessibleName ?? (iconOnly ? item.label : undefined)}
            tabIndex={on || (chosen < 0 && i === 0) ? 0 : -1}
            data-slot="segment"
            onClick={() => !on && onValueChange(item.value)}
            onKeyDown={(e) => move(e, i)}
            className={cn(
              'inline-flex min-h-(--ui-hit) min-w-(--ui-hit) items-center justify-center gap-1.5 rounded-md text-sm font-medium whitespace-nowrap transition-colors duration-(--dur-fast) select-none hover:duration-0 [&_svg]:size-3.5 [&_svg]:shrink-0',
              iconOnly ? 'w-(--space-sm)' : 'px-(--space-small)',
              block && 'flex-1',
              on ? 'text-background' : 'text-muted-foreground hover:bg-fill-pressed hover:text-foreground',
              // Until the indicator is measured (and in tests), the chosen segment carries the ground itself.
              on && !box && 'bg-foreground',
            )}
          >
            {item.preview}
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
