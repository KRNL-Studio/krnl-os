import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * A filter that is set (docs/design/kernel-ui-spec.md 3.6): field, operator, value and remove, as segments of one
 * 24 px chip with a --border-strong edge. Each segment opens its own picker.
 *
 * Contract from wave 2.0 with a plain fallback; wave 2e owns it.
 */
export type FilterOp = 'is' | 'is not' | 'is any of' | 'contains';
export type FilterChipSegment = 'field' | 'op' | 'value';

export type FilterChipProps = {
  field: string;
  op: FilterOp;
  values: string[];
  onEdit?: (segment: FilterChipSegment) => void;
  onRemove: () => void;
  className?: string;
};

/** Up to two values, then "+n". */
export function chipValue(values: string[]): string {
  if (values.length <= 2) return values.join(', ');
  return `${values.slice(0, 2).join(', ')} +${values.length - 2}`;
}

const segment = 'inline-flex h-full items-center px-2 transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:duration-0';

export function FilterChip({ field, op, values, onEdit, onRemove, className }: FilterChipProps) {
  return (
    <span
      data-slot="filter-chip"
      className={cn(
        'inline-flex h-6 items-stretch divide-x divide-border overflow-hidden rounded-md border border-border-strong text-xs select-none',
        className,
      )}
    >
      <button type="button" className={cn(segment, 'text-subtle-foreground')} onClick={() => onEdit?.('field')}>
        {field}
      </button>
      <button type="button" className={cn(segment, 'text-subtle-foreground')} onClick={() => onEdit?.('op')}>
        {op}
      </button>
      <button type="button" className={cn(segment, 'font-medium text-foreground')} onClick={() => onEdit?.('value')}>
        {chipValue(values)}
      </button>
      <button type="button" aria-label={`Remove ${field} filter`} className={cn(segment, 'w-6 justify-center px-0 text-faint-foreground hover:text-foreground')} onClick={onRemove}>
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}
