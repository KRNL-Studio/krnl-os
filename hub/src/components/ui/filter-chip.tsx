import { useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { FilterOp } from '@/lib/filters';

/**
 * A filter that is set (docs/design/kernel-ui-spec.md 3.6): one 24 px chip with a --border-strong edge, cut by
 * --border hairlines into field (12/400 text-3), operator (12/400 text-3), value (12/500 text-1, two values then
 * "+n") and a 24 px remove. Hovering a segment fills it; clicking one opens that segment's picker, when the chip is
 * given one in `pickers`, or calls `onEdit`.
 *
 * Phone (mobile.css, section 2e): a 32 px face, each segment 44 px tall to the touch.
 */
export type { FilterOp };
export type FilterChipSegment = 'field' | 'op' | 'value';

/** Up to two values, then "+n". */
export function chipValue(values: string[]): string {
  if (values.length <= 2) return values.join(', ');
  return `${values.slice(0, 2).join(', ')} +${values.length - 2}`;
}

/** What a picker gets: a way to close itself once a choice is made. */
export type ChipPicker = (close: () => void) => ReactNode;

export type FilterChipProps = {
  field: string;
  op: FilterOp;
  /** The values' labels, as they should read. */
  values: string[];
  /** Pickers that open under their segment. The field segment opens the value picker. */
  pickers?: { op?: ChipPicker; value?: ChipPicker };
  /** Called for a segment that has no picker. */
  onEdit?: (segment: FilterChipSegment) => void;
  onRemove: () => void;
  className?: string;
};

const segment =
  'filter-chip-segment relative inline-flex h-full min-w-0 items-center px-(--space-small) transition-colors focus-visible:z-10 focus-visible:-outline-offset-2 duration-(--dur-fast) hover:bg-fill-hover hover:duration-0 aria-expanded:bg-fill-selected';

export function FilterChip({ field, op, values, pickers, onEdit, onRemove, className }: FilterChipProps) {
  // Field and value open the same picker; the segment clicked is its anchor.
  const [open, setOpen] = useState<FilterChipSegment | null>(null);
  const text = op === 'contains' ? values.map((v) => `‘${v}’`) : values;
  const shown = chipValue(text);

  const part = (seg: FilterChipSegment, picker: 'op' | 'value', look: string, label: ReactNode, name: string) => {
    const pick = pickers?.[picker];
    const button = (
      <button
        type="button"
        data-segment={seg}
        aria-label={name}
        className={cn(segment, look)}
        onClick={pick ? undefined : () => onEdit?.(seg)}
      >
        {label}
      </button>
    );
    if (!pick) return button;
    return (
      <Popover open={open === seg} onOpenChange={(v) => setOpen(v ? seg : null)}>
        <PopoverTrigger render={button} />
        <PopoverContent align="start" className="w-60 gap-0 overflow-hidden p-0">
          {pick(() => setOpen(null))}
        </PopoverContent>
      </Popover>
    );
  };

  return (
    <span
      role="group"
      aria-label={`${field} ${op} ${shown}`}
      data-slot="filter-chip"
      className={cn(
        'inline-flex h-(--space-xs) max-w-full shrink-0 items-stretch divide-x divide-border rounded-md border border-border-strong text-xs select-none',
        '[&>*:first-child]:rounded-l-xs [&>*:last-child]:rounded-r-xs',
        className,
      )}
    >
      {part(
        'field',
        'value',
        'shrink-0 text-subtle-foreground hover:text-muted-foreground',
        field,
        `Change ${field} values`,
      )}
      {part(
        'op',
        'op',
        'shrink-0 text-subtle-foreground hover:text-muted-foreground',
        op,
        `Change how ${field} matches, now ${op}`,
      )}
      {part(
        'value',
        'value',
        'font-medium text-foreground',
        <span className="max-w-48 truncate">{shown}</span>,
        `${field}: ${shown}. Change values`,
      )}
      <button
        type="button"
        aria-label={`Remove ${field} filter`}
        className={cn(segment, 'w-(--space-xs) shrink-0 justify-center px-0 text-faint-foreground hover:text-foreground')}
        onClick={onRemove}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}
