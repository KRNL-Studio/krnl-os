import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import './selection-bar.css';

/**
 * Floats over the bottom of a list while rows are checked, so the rows never move: how many, what
 * can be done to them, and Clear (KOB-52). The list's own box is its anchor, so give it a position.
 */
export function SelectionBar({
  count,
  label,
  children,
  onClear,
}: {
  count: number;
  /** What the checked things are, for screen readers: "Selected rows". */
  label: string;
  children?: ReactNode;
  onClear: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Toasts sit above the bar (selection-bar.css), so they need its height: on a phone it wraps onto more lines.
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const measure = () => document.body.style.setProperty('--selection-bar-h', `${bar.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      document.body.style.removeProperty('--selection-bar-h');
    };
  }, []);
  return (
    <div ref={ref} className="selection-bar" role="toolbar" aria-label={label}>
      <span className="selection-count tabular-nums" aria-live="polite">
        {count.toLocaleString('en-IN')} selected
      </span>
      {children}
      <Button
        size="icon-sm"
        variant="ghost"
        className="ml-auto"
        aria-label="Clear selection"
        title="Clear selection (Esc)"
        onClick={onClear}
      >
        <X />
      </Button>
    </div>
  );
}

/**
 * The bar for a list on a page that scrolls as a whole, such as Settings (KOB-147). It sits after the list, kept in
 * view at the bottom while the list runs past the screen, and takes its own room, so it never covers the last row.
 */
export function SelectionDock(props: Parameters<typeof SelectionBar>[0]) {
  return (
    <div className="selection-dock">
      <SelectionBar {...props} />
    </div>
  );
}

/**
 * A row's tick box (KOB-52), the system Checkbox: shown on hover or once any row is ticked; Shift ticks a range.
 * Every list that ticks rows uses this one, so they all look and answer the same.
 */
export function SelectCheck({
  checked,
  onCheck,
  className,
  ...named
}: (
  | {
      /** The row's name, for "Select Launch plan". */
      name: string;
      label?: undefined;
    }
  | {
      /** The whole name instead, when the row has no name of its own to say which it is (`rowAction`). */
      label: string;
      name?: undefined;
    }
) & {
  checked: boolean;
  onCheck: (range: boolean) => void;
  className?: string;
}) {
  return (
    <Checkbox
      className={cn('select-check', className)}
      aria-label={named.label ?? `Select ${named.name}`}
      checked={checked}
      // The click (or Space) that ticked it: Shift held ticks every row from the last one ticked.
      onCheckedChange={(_, { event }) => onCheck('shiftKey' in event && event.shiftKey === true)}
    />
  );
}

/**
 * The room a tick box takes, in a row that cannot be ticked (your own, a revoked key, a finished run), so its avatar and
 * name line up with the rows that can. It follows the box's size on a phone too (src/mobile.css).
 */
export function SelectCheckSpace() {
  return <span className="select-check-space block w-4 shrink-0" aria-hidden />;
}
