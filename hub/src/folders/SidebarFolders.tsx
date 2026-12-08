import { useEffect, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import { ChevronRight, CircleDot, FileText, Database, Folder as FolderIcon, FolderOpen, FolderPlus, Hash, Waypoints } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { SidebarMenuSubButton, SidebarMenuSubItem } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { useProject, useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { reveal } from '@/lib/reveal';
import { useSidebarBranch } from '@/lib/desktopNavigation';
import { FolderLock, FolderMenu, FolderNameDialog } from './FolderUI';
import { dragProps, useCanOrganise, useDropInto, useFolders, type Folder, type FolderTree, type ItemKind } from './model';

type Filed = { kind: ItemKind; id: string; folderId: Id<'folders'>; title: string; key?: string; icon?: string };

const ICON = { channel: Hash, issue: CircleDot, doc: FileText, board: Waypoints, database: Database } as const;
const TONE = { channel: 'text-room-chat!', issue: 'text-room-issues!', doc: 'text-room-docs!', board: 'text-room-boards!', database: 'text-room-docs!' } as const;
const ROUTE = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'databases' } as const;

/** A project's folders in the sidebar: a tree, with what is filed in each. */
export function SidebarFolders({ projectId, root }: { projectId: Id<'projects'>; root: string }) {
  const tree = useFolders(projectId);
  const contents = useQuery(api.folders.contents, tree.folders.length ? { projectId } : 'skip');
  const canOrganise = useCanOrganise(projectId);
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();
  const w = useWorkspace();
  const project = useProject(projectId);
  return (
    <>
      {tree.children().map((f) => (
        <FolderNode key={f._id} folder={f} tree={tree} items={contents ?? []} root={root} />
      ))}
      {canOrganise && (
        <SidebarMenuSubItem>
          {/* Every open project in the sidebar has one: its name says which project the folder goes in. */}
          <SidebarMenuSubButton
            render={<button type="button" aria-label={project ? `New folder in ${project.project.name}` : undefined} onClick={() => setAdding(true)} />}
            className="w-full"
          >
            <FolderPlus aria-hidden />
            <span>New folder</span>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      )}
      {adding && (
        <FolderNameDialog
          projectId={projectId}
          onClose={(id) => {
            setAdding(false);
            if (id) navigate(`/w/${w.workspace._id}/p/${projectId}/f/${id}`);
          }}
        />
      )}
    </>
  );
}

function FolderNode({ folder, tree, items, root }: { folder: Folder; tree: FolderTree; items: Filed[]; root: string }) {
  const { pathname } = useLocation();
  const to = `${root}/f/${folder._id}`;
  const children = tree.children(folder._id);
  const mine = items.filter((i) => i.folderId === folder._id);
  // Open when you are in it, or in something filed below it.
  const inside = tree.within(folder._id);
  const here = [...inside].some((id) => pathname.startsWith(`${root}/f/${id}`)) || items.some((i) => inside.has(i.folderId) && pathname.startsWith(`${root}/${ROUTE[i.kind]}/${i.id}`));
  const [open, setOpen] = useSidebarBranch('folder', folder._id, here);
  const drop = useDropInto(folder.projectId, folder._id);
  const canOrganise = useCanOrganise(folder.projectId);
  const empty = !children.length && !mine.length;
  // The sidebar scrolls to the folder you are in, so it is never hidden below the fold.
  const rowRef = useRef<HTMLDivElement>(null);
  const atFolder = pathname === to;
  useEffect(() => {
    if (atFolder) reveal(rowRef.current);
  }, [atFolder]);
  return (
    <SidebarMenuSubItem>
      <div
        ref={rowRef}
        {...drop.props}
        {...dragProps({ kind: 'folder', id: folder._id, projectId: folder.projectId }, canOrganise)}
        className={cn(
          'folder-row group/folder flex h-7 min-w-0 items-center rounded-md text-sm text-sidebar-foreground hover:bg-sidebar-accent max-md:h-11 max-md:text-md',
          pathname === to && 'bg-sidebar-accent font-medium text-sidebar-accent-foreground',
          drop.over && 'bg-primary/10 ring-1 ring-primary/40',
        )}
      >
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={open ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
          aria-expanded={open}
          disabled={empty}
          onClick={() => setOpen(!open)}
          className="text-sidebar-foreground/50 hover:bg-transparent hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-sidebar-foreground/50 aria-expanded:hover:text-foreground data-disabled:opacity-0 max-md:size-11"
        >
          <ChevronRight className={cn('size-3.5 transition-transform max-md:size-4', open && 'rotate-90')} aria-hidden />
        </Button>
        <NavLink to={to} className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 max-md:min-h-0 max-md:min-w-0 max-md:gap-3">
          {open && !empty ? <FolderOpen className="size-3.5 shrink-0 text-sidebar-foreground/60 max-md:size-5" aria-hidden /> : <FolderIcon className="size-3.5 shrink-0 text-sidebar-foreground/60 max-md:size-5" aria-hidden />}
          <span className="truncate">{folder.name}</span>
          {folder.restrictedTo && <FolderLock own />}
        </NavLink>
        <FolderMenu folder={folder} className="opacity-0 group-hover/folder:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 max-md:opacity-60" />
      </div>
      {open && !empty && (
        <ul className="folder-children flex min-w-0 flex-col gap-0.5 pt-0.5 pl-3 max-md:pl-4" aria-label={`In ${folder.name}`}>
          {children.map((c) => (
            <FolderNode key={c._id} folder={c} tree={tree} items={items} root={root} />
          ))}
          {mine.map((i) => (
            <FiledItem key={i.kind + i.id} item={i} root={root} projectId={folder.projectId} />
          ))}
        </ul>
      )}
    </SidebarMenuSubItem>
  );
}

function FiledItem({ item, root, projectId }: { item: Filed; root: string; projectId: string }) {
  const { pathname } = useLocation();
  const to = `${root}/${ROUTE[item.kind]}/${item.id}`;
  const Icon = ICON[item.kind];
  const active = pathname.startsWith(to);
  const itemRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (active) reveal(itemRef.current);
  }, [active]);
  return (
    <SidebarMenuSubItem ref={itemRef}>
      <SidebarMenuSubButton isActive={active} render={<NavLink to={to} {...dragProps({ kind: item.kind, id: item.id, projectId })} />}>
        {item.kind === 'doc' && item.icon ? <span className="w-3.5 shrink-0 text-center text-xs leading-none" aria-hidden>{item.icon}</span> : <Icon className={TONE[item.kind]} aria-hidden />}
        <span>{item.kind === 'issue' && item.key ? `${item.key} ${item.title}` : item.title}</span>
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  );
}
