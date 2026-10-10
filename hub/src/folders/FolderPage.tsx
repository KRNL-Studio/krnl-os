import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { ChevronRight, CircleDot, Database, FileText, Folder as FolderIcon, FolderPlus, Hash, Plus, Waypoints } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useCan, useProject, useWorkspace } from '@/shell/workspace';
import { StatusIcon, type Status } from '@/issues/meta';
import { NewIssueDialog } from '@/issues/NewIssue';
import { NewChannel } from '@/chat/ChatPage';
import { errorText } from '@/lib/errors';
import { FolderLock, FolderMenu, FolderNameDialog, FolderPicker } from './FolderUI';
import { dragProps, useCanOrganise, useFileItem, useFolders, type ItemKind } from './model';

const KINDS: { kind: ItemKind; label: string; icon: typeof Hash; tone: string; route: string }[] = [
  { kind: 'channel', label: 'Channels', icon: Hash, tone: 'text-room-chat', route: 'chat' },
  { kind: 'issue', label: 'Issues', icon: CircleDot, tone: 'text-room-issues', route: 'issues' },
  { kind: 'doc', label: 'Docs', icon: FileText, tone: 'text-room-docs', route: 'docs' },
  { kind: 'board', label: 'Boards', icon: Waypoints, tone: 'text-room-boards', route: 'boards' },
  { kind: 'database', label: 'Databases', icon: Database, tone: 'text-room-docs', route: 'databases' },
];
const FEATURE = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'docs' } as const;

/** One folder: the folders inside it, then its channels, issues, docs and boards. */
export function FolderPage() {
  const { projectId, folderId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const tree = useFolders(projectId);
  const folder = tree.byId.get(folderId as Id<'folders'>);
  const contents = useQuery(api.folders.contents, { projectId: projectId as Id<'projects'> });
  const navigate = useNavigate();
  const fileItem = useFileItem();
  const createDoc = useMutation(api.docs.create);
  const createBoard = useMutation(api.boards.create);
  const [making, setMaking] = useState<null | 'folder' | 'issue' | 'channel'>(null);
  const canOrganise = useCanOrganise(projectId!);
  const can = {
    chat: useCan('chat', 'edit', projectId),
    issues: useCan('issues', 'edit', projectId),
    docs: useCan('docs', 'edit', projectId),
    boards: useCan('boards', 'edit', projectId),
  };
  const base = `/w/${w.workspace._id}/p/${projectId}`;
  const crumbs = (
    <span className="flex items-center gap-1.5">
      <span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />
      {entry.project.name}
    </span>
  );
  if (!folder) {
    return (
      <>
        <PageHeader crumbs={crumbs} title="Folder" />
        <Empty title="This folder is not here">It may have been deleted, or it is a folder you cannot see.</Empty>
      </>
    );
  }
  const ancestors: typeof tree.folders = [];
  for (let f = folder.parentId ? tree.byId.get(folder.parentId) : undefined; f; f = f.parentId ? tree.byId.get(f.parentId) : undefined) ancestors.unshift(f);
  const subfolders = tree.children(folder._id);
  const items = (contents ?? []).filter((i) => i.folderId === folder._id);
  const counts = (id: Id<'folders'>) => {
    const inside = tree.within(id);
    const n = (contents ?? []).filter((i) => inside.has(i.folderId)).length + inside.size - 1;
    return n ? `${n} inside` : 'Empty';
  };
  const newThing = async (kind: 'doc' | 'board') => {
    try {
      if (kind === 'doc') navigate(`${base}/docs/${await createDoc({ workspaceId: w.workspace._id, projectId: entry.project._id, folderId: folder._id })}?new=1`);
      else navigate(`${base}/boards/${await createBoard({ workspaceId: w.workspace._id, projectId: entry.project._id, folderId: folder._id })}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const canAdd = canOrganise || can.chat || can.issues || can.docs || can.boards;

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        back={{ to: folder.parentId ? `${base}/f/${folder.parentId}` : base, label: 'Back' }}
        title={
          <span className="flex min-w-0 items-center gap-1.5">
            {ancestors.map((a) => (
              <span key={a._id} className="hidden items-center gap-1.5 text-muted-foreground sm:flex">
                <Link to={`${base}/f/${a._id}`} className="truncate hover:text-foreground">{a.name}</Link>
                <ChevronRight className="size-3.5 opacity-50" aria-hidden />
              </span>
            ))}
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{folder.name}</span>
            {tree.locked(folder._id) && <FolderLock own={!!folder.restrictedTo} />}
          </span>
        }
      >
        {canAdd && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" />}>
              <Plus /> <span className="max-md:sr-only">New</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              {canOrganise && <DropdownMenuItem onClick={() => setMaking('folder')}><FolderPlus /> Folder</DropdownMenuItem>}
              {can.chat && <DropdownMenuItem onClick={() => setMaking('channel')}><Hash className="text-room-chat" /> Channel</DropdownMenuItem>}
              {can.issues && <DropdownMenuItem onClick={() => setMaking('issue')}><CircleDot className="text-room-issues" /> Issue</DropdownMenuItem>}
              {can.docs && <DropdownMenuItem onClick={() => void newThing('doc')}><FileText className="text-room-docs" /> Doc</DropdownMenuItem>}
              {can.boards && <DropdownMenuItem onClick={() => void newThing('board')}><Waypoints className="text-room-boards" /> Board</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <FolderMenu folder={folder} className="size-8 hover:bg-muted aria-expanded:bg-muted" onDeleted={() => navigate(folder.parentId ? `${base}/f/${folder.parentId}` : base, { replace: true })} />
      </PageHeader>

      <div className="folder-page animate-rise mx-auto w-full max-w-4xl space-y-6 px-3 py-5 sm:px-4">
        {folder.restrictedTo && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <FolderLock own className="size-3.5" /> Only the people chosen for this folder, and owners and admins, can see it and everything in it.
          </p>
        )}
        {subfolders.length > 0 && (
          <section aria-label="Folders">
            <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">Folders</h2>
            <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card">
              {subfolders.map((f) => (
                <li key={f._id}>
                  <Link to={`${base}/f/${f._id}`} {...dragProps({ kind: 'folder', id: f._id, projectId: f.projectId }, canOrganise)} className="folder-page-row flex min-h-11 items-center gap-3 px-4 py-2.5 text-sm hover:bg-muted/50">
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-medium">{f.name}</span>
                    {f.restrictedTo && <FolderLock own />}
                    <span className="shrink-0 text-xs text-muted-foreground">{counts(f._id)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        {KINDS.map(({ kind, label, icon: Icon, tone, route }) => {
          const rows = items.filter((i) => i.kind === kind);
          if (!rows.length) return null;
          const editable = can[FEATURE[kind]];
          return (
            <section key={kind} aria-label={label}>
              <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">{label} <span className="font-normal">{rows.length}</span></h2>
              <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card">
                {rows.map((i) => (
                  <li key={i.id} className="flex min-h-11 items-center gap-2 pr-2">
                    <Link to={`${base}/${route}/${i.id}`} {...dragProps({ kind, id: i.id, projectId: projectId! }, editable)} className="folder-page-row flex min-w-0 flex-1 items-center gap-3 self-stretch px-4 py-2.5 text-sm hover:bg-muted/50">
                      {kind === 'issue' && i.status ? <StatusIcon status={i.status as Status} /> : kind === 'doc' && i.icon ? <span className="w-4 shrink-0 text-center leading-none" aria-hidden>{i.icon}</span> : <Icon className={`size-4 shrink-0 ${tone}`} aria-hidden />}
                      {i.key && <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{i.key}</span>}
                      <span className="min-w-0 flex-1 truncate">{i.title}</span>
                    </Link>
                    {editable && <FolderPicker compact projectId={projectId!} value={folder._id} onChange={(to) => void fileItem(kind, i.id, to)} />}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {contents !== undefined && !subfolders.length && !items.length && (
          <Empty title={`Nothing in ${folder.name} yet`}>
            Add something with New, drag things onto the folder in the sidebar, or use Move to on any channel, issue, doc or board.
          </Empty>
        )}
      </div>

      {making === 'folder' && (
        <FolderNameDialog
          projectId={folder.projectId}
          parentId={folder._id}
          onClose={(id) => {
            setMaking(null);
            if (id) navigate(`${base}/f/${id}`);
          }}
        />
      )}
      {making === 'channel' && <NewChannel projectId={entry.project._id} folderId={folder._id} base={`${base}/chat`} onClose={() => setMaking(null)} />}
      <NewIssueDialog projectId={entry.project._id} open={making === 'issue'} onOpenChange={(o) => !o && setMaking(null)} defaults={{ folderId: folder._id }} />
    </>
  );
}
