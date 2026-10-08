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
    <span className="inline-flex items-center shrink-0" style={{ paddingLeft: (row.ancestors?.length ?? 0) * 20 }}>
      {row.hasChildren ? (
        <button
          className="w-6 h-7 text-xs"
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} sub-items`}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
        >
          {collapsed ? '▸' : '▾'}
        </button>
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
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setChoice(false);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <details
      data-row-actions
      className="relative shrink-0 text-xs"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.currentTarget.open = false;
          e.currentTarget.querySelector('summary')?.focus();
        }
      }}
    >
      <summary className="cursor-pointer px-2 py-1" aria-label="Row actions">
        ⋯
      </summary>
      <div className="absolute right-0 z-30 min-w-44 rounded border bg-background shadow-lg p-2 space-y-1">
        <button
          className="block w-full text-left p-2"
          disabled={(row.ancestors?.length ?? 0) >= 4}
          onClick={() => void run(() => add({ databaseId, rowId: row._id as Id<'databaseRows'> }))}
        >
          Add sub-item
        </button>
        {row.parentId && (
          <button
            className="block w-full text-left p-2"
            onClick={() => void run(() => parent({ databaseId, rowId: row._id as Id<'databaseRows'>, parentId: null }))}
          >
            Move to top level
          </button>
        )}
        <button className="block w-full text-left p-2" onClick={() => setChoice(true)}>
          Archive…
        </button>
        {choice && (
          <div className="border-t pt-2 space-y-1">
            <p>Archive sub-items too?</p>
            {[true, false].map((all) => (
              <button
                key={String(all)}
                className="block w-full text-left p-2"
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
              </button>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}
