import { ChevronDown, ChevronRight, MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { DatabaseRow } from '../../shared/databases';
import { errorText } from '@/lib/errors';

export function SubitemToggle({
  row,
  collapsed,
  toggle,
}: {
  row: DatabaseRow;
  collapsed: boolean;
  toggle: () => void;
}) {
  return (
    <span
      className="db-subitem-toggle inline-flex items-center shrink-0"
      style={{ paddingLeft: (row.ancestors?.length ?? 0) * 20 }}
    >
      {row.hasChildren ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} sub-items`}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
        >
          {collapsed ? (
            <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
          )}
        </Button>
      ) : (
        <span className="w-6" />
      )}
    </span>
  );
}
export function RowMenu({ databaseId, row }: { databaseId: Id<'databases'>; row: DatabaseRow }) {
  const add = useMutation(api.databaseSubitems.add);
  const parent = useMutation(api.databaseSubitems.setParent);
  const archive = useMutation(api.databases.rowsUpdate);
  const [choice, setChoice] = useState(false);
  const [open, setOpen] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setChoice(false);
      setOpen(false);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setChoice(false);
      }}
    >
      <Hint label="Row actions">
        <DropdownMenuTrigger data-row-actions render={<Button size="icon-sm" variant="ghost" />} aria-label="Row actions">
          <MoreHorizontal />
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuItem
          disabled={(row.ancestors?.length ?? 0) >= 4}
          onClick={() => void run(() => add({ databaseId, rowId: row._id as Id<'databaseRows'> }))}
        >
          Add sub-item
        </DropdownMenuItem>
        {row.parentId && (
          <DropdownMenuItem
            onClick={() => void run(() => parent({ databaseId, rowId: row._id as Id<'databaseRows'>, parentId: null }))}
          >
            Move to top level
          </DropdownMenuItem>
        )}
        <DropdownMenuItem closeOnClick={false} onClick={() => setChoice(true)}>
          Archive…
        </DropdownMenuItem>
        {choice && (
          <>
            <DropdownMenuSeparator />
            <p className="px-2 py-1 text-xs text-muted-foreground">Archive sub-items too?</p>
            {[true, false].map((all) => (
              <DropdownMenuItem
                key={String(all)}
                onClick={() =>
                  void run(() =>
                    archive({
                      databaseId,
                      edits: [
                        { rowId: row._id as Id<'databaseRows'>, values: {}, archived: true, archiveChildren: all },
                      ],
                    }),
                  )
                }
              >
                {all ? 'Archive with sub-items' : 'Keep sub-items'}
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
