import type { AriaAttributes } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

type OptionSelectProps = {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  className?: string;
  id?: string;
  disabled?: boolean;
} & Pick<AriaAttributes, 'aria-label'>;

/**
 * One choice from a short list, on the system Select: the same menu, keyboard and phone sheet as every
 * other choice in the app. Name it with `aria-label`, or with a `<Label htmlFor>` and an `id`.
 */
export function OptionSelect({ value, onChange, options, className, id, disabled, ...aria }: OptionSelectProps) {
  return (
    <Select items={options} value={value} disabled={disabled} onValueChange={(next) => onChange(next ?? '')}>
      <SelectTrigger id={id} className={cn('min-w-0 bg-background', className)} {...aria}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
