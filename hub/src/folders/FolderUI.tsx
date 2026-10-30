import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { Check, Folder as FolderIcon, FolderInput, FolderMinus, FolderPlus, Lock, MoreHorizontal, Pencil, Trash2, Users } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Avatar } from '@/shell/Avatar';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useCanOrganise, useFolders, type Folder, type FolderTree } from './model';
import { rowAction } from '@/lib/labels';

/** The lock a restricted folder shows: on the folder itself, and quieter on folders inside one. */
export function FolderLock({ own, className }: { own: boolean; className?: string }) {
  return <Lock className={cn('size-3 shrink-0', own ? 'text-muted-foreground' : 'text-muted-foreground/50', className)} aria-label={own ? 'Restricted' : 'Inside a restricted folder'} />;
}

/** "Marketing / Campaigns", small, next to something filed there. */
export function FolderChip({ tree, folderId, className }: { tree: FolderTree; folderId?: Id<'folders'>; className?: string }) {
  if (!folderId || !tree.byId.has(folderId)) return null;
  return (
    <span className={cn('folder-chip inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground', className)}>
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
    ...tree.flat.map(({ folder, depth }) => ({ value: folder._id, label: `${'\u00A0\u00A0'.repeat(depth)}${folder.name}` })),
  ];
  return (
    <Select items={options} value={value} onValueChange={(next) => onChange(next ?? 'all')}>
      <SelectTrigger size="sm" aria-label="Folder filter" className="folder-filter min-w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The folders of a project as menu items, indented as a tree; "No folder" first. */
export function FolderItems({ tree, value, onPick, exclude }: { tree: FolderTree; value?: string; onPick: (id: Id<'folders'> | null) => void; exclude?: Set<string> }) {
  return (
    <>
      <DropdownMenuItem onClick={() => onPick(null)}>
        <FolderMinus className="text-muted-foreground" /> Not in a folder
        {!value && <Check className="ml-auto" />}
      </DropdownMenuItem>
      {tree.flat.map(({ folder, depth }) => (
        <DropdownMenuItem key={folder._id} disabled={exclude?.has(folder._id)} onClick={() => onPick(folder._id)} style={{ paddingLeft: `${0.375 + depth * 0.875}rem` }}>
          <FolderIcon className="text-muted-foreground" />
          <span className="truncate">{folder.name}</span>
          {folder.restrictedTo && <FolderLock own />}
          {value === folder._id && <Check className="ml-auto" />}
        </DropdownMenuItem>
      ))}
    </>
  );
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
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        className={cn('inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-base hover:bg-muted disabled:pointer-events-none aria-expanded:bg-muted', className)}
        aria-label={rowAction(`Folder: ${label}. Move to a folder`, row)}
        title={compact ? `Move to a folder (${label})` : undefined}
      >
        {value ? <FolderIcon className="size-4 shrink-0 text-muted-foreground" /> : <FolderInput className="size-4 shrink-0 text-muted-foreground" />}
        {!compact && <span className={cn('truncate', !value && 'text-muted-foreground')}>{label}</span>}
        {!compact && value && tree.locked(value) && <FolderLock own={!!tree.byId.get(value)?.restrictedTo} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-60 overflow-y-auto">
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
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{folder ? 'Rename folder' : 'New folder'}</DialogTitle>
            <DialogDescription>
              {folder ? `Everything in ${folder.name} stays where it is.` : parentId ? `Inside ${tree.path(parentId)}. It lets in whoever ${tree.byId.get(parentId)?.name} does.` : 'It holds channels, issues, docs and boards. Everyone in the project can see it until an admin restricts it.'}
            </DialogDescription>
          </DialogHeader>
          <div className="my-5 space-y-2">
            <Label htmlFor="folder-name">Name</Label>
            <Input id="folder-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Marketing" autoFocus />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onClose()}>Cancel</Button>
            <Button type="submit" disabled={!name.trim() || busy}>{folder ? 'Rename' : 'Create folder'}</Button>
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
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">{data ? `Who can see ${data.folder.name}` : 'Who can see this folder'}</DialogTitle>
          <DialogDescription>Everything inside it follows, folders included. Owners and admins always can.</DialogDescription>
        </DialogHeader>
        {data === undefined ? (
          <p className="text-base text-muted-foreground">Loading…</p>
        ) : data === null ? (
          <p className="text-base text-muted-foreground">Only an owner or admin can change this.</p>
        ) : (
          <>
            <RadioGroup value={restricted ? 'some' : 'all'} onValueChange={(next) => setMode(next as 'all' | 'some')} aria-label="Access" className="grid gap-1">
              {(
                [
                  ['all', data.inherited ? 'Everyone who can see the folder it is in' : 'Everyone who can see the project'],
                  ['some', 'Only people I choose'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-2 hover:bg-muted/60">
                  <RadioGroupItem value={key} aria-label={label} />
                  <span className="flex items-center gap-1.5">{key === 'some' && <Lock className="size-3.5 text-muted-foreground" aria-hidden />}{label}</span>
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
                    <label className={cn('flex min-h-10 items-center gap-3 rounded-lg px-2', p.always || waits ? 'text-muted-foreground' : 'cursor-pointer hover:bg-muted/60')}>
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
                      <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={22} />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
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
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => void save()} disabled={!data || busy}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Delete a folder. Nothing in it is deleted: it moves up a level. */
export function FolderDeleteDialog({ folder, onClose }: { folder: Folder; onClose: (deleted?: boolean) => void }) {
  const remove = useMutation(api.folders.remove);
  const tree = useFolders(folder.projectId);
  const [busy, setBusy] = useState(false);
  const where = folder.parentId ? tree.byId.get(folder.parentId)?.name ?? 'the folder above' : 'the top of the project';
  const go = async () => {
    setBusy(true);
    try {
      const { moved } = await remove({ folderId: folder._id });
      toast.success(moved ? `${folder.name} deleted. ${moved} thing${moved === 1 ? '' : 's'} moved to ${where}.` : `${folder.name} deleted`);
      onClose(true);
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {folder.name}?</DialogTitle>
          <DialogDescription>
            Nothing inside is deleted. Its folders, channels, issues, docs and boards move to {where}
            {folder.restrictedTo ? ', where more people may see them' : ''}.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onClose()}>Cancel</Button>
          <Button variant="destructive" onClick={() => void go()} disabled={busy}>Delete folder</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Open = null | { kind: 'new' } | { kind: 'rename' } | { kind: 'access' } | { kind: 'delete' };

/** Everything you can do to a folder, behind one ⋯ button. */
export function FolderMenu({ folder, className, onDeleted }: { folder: Folder; className?: string; onDeleted?: () => void }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const tree = useFolders(folder.projectId);
  const move = useMutation(api.folders.move);
  const canEdit = useCanOrganise(folder.projectId);
  const admin = isAdmin(w);
  const [open, setOpen] = useState<Open>(null);
  const inside = tree.within(folder._id);
  if (!canEdit && !admin) return null;
  const moveTo = (parentId: Id<'folders'> | null) =>
    void move({ folderId: folder._id, parentId }).catch((e) => toast.error(errorText(e)));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn('flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground aria-expanded:bg-sidebar-accent max-md:size-9', className)}
          aria-label={`${folder.name}: folder actions`}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuItem onClick={() => setOpen({ kind: 'new' })}><FolderPlus /> New folder inside</DropdownMenuItem>
          <DropdownMenuItem onClick={() => setOpen({ kind: 'rename' })}><Pencil /> Rename</DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger><FolderInput /> Move to</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
              <FolderItems tree={tree} value={folder.parentId} onPick={moveTo} exclude={inside} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {admin && (
            <DropdownMenuItem onClick={() => setOpen({ kind: 'access' })}>
              <Users /> Who can see it…
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => setOpen({ kind: 'delete' })}><Trash2 /> Delete folder…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
}
