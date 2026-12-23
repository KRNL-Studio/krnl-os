import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { snoozeUntil, type SnoozeChoice } from '../../shared/inbox';
import { when } from '@/lib/dates';
import { SNOOZE_CHOICES } from './model';

/** The ways to put an item away, each with the time it will come back, as items of a dropdown menu. */
export function SnoozeItems({ onSnooze }: { onSnooze: (choice: SnoozeChoice) => void }) {
  return SNOOZE_CHOICES.map(({ choice, label }) => (
    <DropdownMenuItem key={choice} onClick={() => onSnooze(choice)}>
      <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
        <span>{label}</span>
        <span className="text-xs text-subtle-foreground">{when(snoozeUntil(choice))}</span>
      </span>
    </DropdownMenuItem>
  ));
}
