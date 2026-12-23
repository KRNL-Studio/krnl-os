import { fileIssue } from '@/issues/optimistic';
import { useMemo, useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { useCan, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

export type Folder = Doc<'folders'>;
export type ItemKind = 'channel' | 'issue' | 'doc' | 'board' | 'database';

/** A project's folders (those I can see), as a tree. */
export function useFolders(projectId: string | undefined) {
  const w = useWorkspace();
  return useMemo(() => folderTree(w.folders.filter((f) => f.projectId === projectId)), [w.folders, projectId]);
}

export function folderTree(folders: Folder[]) {
  const byId = new Map(folders.map((f) => [f._id, f]));
  const children = (parentId?: Id<'folders'>) =>
    folders.filter((f) => (f.parentId && byId.has(f.parentId) ? f.parentId : undefined) === parentId).sort((a, b) => a.order - b.order);
  const path = (id?: Id<'folders'>) => {
    const names: string[] = [];
    for (let f = id ? byId.get(id) : undefined, i = 0; f && i < 32; f = f.parentId ? byId.get(f.parentId) : undefined, i++) names.unshift(f.name);
    return names.join(' / ');
  };
  /** Every folder in tree order, with its depth. */
  const flat: { folder: Folder; depth: number }[] = [];
  const walk = (parentId: Id<'folders'> | undefined, depth: number) => {
    for (const f of children(parentId)) {
      flat.push({ folder: f, depth });
      walk(f._id, depth + 1);
    }
  };
  walk(undefined, 0);
  /** A folder and every folder below it. */
  const within = (id: Id<'folders'>) => {
    const out = new Set<string>([id]);
    for (const { folder } of flat) if (folder.parentId && out.has(folder.parentId)) out.add(folder._id);
    return out;
  };
  /** Restricted itself, or inside a restricted folder. */
  const locked = (id?: Id<'folders'>) => {
    for (let f = id ? byId.get(id) : undefined, i = 0; f && i < 32; f = f.parentId ? byId.get(f.parentId) : undefined, i++) if (f.restrictedTo) return true;
    return false;
  };
  return { folders, byId, children, path, flat, within, locked };
}
export type FolderTree = ReturnType<typeof folderTree>;

/** The folder filter on a list: everything, nothing filed, or one folder with the folders inside it. */
export function matchesFolder(tree: FolderTree, filter: string, folderId: string | undefined) {
  if (filter === 'all') return true;
  if (filter === 'none') return !folderId;
  return !!folderId && tree.within(filter as Id<'folders'>).has(folderId);
}

export function useFileItem() {
  const file = useMutation(api.folders.file);
  return (kind: ItemKind, id: string, folderId: Id<'folders'> | null) =>
    (kind === 'issue' ? file.withOptimisticUpdate(fileIssue) : file)({ kind, id, folderId }).catch((e) => {
      toast.error(errorText(e));
    });
}

/* Dragging something onto a folder files it there. Rows built on the old lists put the item under DRAG_TYPE; a
   ListRow puts its `dragData` under the shared ref type (spec 3.1), and rows in Docs make that the same JSON
   (`dragRef`). A drop target reads either, so a doc dragged from Docs lands on a sidebar project row too. */
export const DRAG_TYPE = 'application/x-atlas-item';
export const REF_TYPE = 'application/x-krnl-ref';
export type DragItem = { kind: ItemKind | 'folder'; id: string; projectId: string };

/** A dragged item as a ListRow's `dragData`. */
export function dragRef(item: DragItem): string {
  return JSON.stringify(item);
}

/** The item a ListRow's `onDropRef` was handed, or null for anything that is not one of ours. */
export function parseRef(raw: string | null | undefined): DragItem | null {
  if (!raw) return null;
  try {
    const item = JSON.parse(raw) as Partial<DragItem>;
    return typeof item?.kind === 'string' && typeof item.id === 'string' && typeof item.projectId === 'string' ? (item as DragItem) : null;
  } catch {
    return null;
  }
}

export function dragProps(item: DragItem, enabled = true) {
  if (!enabled) return {};
  return {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(item));
      e.dataTransfer.effectAllowed = 'move';
    },
  };
}

export function readDrag(e: React.DragEvent): DragItem | null {
  return parseRef(e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData(REF_TYPE));
}

/** Files a dropped item in `folderId` (null: the project's top level), or moves a dropped folder there. */
export function useDropItem() {
  const fileItem = useFileItem();
  const move = useMutation(api.folders.move);
  return (item: DragItem, projectId: string, folderId: Id<'folders'> | null) => {
    if (item.projectId !== projectId) return false;
    if (item.kind === 'folder') {
      if (item.id === folderId) return false;
      void move({ folderId: item.id as Id<'folders'>, parentId: folderId }).catch((err) => toast.error(errorText(err)));
    } else void fileItem(item.kind, item.id, folderId);
    return true;
  };
}

/** Dropping a dragged item or folder on a folder (or, with none, on the project) files it there. */
export function useDropInto(projectId: string, folderId: Id<'folders'> | null) {
  const drop = useDropItem();
  const [over, setOver] = useState(false);
  const accepts = (e: React.DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE) || e.dataTransfer.types.includes(REF_TYPE);
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: React.DragEvent) => {
        setOver(false);
        const item = readDrag(e);
        if (!item || item.projectId !== projectId) return;
        e.preventDefault();
        e.stopPropagation();
        drop(item, projectId, folderId);
      },
    },
  };
}

/** Anyone who can edit something in a project can organise its folders (convex/folders.ts). */
export function useCanOrganise(projectId: string) {
  const chat = useCan('chat', 'edit', projectId);
  const issues = useCan('issues', 'edit', projectId);
  const docs = useCan('docs', 'edit', projectId);
  const boards = useCan('boards', 'edit', projectId);
  return chat || issues || docs || boards;
}
