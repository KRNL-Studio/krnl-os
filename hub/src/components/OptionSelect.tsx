import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

/**
 * One choice from a short list, on the system Select: the same menu, keyboard and phone sheet as every
 * other choice in the app. Name it with `aria-label`, or with a `<Label htmlFor>` and an `id`.
 */
export function OptionSelect({
  value,
  onChange,
  options,
  className,
  id,
  disabled,
  'aria-label': label,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  className?: string;
  id?: string;
  disabled?: boolean;
  'aria-label'?: string;
}) {
  return (
    <Select items={options} value={value} disabled={disabled} onValueChange={(next) => onChange(next ?? '')}>
      <SelectTrigger id={id} aria-label={label} className={cn('min-w-0 bg-background', className)}>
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
