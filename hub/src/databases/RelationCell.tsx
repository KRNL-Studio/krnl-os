import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { CellValue, DatabaseRow, Property } from '../../shared/databases';
import { Hint } from '@/components/Hint';
import { useDebounced } from '@/lib/useDebounced';

const SEARCH_PAUSE_MS = 250;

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
  // The server is asked once typing pauses, not on every key, and a new search starts from its first page.
  const settled = useDebounced(search, SEARCH_PAUSE_MS);
  const [searched, setSearched] = useState(settled);
  if (searched !== settled) {
    setSearched(settled);
    setCursor(undefined);
  }
  const databaseId = property.settings?.relation?.databaseId as Id<'databases'> | undefined;
  const loaded = useQuery(
    api.databaseRelations.pick,
    editing && editable && databaseId ? { databaseId, search: settled, cursor } : 'skip',
  );
  // While the next search or page loads, the last rows stay rather than the list emptying.
  const [last, setLast] = useState(loaded);
  if (loaded !== undefined && loaded !== last) setLast(loaded);
  const page = loaded ?? (editing ? last : undefined);
  const links = Array.isArray(value) ? value : [];
  return (
    <div className="relative flex w-full min-w-0 items-center gap-1">
      {relations?.rows.slice(0, 3).map((row) => (
        <Hint key={row.id} label={row.title}>
          <Link className="db-option min-w-0 truncate" to={row.href}>
            {row.title}
          </Link>
        </Hint>
      ))}
      {!!relations?.hidden && <span className="shrink-0 text-muted-foreground">{relations.hidden} restricted</span>}
      {((editable && relations?.available !== false) || (relations?.rows.length ?? 0) > 0) && (
        <Popover open={editing} onOpenChange={setEditing}>
          <PopoverTrigger
            className="shrink-0 rounded-xs px-1 text-muted-foreground hover:text-foreground"
            aria-label={`${editable ? 'Edit' : 'Show'} ${property.name}`}
          >
            {(relations?.rows.length ?? 0) > 3 ? `+${relations!.rows.length - 3} more` : editable ? '+' : '…'}
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-72 max-w-[calc(100vw-2rem)] gap-2 p-2"
            onKeyDown={(e) => e.stopPropagation()}
          >
            {!!relations?.rows.length && (
              <div className="flex max-h-40 flex-wrap gap-1 overflow-auto">
                {relations.rows.map((row) => (
                  <Hint key={row.id} label={row.title}>
                    <Link className="db-option max-w-full truncate" to={row.href}>
                      {row.title}
                    </Link>
                  </Hint>
                ))}
              </div>
            )}
            {editable ? (
              <>
                <Input
                  autoFocus
                  placeholder="Search rows"
                  aria-label="Search related rows"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <div className="max-h-60 overflow-auto">
                  {page?.rows.map((row: { id: string; title: string }) => (
                    <label
                      className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-fill-hover max-md:min-h-11"
                      key={row.id}
                    >
                      <Checkbox
                        checked={links.includes(row.id)}
                        onCheckedChange={(checked) =>
                          commit(checked ? [...links, row.id] : links.filter((id) => id !== row.id))
                        }
                      />
                      <span className="min-w-0 truncate">{row.title}</span>
                    </label>
                  ))}
                </div>
              </>
            ) : null}
            <div className="flex items-center gap-1 border-t pt-2">
              {editable && cursor && (
                <Button size="sm" variant="ghost" onClick={() => setCursor(undefined)}>
                  First rows
                </Button>
              )}
              {editable && page?.cursor && (
                <Button size="sm" variant="ghost" onClick={() => setCursor(page.cursor!)}>
                  Next rows
                </Button>
              )}
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setEditing(false)}>
                Done
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
