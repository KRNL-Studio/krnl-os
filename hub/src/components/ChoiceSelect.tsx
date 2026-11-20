import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

export type Choice = { value: string; label: string; disabled?: boolean };

/**
 * One of a short list of choices, on the system Select: a role, a room, an access level, how long a code or key
 * lasts. `label` names it for screen readers and for `getByLabel`, so a visible label beside it says the same.
 * An empty string is a choice like any other ("Choose a project").
 */
export function ChoiceSelect({
  label,
  value,
  choices,
  onChange,
  disabled,
  id,
  size = 'default',
  className,
}: {
  label: string;
  value: string;
  choices: Choice[];
  onChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
  size?: 'sm' | 'default';
  className?: string;
}) {
  return (
    <Select items={choices} value={value} disabled={disabled} onValueChange={(next) => onChange(String(next ?? ''))}>
      <SelectTrigger id={id} size={size} aria-label={label} className={cn('min-w-32', className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value} disabled={choice.disabled}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
