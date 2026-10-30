import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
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
  return (
    <div className="selection-bar" role="toolbar" aria-label={label}>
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

/** A row's tick box (KOB-52): shown on hover or once any row is ticked; Shift ticks a range. */
export function SelectCheck({
  name,
  checked,
  onCheck,
  className,
}: {
  /** The row's name, for "Select Launch plan". */
  name: string;
  checked: boolean;
  onCheck: (range: boolean) => void;
  className?: string;
}) {
  return (
    <input
      type="checkbox"
      className={className ? `select-check ${className}` : 'select-check'}
      aria-label={`Select ${name}`}
      checked={checked}
      onChange={() => undefined}
      onClick={(e) => onCheck(e.shiftKey)}
    />
  );
}
