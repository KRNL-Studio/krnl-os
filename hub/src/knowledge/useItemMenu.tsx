import { useCallback, useMemo, useState } from 'react';
import { useMutation } from 'convex/react';
import { Archive, Check, FolderInput, Link2, ListChecks, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id, LibraryItem } from '../../shared/api';
import { useAppActions } from '@/appPages/useAppMenu';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { folderMoveItems } from '@/folders/FolderUI';
import { folderTree, useFileItem } from '@/folders/model';
import { copyText } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { atLeast, useWorkspace } from '@/shell/workspace';
import { FILED, itemUrl, leave, nameOf } from './items';

/** What the reader may do with an item, and the menu that does it. The same menu wherever the item is listed, which
 *  draws `dialog` beside it. */
export function useItemMenu() {
  const w = useWorkspace();
  const fileItem = useFileItem();
  const saveDoc = useMutation(api.docs.update);
  const saveBoard = useMutation(api.boards.update);
  const updateDoc = useMemo(() => saveDoc.withOptimisticUpdate((store, a) => leave(store, a.docId, a.archived)), [saveDoc]);
  const updateBoard = useMemo(() => saveBoard.withOptimisticUpdate((store, a) => leave(store, a.boardId, a.archived)), [saveBoard]);
  const updateMetadata = useMutation(api.knowledge.updateMetadata);
  const { change: changeApp, end: endApp, window: naming } = useAppActions();
  const [deleting, setDeleting] = useState<Id<'databases'>>();

  const foldered = useMemo(() => new Set(w.folders.map((f) => f.projectId)), [w.folders]);

  const canEdit = useCallback(
    (item: LibraryItem) => {
      const perms = item.projectId ? w.projects.find((p) => p.project._id === item.projectId)?.perms : w.perms;
      return !!perms && atLeast(perms[item.kind === 'canvas' ? 'boards' : 'docs'], 'edit');
    },
    [w],
  );
  /** The project an item can be filed in a folder of. A page inside another page goes where that one goes. */
  const filesIn = useCallback(
    (item: LibraryItem) =>
      item.projectId && item.kind !== 'app' && item.kind !== 'file' && !(item.kind === 'page' && item.page) && canEdit(item) && foldered.has(item.projectId)
        ? item.projectId
        : undefined,
    [canEdit, foldered],
  );

  const archive = useCallback(
    async (item: Extract<LibraryItem, { kind: 'page' | 'canvas' }>, archived: boolean) => {
      const set = (to: boolean): Promise<unknown> => (item.kind === 'canvas' ? updateBoard({ boardId: item.id, archived: to }) : updateDoc({ docId: item.id, archived: to }));
      try {
        await set(archived);
        toast(`${nameOf(item)} ${archived ? 'archived' : 'restored'}`, {
          duration: 8000,
          action: { label: 'Undo', onClick: () => void set(!archived).catch((e: unknown) => toast.error(errorText(e))) },
        });
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [updateBoard, updateDoc],
  );
  /** Approves the page as this person read it: text that has changed since is not approved unseen. */
  const approve = useCallback(
    async (item: Extract<LibraryItem, { kind: 'page' }>) => {
      try {
        await updateMetadata({ docId: item.id, status: 'approved', expectedRevision: item.revision });
        toast.success(`${nameOf(item)} approved`);
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [updateMetadata],
  );

  const menuFor = useCallback(
    (item: LibraryItem, { archived, open, onSelect }: { archived?: boolean; open?: boolean; onSelect?: () => void } = {}): MenuItemSpec[] => {
      const may = canEdit(item);
      const home = filesIn(item);
      return [
        ...(may && item.kind === 'app' ? changeApp(item) : []),
        ...(may && item.kind === 'page' && item.status === 'in_review' ? [{ id: 'approve', label: 'Approve', icon: Check, onSelect: () => void approve(item) }] : []),
        ...(home && item.kind in FILED
          ? [
              {
                id: 'move',
                label: 'Move to',
                icon: FolderInput,
                items: folderMoveItems(folderTree(w.folders.filter((f) => f.projectId === home)), item.folderId, (to) => void fileItem(FILED[item.kind as keyof typeof FILED], item.id, to)),
              },
            ]
          : []),
        {
          id: 'link',
          label: 'Copy link',
          icon: Link2,
          onSelect: () => void copyText(new URL(itemUrl(w.workspace._id, item), location.origin).href).then((ok) => ok && toast.success('Link copied')),
        },
        ...(onSelect && may && item.kind in FILED ? [{ id: 'select', label: 'Select', icon: ListChecks, onSelect }] : []),
        ...(may && (item.kind === 'page' || item.kind === 'canvas')
          ? [
              { separator: true } as const,
              archived
                ? { id: 'restore', label: 'Restore', icon: RotateCcw, onSelect: () => void archive(item, false) }
                : { id: 'archive', label: 'Archive', icon: Archive, onSelect: () => void archive(item, true) },
            ]
          : []),
        // A table has no archive. One that is open beside the list goes from its own page, which knows to stop asking for it.
        ...(may && item.kind === 'table' && !open
          ? [{ separator: true } as const, { id: 'delete', label: 'Delete forever', icon: Trash2, danger: true, onSelect: () => setDeleting(item.id) }]
          : []),
        ...(may && item.kind === 'app' ? endApp(item) : []),
      ];
    },
    [approve, archive, canEdit, changeApp, endApp, fileItem, filesIn, w.folders, w.workspace._id],
  );

  const dialog = deleting ? (
    <DeleteForeverDialog target={{ kind: 'database', id: deleting }} open onOpenChange={(open) => !open && setDeleting(undefined)} />
  ) : (
    naming
  );

  return { menuFor, canEdit, filesIn, approve, dialog };
}
