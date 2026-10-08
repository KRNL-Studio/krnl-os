import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { CellValue, DatabaseRow, Property } from '../../shared/databases';

export function RelationCell({
  property,
  value,
  relations,
  editable,
  commit,
}: {
  property: Property;
  value?: CellValue;
  relations?: NonNullable<DatabaseRow['relations']>[string];
  editable: boolean;
  commit: (value: CellValue) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const databaseId = property.settings?.relation?.databaseId as Id<'databases'> | undefined;
  const page = useQuery(
    api.databaseRelations.pick,
    editing && editable && databaseId ? { databaseId, search, cursor } : 'skip',
  );
  const links = Array.isArray(value) ? value : [];
  return (
    <div className="relative flex w-full min-w-0 items-center gap-1">
      {relations?.rows.slice(0, 3).map((row) => (
        <Link className="db-option min-w-0 truncate" title={row.title} key={row.id} to={row.href}>
          {row.title}
        </Link>
      ))}
      {!!relations?.hidden && <span className="shrink-0 text-muted-foreground">{relations.hidden} restricted</span>}
      {((editable && relations?.available !== false) || (relations?.rows.length ?? 0) > 0) && (
        <Popover open={editing} onOpenChange={setEditing}>
          <PopoverTrigger className="shrink-0" aria-label={`${editable ? 'Edit' : 'Show'} ${property.name}`}>
            {(relations?.rows.length ?? 0) > 3 ? `+${relations!.rows.length - 3} more` : editable ? '+' : '…'}
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-72 max-w-[calc(100vw-2rem)]"
            onKeyDown={(e) => e.stopPropagation()}
          >
            {!!relations?.rows.length && (
              <div className="mb-2 flex max-h-40 flex-wrap gap-1 overflow-auto">
                {relations.rows.map((row) => (
                  <Link className="db-option max-w-full truncate" title={row.title} key={row.id} to={row.href}>
                    {row.title}
                  </Link>
                ))}
              </div>
            )}
            {editable ? (
              <>
                <input
                  autoFocus
                  className="db-cell-input"
                  placeholder="Search rows"
                  aria-label="Search related rows"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setCursor(undefined);
                  }}
                />
                <div className="max-h-60 overflow-auto">
                  {page?.rows.map((row: { id: string; title: string }) => (
                    <label className="flex gap-2 items-center rounded px-2 py-1 hover:bg-muted" key={row.id}>
                      <input
                        type="checkbox"
                        checked={links.includes(row.id)}
                        onChange={(e) =>
                          commit(e.target.checked ? [...links, row.id] : links.filter((id) => id !== row.id))
                        }
                      />
                      {row.title}
                    </label>
                  ))}
                </div>
                {page?.cursor && <button onClick={() => setCursor(page.cursor!)}>Next rows</button>}
                {cursor && <button onClick={() => setCursor(undefined)}>First rows</button>}
              </>
            ) : null}
            <button onClick={() => setEditing(false)}>Done</button>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
