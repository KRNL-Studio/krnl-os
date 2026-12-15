import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Archive, FolderInput, ListChecks, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SelectionDock } from '@/components/SelectionBar';
import { DeleteManyDialog } from '@/components/DeleteManyDialog';
import { countOf } from '@/lib/deleteForever';
import { FolderItems } from '@/folders/FolderUI';
import { useFolders } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { manyToast } from '@/lib/selection';

/** A ticked page, database, board, channel or project, by what the list calls it. */
export type Picked = { kind: 'doc' | 'database' | 'board' | 'channel' | 'project'; id: string; name: string };

/**
 * What can be done to ticked pages, databases, boards, channels and projects together (KOB-146): file them in a
 * folder, archive or restore them, delete them forever, or tick everything the list shows. Each goes by its own rule,
 * and the toast names any that were skipped and why.
 */
export function ItemsBar({
  workspaceId,
  label,
  picked,
  shown,
  onSelectAll,
  projectId,
  move,
  archive,
  restore,
  remove,
  archived,
  onClear,
}: {
  workspaceId: Id<'workspaces'>;
  /** What the ticked things are, for screen readers: "Selected pages". */
  label: string;
  picked: Picked[];
  /** How many the list shows, for Select all. */
  shown?: number;
  onSelectAll?: () => void;
  /** The project whose folders Move to offers. */
  projectId?: string;
  move?: boolean;
  archive?: boolean;
  restore?: boolean;
  remove?: boolean;
  /** Everything ticked is archived already, as in an Archive view: Delete forever does not suggest archiving it. */
  archived?: boolean;
  onClear: () => void;
}) {
  const fileMany = useMutation(api.folders.fileMany);
  const setMany = useMutation(api.archive.setMany);
  const tree = useFolders(projectId);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const nameOf = (id: string) => picked.find((p) => p.id === id)?.name ?? 'One';
  const what = countOf(picked);

  const act = async (run: () => Promise<{ done: number; skipped: { id: string; reason: string }[] }>, did: string) => {
    setBusy(true);
    try {
      const r = await run();
      manyToast(r, `${countOf(picked, r.done)} ${did}`, nameOf);
      if (r.done) onClear();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const archiving = (archived: boolean) =>
    act(
      () => setMany({ workspaceId, archived, targets: picked.map(({ kind, id }) => ({ kind, id }) as never) }),
      archived ? 'archived' : 'restored',
    );

  return (
    <>
      <SelectionDock
        count={picked.length}
        label={label}
        onClear={onClear}
        actions={[
          ...(archive ? [{ id: 'archive', label: 'Archive', icon: Archive, disabled: busy, onSelect: () => void archiving(true) }] : []),
          ...(restore ? [{ id: 'restore', label: 'Restore', icon: RotateCcw, disabled: busy, onSelect: () => void archiving(false) }] : []),
          ...(onSelectAll && shown !== undefined && picked.length < shown
            ? [{ id: 'all', label: `Select all ${shown}`, icon: ListChecks, disabled: busy, onSelect: onSelectAll }]
            : []),
          ...(remove ? [{ id: 'delete', label: 'Delete forever', icon: Trash2, danger: true, disabled: busy, onSelect: () => setDeleting(true) }] : []),
        ]}
      >
        {move && projectId && tree.folders.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
              <FolderInput /> Move to
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" width="md" className="max-h-80 overflow-y-auto">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Move {what} to</DropdownMenuLabel>
                <FolderItems
                  tree={tree}
                  onPick={(folderId) =>
                    void act(
                      () => fileMany({ workspaceId, folderId, items: picked.map(({ kind, id }) => ({ kind: kind as 'doc', id })) }),
                      folderId ? `moved to ${tree.path(folderId)}` : 'taken out of their folders',
                    )
                  }
                />
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </SelectionDock>
      <DeleteManyDialog
        workspaceId={workspaceId}
        targets={picked.map(({ kind, id }) => ({ kind, id }) as never)}
        nameOf={nameOf}
        open={deleting}
        onOpenChange={setDeleting}
        onDeleted={onClear}
        archived={archived}
      />
    </>
  );
}
