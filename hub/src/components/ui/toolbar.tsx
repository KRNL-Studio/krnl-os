import type { ReactNode } from 'react';
import { ListFilter, SlidersHorizontal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { FilterOp } from './filter-chip';

/**
 * The header's Filter and Display controls (docs/design/kernel-ui-spec.md 3.5). A page header shows at most four
 * controls: Filter, Display, a view switch and one creation action.
 *
 * Contract from wave 2.0. Wave 2e owns it: FilterButton becomes a popover holding the cmdk field list (on 2f's
 * command.tsx). Until then it is a plain button that opens nothing, and DisplayButton opens its children.
 */
export type FilterValue = { id: string; label: string; icon?: LucideIcon };

export type FilterField = {
  id: string;
  label: string;
  icon: LucideIcon;
  values: () => FilterValue[] | Promise<FilterValue[]>;
};

/** One filter that is set: which field, how, and which values (by id). */
export type ActiveFilter = { field: string; op: FilterOp; values: string[] };

export type FilterButtonProps = {
  fields: FilterField[];
  value: ActiveFilter[];
  onChange: (value: ActiveFilter[]) => void;
};

export function FilterButton({ value }: FilterButtonProps) {
  return (
    <Button variant="ghost" size="sm" aria-label={value.length ? `Filter, ${value.length} set` : 'Filter'}>
      <ListFilter aria-hidden />
      <span className="max-lg:hidden">Filter</span>
    </Button>
  );
}

export type DisplayButtonProps = { children?: ReactNode };

export function DisplayButton({ children }: DisplayButtonProps) {
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Display" />}>
        <SlidersHorizontal aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-70">
        {children}
      </PopoverContent>
    </Popover>
  );
}
