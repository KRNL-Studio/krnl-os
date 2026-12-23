import type { AriaAttributes } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

export type SelectOption = { value: string; label: string; disabled?: boolean };

type OptionSelectProps = {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  /** `sm` (28 px) for toolbars and dense settings, such as the database screens. */
  size?: 'sm' | 'default';
  className?: string;
  id?: string;
  disabled?: boolean;
} & Pick<AriaAttributes, 'aria-label' | 'aria-describedby'>;

/**
 * One choice from a short list, on the system Select: the same menu, keyboard and phone sheet as every other
 * choice in the app (a role, a room, a sort, an import column). Name it with `aria-label`, or with a
 * `<Label htmlFor>` and an `id`. An empty string is a choice like any other ("No total", "Choose a project").
 * A long choice ends in an ellipsis in the closed control and shows in full in the menu. The trigger is the input's
 * look (docs/design/kernel-ui-spec.md 3.9): the --card ground and the --input edge, in every place it stands.
 */
export function OptionSelect({
  value,
  onChange,
  options,
  size = 'default',
  className,
  id,
  disabled,
  ...aria
}: OptionSelectProps) {
  // The menu also reports a change nobody made: when the options are replaced and none is the value, it asks for
  // null. Only a choice on the list is a person's.
  const choose = (next: unknown) => {
    const choice = options.find((o) => o.value === next);
    if (choice) onChange(choice.value);
  };
  return (
    <Select items={options} value={value} disabled={disabled} onValueChange={choose}>
      <SelectTrigger id={id} size={size} className={cn('min-w-0', className)} {...aria}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
