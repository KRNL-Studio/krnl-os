import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { snoozeUntil, type SnoozeChoice } from '../../shared/inbox';
import { when } from './actions';

const CHOICES: { choice: SnoozeChoice; label: string }[] = [
  { choice: 'hour', label: 'In 1 hour' },
  { choice: 'tomorrow', label: 'Tomorrow morning' },
  { choice: 'week', label: 'In a week' },
];

/** The ways to put an item away, each with the time it will come back. Rendered inside a menu, so the
 *  same three choices serve the row's snooze button and its phone menu. */
export function SnoozeItems({ onSnooze }: { onSnooze: (choice: SnoozeChoice) => void }) {
  return CHOICES.map(({ choice, label }) => (
    <DropdownMenuItem key={choice} onClick={() => onSnooze(choice)}>
      <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
        <span>{label}</span>
        <span className="text-xs text-muted-foreground">{when(snoozeUntil(choice))}</span>
      </span>
    </DropdownMenuItem>
  ));
}
