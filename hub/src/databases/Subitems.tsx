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
import { useCallback, useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { DatabaseRow } from '../../shared/databases';
import { errorText } from '@/lib/errors';
import type { MenuItemSpec } from '@/components/ui/context-menu';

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
/** Known to have no sub-items, so there is nothing to ask about them. */
const childless = (row: DatabaseRow) => row.hasChildren === false;

/**
 * A row's actions as a ListRow menu (the hover "⋯", right click and the phone sheet, spec 3.1): the same three as
 * RowMenu, with Archive asking about the sub-items, if there are any, in a submenu.
 */
export function useRowMenuItems(databaseId: Id<'databases'>): (row: DatabaseRow) => MenuItemSpec[] {
  const add = useMutation(api.databaseSubitems.add);
  const parent = useMutation(api.databaseSubitems.setParent);
  const archive = useMutation(api.databases.rowsUpdate);
  return useCallback(
    (row: DatabaseRow) => {
      const rowId = row._id as Id<'databaseRows'>;
      const run = (fn: () => Promise<unknown>) => () => void fn().catch((e: unknown) => toast.error(errorText(e)));
      const archiveWith = (all: boolean) =>
        run(() => archive({ databaseId, edits: [{ rowId, values: {}, archived: true, archiveChildren: all }] }));
      return [
        {
          id: 'add',
          label: 'Add sub-item',
          disabled: (row.ancestors?.length ?? 0) >= 4,
          onSelect: run(() => add({ databaseId, rowId })),
        },
        ...(row.parentId
          ? [
              {
                id: 'top',
                label: 'Move to top level',
                onSelect: run(() => parent({ databaseId, rowId, parentId: null })),
              },
            ]
          : []),
        {
          id: 'archive',
          label: 'Archive',
          ...(childless(row)
            ? { onSelect: archiveWith(false) }
            : {
                items: [
                  { id: 'archive-all', label: 'Archive with sub-items', onSelect: archiveWith(true) },
                  { id: 'archive-one', label: 'Keep sub-items', onSelect: archiveWith(false) },
                ],
              }),
        },
      ];
    },
    [add, parent, archive, databaseId],
  );
}

export function RowMenu({
  databaseId,
  row,
  onArchived,
}: {
  databaseId: Id<'databases'>;
  row: DatabaseRow;
  /** After the row is archived. The row's own page leaves for the database, as the row is no longer there. */
  onArchived?: () => void;
}) {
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
  const archiveRow = (all: boolean) =>
    void run(async () => {
      await archive({
        databaseId,
        edits: [{ rowId: row._id as Id<'databaseRows'>, values: {}, archived: true, archiveChildren: all }],
      });
      onArchived?.();
    });
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setChoice(false);
      }}
    >
      <Hint label="Row actions">
        <DropdownMenuTrigger
          data-row-actions
          render={<Button size="icon-sm" variant="ghost" />}
          aria-label="Row actions"
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" width="sm">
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
        {childless(row) ? (
          <DropdownMenuItem onClick={() => archiveRow(false)}>Archive</DropdownMenuItem>
        ) : (
          <DropdownMenuItem closeOnClick={false} onClick={() => setChoice(true)}>
            Archive…
          </DropdownMenuItem>
        )}
        {choice && (
          <>
            <DropdownMenuSeparator />
            <p className="px-2 py-1 text-xs text-muted-foreground">Archive sub-items too?</p>
            {[true, false].map((all) => (
              <DropdownMenuItem key={String(all)} onClick={() => archiveRow(all)}>
                {all ? 'Archive with sub-items' : 'Keep sub-items'}
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
