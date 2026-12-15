import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { Check, Folder as FolderIcon, FolderInput, FolderMinus, FolderPlus, Lock, MoreHorizontal, Pencil, Trash2, Unlock, Users } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { Hint } from '@/components/Hint';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { OptionSelect } from '@/components/OptionSelect';
import { Avatar } from '@/shell/Avatar';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { useLocality } from '@/shell/locality';
import { useSkeletonDelay } from '@/shell/QueryState';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useCanOrganise, useFolders, type Folder, type FolderTree } from './model';
import { rowAction } from '@/lib/labels';

/** The lock a restricted folder shows: on the folder itself, and quieter on folders inside one. */
export function FolderLock({ own, className }: { own: boolean; className?: string }) {
  return <Lock className={cn('size-3 shrink-0', own ? 'text-subtle-foreground' : 'text-faint-foreground', className)} aria-label={own ? 'Restricted' : 'Inside a restricted folder'} />;
}

/** "Marketing / Campaigns", small, next to something filed there. */
export function FolderChip({ tree, folderId, className }: { tree: FolderTree; folderId?: Id<'folders'>; className?: string }) {
  if (!folderId || !tree.byId.has(folderId)) return null;
  return (
    <span className={cn('folder-chip inline-flex min-w-0 items-center gap-1 text-xs text-subtle-foreground', className)}>
      <FolderIcon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{tree.path(folderId)}</span>
      {tree.locked(folderId) && <FolderLock own={!!tree.byId.get(folderId)?.restrictedTo} />}
    </span>
  );
}

/** The folder filter on a list. Choosing a folder includes the folders inside it. */
export function FolderFilter({ tree, value, onChange }: { tree: FolderTree; value: string; onChange: (v: string) => void }) {
  useEffect(() => {
    if (value !== 'all' && value !== 'none' && !tree.byId.has(value as Id<'folders'>)) onChange('all');
  }, [tree, value, onChange]);
  if (!tree.folders.length) return null;
  const options = [
    { value: 'all', label: 'All folders' },
    { value: 'none', label: 'Not in a folder' },
    ...tree.flat.map(({ folder, depth }) => ({ value: folder._id, label: `${'  '.repeat(depth)}${folder.name}` })),
  ];
  return (
    <OptionSelect
      size="sm"
      aria-label="Folder filter"
      className="folder-filter min-w-40"
      value={value}
      onChange={(next) => onChange(next || 'all')}
      options={options}
    />
  );
}

/** The folders of a project as menu items, indented as a tree; "Not in a folder" first. */
export function FolderItems({ tree, value, onPick, exclude }: { tree: FolderTree; value?: string; onPick: (id: Id<'folders'> | null) => void; exclude?: Set<string> }) {
  return (
    <>
      <DropdownMenuItem onClick={() => onPick(null)}>
        <FolderMinus /> Not in a folder
        {!value && <Check className="ml-auto" />}
      </DropdownMenuItem>
      {tree.flat.map(({ folder, depth }) => (
        <DropdownMenuItem key={folder._id} disabled={exclude?.has(folder._id)} onClick={() => onPick(folder._id)} style={{ paddingLeft: depth ? `${0.5 + depth * 1.25}rem` : undefined }}>
          <FolderIcon />
          <span className="truncate">{folder.name}</span>
          {folder.restrictedTo && <FolderLock own />}
          {value === folder._id && <Check className="ml-auto" />}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/**
 * The same choice as data, for a row's menu (one MenuItemSpec[] drives its "⋯", right click and phone sheet): "Not in
 * a folder", then every folder by its path, the current one checked.
 */
export function folderMoveItems(tree: FolderTree, value: string | undefined, onPick: (id: Id<'folders'> | null) => void, exclude?: Set<string>): MenuItemSpec[] {
  return [
    { id: 'folder:none', label: 'Not in a folder', icon: FolderMinus, checked: !value, onSelect: () => onPick(null) },
    ...tree.flat.map(({ folder }) => ({
      id: `folder:${folder._id}`,
      label: tree.path(folder._id),
      icon: FolderIcon,
      checked: value === folder._id,
      disabled: exclude?.has(folder._id),
      onSelect: () => onPick(folder._id),
    })),
  ];
}

/** Where something is filed, and a menu to move it. */
export function FolderPicker({
  projectId,
  value,
  onChange,
  disabled,
  compact,
  className,
  row,
}: {
  projectId: string;
  value?: Id<'folders'>;
  onChange: (id: Id<'folders'> | null) => void;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  /** The page, board or issue this picker is on, when it repeats down a list. */
  row?: string;
}) {
  const tree = useFolders(projectId);
  if (!tree.folders.length && !value) return null;
  const label = value ? tree.path(value) : 'Not in a folder';
  const trigger = (
    <DropdownMenuTrigger
      disabled={disabled}
      className={cn('inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-sm hover:bg-fill-hover disabled:pointer-events-none aria-expanded:bg-fill-selected', className)}
      aria-label={rowAction(`Folder: ${label}. Move to a folder`, row)}
    >
      {value ? <FolderIcon className="size-4 shrink-0 text-faint-foreground" /> : <FolderInput className="size-4 shrink-0 text-faint-foreground" />}
      {!compact && <span className={cn('truncate', !value && 'text-muted-foreground')}>{label}</span>}
      {!compact && value && tree.locked(value) && <FolderLock own={!!tree.byId.get(value)?.restrictedTo} />}
    </DropdownMenuTrigger>
  );
  return (
    <DropdownMenu>
      {compact ? <Hint label={`Move to a folder (${label})`}>{trigger}</Hint> : trigger}
      <DropdownMenuContent align="start" width="md" className="max-h-80 overflow-y-auto">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Move to</DropdownMenuLabel>
          <FolderItems tree={tree} value={value} onPick={onChange} />
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A name for a new folder, or a new name for one. */
export function FolderNameDialog({ projectId, parentId, folder, onClose }: { projectId: string; parentId?: Id<'folders'>; folder?: Folder; onClose: (id?: Id<'folders'>) => void }) {
  const create = useMutation(api.folders.create);
  const rename = useMutation(api.folders.rename);
  const tree = useFolders(projectId);
  const [name, setName] = useState(folder?.name ?? '');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (folder) {
        await rename({ folderId: folder._id, name });
        onClose();
      } else onClose(await create({ projectId: projectId as Id<'projects'>, parentId, name }));
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{folder ? 'Rename folder' : 'New folder'}</DialogTitle>
            {parentId && !folder && <DialogDescription>Inside {tree.path(parentId)}</DialogDescription>}
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="folder-name" className="sr-only">
              Name
            </Label>
            <Input id="folder-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Folder name" autoFocus />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onClose()}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!name.trim() || busy}>
              {folder ? 'Rename' : 'Create folder'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Who can see a folder: everyone who can see the project (and the folder it is in), or chosen people. Owners and admins always can. */
export function FolderAccessDialog({ folderId, onClose }: { folderId: Id<'folders'>; onClose: () => void }) {
  const data = useQuery(api.folders.audience, { folderId });
  const setAccess = useMutation(api.folders.setAccess);
  const [mode, setMode] = useState<'all' | 'some' | null>(null);
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const late = useSkeletonDelay(data === undefined);
  const restricted = mode ? mode === 'some' : !!data?.folder.restrictedTo;
  const picked = chosen ?? new Set(data?.people.filter((p) => p.chosen && !p.always).map((p) => p._id) ?? []);
  const save = async () => {
    setBusy(true);
    try {
      const ok = (id: string) => {
        const owner = data?.people.find((x) => x._id === id)?.ownerId;
        return !owner || picked.has(owner);
      };
      await setAccess({ folderId, members: restricted ? ([...picked].filter(ok) as Id<'members'>[]) : null });
      onClose();
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{data ? `Who can see ${data.folder.name}` : 'Who can see this folder'}</DialogTitle>
          <DialogDescription>Owners and admins always can.</DialogDescription>
        </DialogHeader>
        {data === undefined ? (
          late ? (
            <div role="status" aria-label="Loading people" className="grid gap-2">
              <Skeleton className="h-8" />
              <Skeleton className="h-8" />
            </div>
          ) : null
        ) : data === null ? (
          <p className="text-sm text-muted-foreground">Only an owner or admin can change this.</p>
        ) : (
          <>
            <RadioGroup value={restricted ? 'some' : 'all'} onValueChange={(next) => setMode(next as 'all' | 'some')} aria-label="Access" className="grid gap-0">
              {(
                [
                  ['all', data.inherited ? 'Everyone who can see the folder it is in' : 'Everyone who can see the project'],
                  ['some', 'Only people I choose'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex h-8 items-center gap-3 rounded-md px-2 hover:bg-fill-hover">
                  <RadioGroupItem value={key} aria-label={label} />
                  <span className="flex items-center gap-1.5 text-sm">
                    {key === 'some' && <Lock className="size-3.5 text-faint-foreground" aria-hidden />}
                    {label}
                  </span>
                </label>
              ))}
            </RadioGroup>
            {restricted && (
              <ul className="folder-people -mx-1 max-h-72 overflow-y-auto border-t pt-2" aria-label="People">
                {data.people.map((p) => {
                  // An agent comes in only with its device's owner, who holds its key.
                  const waits = !!p.ownerId && !picked.has(p.ownerId);
                  return (
                    <li key={p._id}>
                      <label className={cn('flex h-8 items-center gap-3 rounded-md px-2 text-sm', p.always || waits ? 'text-subtle-foreground' : 'hover:bg-fill-hover')}>
                        <Checkbox
                          checked={p.always || (picked.has(p._id) && !waits)}
                          disabled={p.always || waits}
                          onCheckedChange={(on) => {
                            const next = new Set(picked);
                            if (on) next.add(p._id);
                            else {
                              next.delete(p._id);
                              for (const x of data.people) if (x.ownerId === p._id) next.delete(x._id);
                            }
                            setChosen(next);
                          }}
                          aria-label={p.name}
                        />
                        <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size="sm" />
                        <span className="min-w-0 flex-1 truncate">{p.name}</span>
                        <span className="shrink-0 text-xs text-subtle-foreground">
                          {p.always ? p.role : waits ? `needs ${p.ownerName}` : p.archived ? 'archived agent' : p.kind === 'agent' ? 'agent' : p.role === 'guest' ? 'guest' : ''}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!data || busy}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Delete a folder. Nothing in it is deleted: it moves up a level. */
export function FolderDeleteDialog({ folder, onClose }: { folder: Folder; onClose: (deleted?: boolean) => void }) {
  const remove = useMutation(api.folders.remove);
  const tree = useFolders(folder.projectId);
  const deleted = useRef(false);
  const where = folder.parentId ? (tree.byId.get(folder.parentId)?.name ?? 'the folder above') : 'the top of the project';
  const go = async () => {
    const { moved } = await remove({ folderId: folder._id });
    deleted.current = true;
    toast.success(moved ? `${folder.name} deleted. ${moved} thing${moved === 1 ? '' : 's'} moved to ${where}.` : `${folder.name} deleted`);
  };
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose(deleted.current)}
      title={`Delete ${folder.name}?`}
      description={`Nothing inside is deleted. It moves to ${where}${folder.restrictedTo ? ', where more people may see it' : ''}.`}
      confirmLabel="Delete folder"
      destructive
      onConfirm={go}
    />
  );
}

type Open = null | { kind: 'new' } | { kind: 'rename' } | { kind: 'access' } | { kind: 'unrestrict' } | { kind: 'delete' };

/**
 * Everything you can do to a folder, as one menu (MenuItemSpec[]) plus the dialogs it opens. A Knowledge row passes
 * `items` as its `menu`, so the "⋯", right click and the phone sheet are the same; the folder page shows them in its
 * header's "⋯". Render `dialogs` once, next to where the menu is used. `items` is empty for someone who may not
 * organise the project's folders.
 *
 * A local workspace has no one to keep a folder from (spec 4.2), so it offers no "Who can see it". A folder that
 * came restricted from a server can still be opened to everyone, with "Remove restriction".
 */
export function useFolderActions(folder: Folder | undefined, onDeleted?: () => void): { items: MenuItemSpec[]; dialogs: ReactNode } {
  const w = useWorkspace();
  const navigate = useNavigate();
  const tree = useFolders(folder?.projectId);
  const move = useMutation(api.folders.move);
  const setAccess = useMutation(api.folders.setAccess);
  const canEdit = useCanOrganise(folder?.projectId ?? '');
  const admin = isAdmin(w);
  const local = useLocality() === 'local';
  const [open, setOpen] = useState<Open>(null);
  if (!folder || (!canEdit && !admin)) return { items: [], dialogs: null };
  const inside = tree.within(folder._id);
  const moveTo = (parentId: Id<'folders'> | null) => void move({ folderId: folder._id, parentId }).catch((e) => toast.error(errorText(e)));
  const access: MenuItemSpec[] = !admin
    ? []
    : !local
      ? [{ id: 'access', label: 'Who can see it', icon: Users, onSelect: () => setOpen({ kind: 'access' }) }]
      : folder.restrictedTo
        ? [{ id: 'unrestrict', label: 'Remove restriction', icon: Unlock, onSelect: () => setOpen({ kind: 'unrestrict' }) }]
        : [];
  const items: MenuItemSpec[] = [
    { id: 'new', label: 'New folder inside', icon: FolderPlus, onSelect: () => setOpen({ kind: 'new' }) },
    { id: 'rename', label: 'Rename', icon: Pencil, onSelect: () => setOpen({ kind: 'rename' }) },
    { id: 'move', label: 'Move to', icon: FolderInput, items: folderMoveItems(tree, folder.parentId, moveTo, inside) },
    ...access,
    { separator: true },
    { id: 'delete', label: 'Delete folder', icon: Trash2, danger: true, onSelect: () => setOpen({ kind: 'delete' }) },
  ];
  const dialogs = (
    <>
      {open?.kind === 'new' && (
        <FolderNameDialog
          projectId={folder.projectId}
          parentId={folder._id}
          onClose={(id) => {
            setOpen(null);
            if (id) navigate(`/w/${w.workspace._id}/p/${folder.projectId}/f/${id}`);
          }}
        />
      )}
      {open?.kind === 'rename' && <FolderNameDialog projectId={folder.projectId} folder={folder} onClose={() => setOpen(null)} />}
      {open?.kind === 'access' && <FolderAccessDialog folderId={folder._id} onClose={() => setOpen(null)} />}
      {open?.kind === 'unrestrict' && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setOpen(null)}
          title={`Remove the restriction on ${folder.name}?`}
          description="Everyone who can see the project, your agents too, can then see what is in it. The desktop app cannot restrict it again."
          confirmLabel="Remove restriction"
          destructive
          onConfirm={() => setAccess({ folderId: folder._id, members: null })}
        />
      )}
      {open?.kind === 'delete' && (
        <FolderDeleteDialog
          folder={folder}
          onClose={(deleted) => {
            setOpen(null);
            if (deleted) onDeleted?.();
          }}
        />
      )}
    </>
  );
  return { items, dialogs };
}

/** Everything you can do to a folder, behind one "⋯" button. */
export function FolderMenu({ folder, className, onDeleted }: { folder: Folder; className?: string; onDeleted?: () => void }) {
  const { items, dialogs } = useFolderActions(folder, onDeleted);
  if (!items.length) return null;
  const label = `${folder.name}: folder actions`;
  return (
    <>
      <DropdownMenu>
        <Hint label={label}>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label={label} className={className} />}
            onClick={(e) => e.stopPropagation()}
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
        </Hint>
        <MenuPopup items={items} />
      </DropdownMenu>
      {dialogs}
    </>
  );
}
