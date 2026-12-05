import { Plus } from 'lucide-react';
import { Empty } from '@/components/ui/empty';

/**
 * A calendar or timeline with no date property to place rows by. It says what is missing and, for someone who
 * may change the database, offers to add one. One line, one hint and at most one action (spec 3.14).
 */
export function NoDateProperty({ view, onAdd }: { view: 'calendar' | 'timeline'; onAdd?: () => void }) {
  return (
    <div role="status">
      <Empty
        texture={false}
        line={`This ${view} needs a date property`}
        hint={
          onAdd
            ? `Add a date property, then give rows a date to place them on the ${view}`
            : `Someone who can edit this database can add a date property`
        }
        action={onAdd ? { label: 'Add a date property', icon: Plus, onClick: onAdd } : undefined}
      />
    </div>
  );
}
