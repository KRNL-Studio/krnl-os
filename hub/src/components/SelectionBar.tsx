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
