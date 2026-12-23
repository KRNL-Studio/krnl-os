import { useQuery } from 'convex/react';
import { CircleDashed, Folder as FolderIcon, Lock } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { ContextMenu } from '@/components/ui/context-menu';
import { useFolderActions } from '@/folders/FolderUI';
import { dragProps, useCanOrganise, useDropInto, type Folder } from '@/folders/model';
import { toReview } from '@/lib/opens';
import { FIELD } from './filters';

/** The folders of a place, above what is in none of them, and the pages waiting to be read over. */
export function Shelf({ folders, base, review }: { folders: Folder[]; base: string; review?: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'> } }) {
  const waiting = useQuery(api.library.page, review ? { ...review, ...toReview } : 'skip')?.page.length ?? 0;
  if (!folders.length && !waiting) return null;
  return (
    <nav aria-label="Folders" className="shelf no-scrollbar">
      {waiting > 0 && (
        <Link to={`${base}/docs?${FIELD.status}=in_review`} className="shelf-chip">
          <CircleDashed aria-hidden />
          In review
          <span>{waiting > 20 ? '20+' : waiting}</span>
        </Link>
      )}
      {folders.map((folder) => (
        <FolderChip key={folder._id} folder={folder} to={`${base}/f/${folder._id}`} />
      ))}
    </nav>
  );
}

/** A folder: opens its page, takes what is dropped on it, and has its own menu on a right click or a long press. */
function FolderChip({ folder, to }: { folder: Folder; to: string }) {
  const { items, dialogs } = useFolderActions(folder);
  const { over, props } = useDropInto(folder.projectId, folder._id);
  const canOrganise = useCanOrganise(folder.projectId);
  return (
    <>
      <ContextMenu items={items}>
        <Link to={to} className="shelf-chip" data-over={over || undefined} {...props} {...dragProps({ kind: 'folder', id: folder._id, projectId: folder.projectId }, canOrganise)}>
          <FolderIcon aria-hidden />
          <span className="shelf-name">{folder.name}</span>
          {folder.restrictedTo && <Lock aria-label="Restricted" />}
        </Link>
      </ContextMenu>
      {dialogs}
    </>
  );
}
