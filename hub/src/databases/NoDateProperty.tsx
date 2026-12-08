import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * A calendar or timeline with no date property to place rows by. It says what is missing and, for someone who
 * may change the database, offers to add one.
 */
export function NoDateProperty({ view, onAdd }: { view: 'calendar' | 'timeline'; onAdd?: () => void }) {
  return (
    <div className="db-empty" role="status">
      <p className="font-medium">This {view} needs a date property</p>
      <p className="text-muted-foreground">
        {onAdd
          ? `Add a date property, then give rows a date to place them on the ${view}.`
          : `Someone who can edit this database can add a date property to place rows on the ${view}.`}
      </p>
      {onAdd && (
        <Button size="sm" variant="secondary" onClick={onAdd}>
          <Plus />
          Add a date property
        </Button>
      )}
    </div>
  );
}
