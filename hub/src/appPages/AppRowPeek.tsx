import { useEffect, useRef } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { RowPeek } from '@/databases/RowPeek';
import type { RowData } from '@/databases/RowPage';

/** A row an App Page shows, or one its button has just added, with the batch that added it. */
export type OpenRow = { databaseId: string; rowId: string; fresh: boolean; batchId?: string };

/** The row an App Page opened, in the same panel its database opens it in, so it reads and changes the same way. */
export function AppRowPeek({ row, onChange }: { row: OpenRow | null; onChange: (row: OpenRow | null) => void }) {
  const data = useQuery(api.databases.get, row ? { databaseId: row.databaseId as Id<'databases'> } : 'skip') as
    RowData | undefined;
  const undo = useMutation(api.databases.undo);
  const last = useRef<OpenRow | null>(null);
  const typed = useRef(false);
  // A row the button added and nobody filled in goes again as its panel closes. By then the panel has sent what was
  // typed, and the server keeps a row with any work in it.
  useEffect(() => {
    const was = last.current;
    last.current = row;
    if (row?.rowId !== was?.rowId && row) typed.current = false;
    if (row || !was?.batchId || typed.current) return;
    undo({
      databaseId: was.databaseId as Id<'databases'>,
      batchId: was.batchId,
      undoId: crypto.randomUUID(),
    }).catch(() => {});
  }, [row, undo]);
  return (
    <div className="contents" onInput={() => (typed.current = true)} onDrop={() => (typed.current = true)}>
      <RowPeek
        data={data}
        rowId={(row?.rowId as Id<'databaseRows'> | undefined) ?? null}
        fresh={row?.fresh}
        onFinishTitle={() => row && onChange({ ...row, fresh: false })}
        onOpenRow={(rowId) => row && onChange({ databaseId: row.databaseId, rowId, fresh: false })}
        onClose={() => onChange(null)}
      />
    </div>
  );
}
