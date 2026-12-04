import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { CircleDot, Database, FileText, Folder as FolderIcon, FolderPlus, Hash, AppWindow, Plus, Waypoints } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatDistanceToNowStrict } from 'date-fns';
import { DocStatusBadge, DocTypeTag } from '@/knowledge/DocBadges';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useCan, useProject, useShellActions, useWorkspace } from '@/shell/workspace';
import { StatusIcon, type Status } from '@/issues/meta';
import { NewIssueDialog } from '@/issues/NewIssue';
import { NewChannel } from '@/chat/ChatPage';
import { errorText } from '@/lib/errors';
import { FolderLock, FolderMenu, FolderNameDialog, FolderPicker } from './FolderUI';
import { dragProps, useCanOrganise, useFileItem, useFolders, type ItemKind } from './model';
import { plural, useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { appPageUrl } from '@/appPages/core';
import { useAppPages, useAppPagesAvailable } from '@/appPages/useAppPages';

const KINDS: { kind: ItemKind; label: string; icon: typeof Hash; route: string }[] = [
  { kind: 'channel', label: 'Channels', icon: Hash, route: 'chat' },
  { kind: 'issue', label: 'Issues', icon: CircleDot, route: 'issues' },
  { kind: 'board', label: 'Boards', icon: Waypoints, route: 'boards' },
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
  const appPages = useAppPages(w.workspace._id, projectId, { folderId: folderId ?? null });
  const navigate = useNavigate();
  const fileItem = useFileItem();
  const createDoc = useMutation(api.docs.create);
  const createBoard = useMutation(api.boards.create);
  const createDatabase = useMutation(api.databases.create);
  const [making, setMaking] = useState<null | 'folder' | 'issue' | 'channel'>(null);
  const canOrganise = useCanOrganise(projectId!);
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const can = {
    chat: useCan('chat', 'edit', projectId),
    issues: useCan('issues', 'edit', projectId),
    docs: useCan('docs', 'edit', projectId),
    boards: useCan('boards', 'edit', projectId),
  };
  const { newAppPage } = useShellActions();
  const appPagesHere = useAppPagesAvailable(can.docs ? w.workspace._id : undefined);
  const base = `/w/${w.workspace._id}/p/${projectId}`;
  if (!folder) {
    return (
      <>
        <PageHeader trail={[homeCrumb(w, entry.project._id), { label: 'Knowledge', to: `/w/${w.workspace._id}/p/${entry.project._id}/docs` }, { label: 'Folder' }]} />
        <Empty title="This folder is not here">It may have been deleted, or it is a folder you cannot see.</Empty>
      </>
    );
  }
  const ancestors: typeof tree.folders = [];
  for (let f = folder.parentId ? tree.byId.get(folder.parentId) : undefined; f; f = f.parentId ? tree.byId.get(f.parentId) : undefined) ancestors.unshift(f);
  const subfolders = tree.children(folder._id);
  const items = (contents ?? []).filter((i) => i.folderId === folder._id);
  // Pages (newest first), then databases by name: the folder's knowledge in one list.
  const pagesAndDatabases = [
    ...items.filter((i) => i.kind === 'doc').sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    ...items.filter((i) => i.kind === 'database').sort((a, b) => a.title.localeCompare(b.title)),
  ];
  const counts = (id: Id<'folders'>) => {
    const inside = tree.within(id);
    const n = (contents ?? []).filter((i) => inside.has(i.folderId)).length + inside.size - 1;
    return n ? `${n} inside` : 'Empty';
  };
  const newThing = async (kind: 'doc' | 'board' | 'database') => {
    try {
      if (kind === 'doc') navigate(`${base}/docs/${await createDoc({ workspaceId: w.workspace._id, projectId: entry.project._id, folderId: folder._id })}?new=1`);
      else if (kind === 'database') navigate(`${base}/databases/${await createDatabase({ workspaceId: w.workspace._id, projectId: entry.project._id, folderId: folder._id, name: 'Untitled database' })}`);
      else navigate(`${base}/boards/${await createBoard({ workspaceId: w.workspace._id, projectId: entry.project._id, folderId: folder._id })}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const canAdd = canOrganise || can.chat || can.issues || can.docs || can.boards;
  // Ticking several pages, databases and boards to move, archive or delete them together (KOB-146).
  const tickable: Picked[] = [
    ...(can.docs ? pagesAndDatabases.map((i) => ({ kind: i.kind as 'doc' | 'database', id: i.id, name: i.title })) : []),
    ...(can.boards ? items.filter((i) => i.kind === 'board').map((i) => ({ kind: 'board' as const, id: i.id, name: i.title })) : []),
  ];
  const order = tickable.map((t) => t.id);
  const chosen = tickable.filter((t) => checked.has(t.id));
  const tick = (t: Picked) => (
    <SelectCheck name={t.name} checked={checked.has(t.id)} onCheck={(range) => toggle(order, order.indexOf(t.id), range)} className="ml-4" />
  );

  return (
    <>
      <PageHeader
        trail={[
          homeCrumb(w, entry.project._id),
          { label: 'Knowledge', to: `${base}/docs` },
          ...ancestors.map((a) => ({ label: a.name, to: `${base}/f/${a._id}` })),
          {
            label: (
              <span className="flex min-w-0 items-center gap-1.5">
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{folder.name}</span>
                {tree.locked(folder._id) && <FolderLock own={!!folder.restrictedTo} />}
              </span>
            ),
          },
        ]}
      >
        {canAdd && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" />}>
              <Plus /> <span className="max-md:sr-only">New</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              {canOrganise && <DropdownMenuItem onClick={() => setMaking('folder')}><FolderPlus /> Folder</DropdownMenuItem>}
              {can.chat && <DropdownMenuItem onClick={() => setMaking('channel')}><Hash /> Channel</DropdownMenuItem>}
              {can.issues && <DropdownMenuItem onClick={() => setMaking('issue')}><CircleDot /> Issue</DropdownMenuItem>}
              {can.docs && <DropdownMenuItem onClick={() => void newThing('doc')}><FileText /> Page</DropdownMenuItem>}
              {can.docs && <DropdownMenuItem onClick={() => void newThing('database')}><Database /> Database</DropdownMenuItem>}
              {can.docs && appPagesHere && (
                <DropdownMenuItem onClick={() => newAppPage({ projectId, folderId })}><AppWindow /> App page…</DropdownMenuItem>
              )}
              {can.boards && <DropdownMenuItem onClick={() => void newThing('board')}><Waypoints /> Board</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <FolderMenu folder={folder} className="size-8 hover:bg-muted aria-expanded:bg-muted" onDeleted={() => navigate(folder.parentId ? `${base}/f/${folder.parentId}` : base, { replace: true })} />
      </PageHeader>

      <div className="folder-page animate-rise mx-auto w-full max-w-4xl space-y-6 px-4 py-6 sm:px-6" data-selecting={checked.size ? '' : undefined}>
        {folder.restrictedTo && (
          <p className="flex items-center gap-2 text-base text-muted-foreground">
            <FolderLock own className="size-3.5" /> Only the people chosen for this folder, and owners and admins, can see it and everything in it.
          </p>
        )}
        {subfolders.length > 0 && (
          <section aria-label="Folders">
            <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">Folders</h2>
            <Card variant="list" render={<ul />}>
              {subfolders.map((f) => (
                <li key={f._id}>
                  <Link to={`${base}/f/${f._id}`} {...dragProps({ kind: 'folder', id: f._id, projectId: f.projectId }, canOrganise)} className="folder-page-row flex min-h-11 items-center gap-3 px-4 py-2.5 text-base hover:bg-muted/50">
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-medium">{f.name}</span>
                    {f.restrictedTo && <FolderLock own />}
                    <span className="shrink-0 text-xs text-muted-foreground">{counts(f._id)}</span>
                  </Link>
                </li>
              ))}
            </Card>
          </section>
        )}
        {pagesAndDatabases.length > 0 && (
          <section aria-label="Pages and databases">
            <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">
              Pages and databases <span className="font-normal">{pagesAndDatabases.length}</span>
            </h2>
            <Card variant="list" render={<ul />}>
              {pagesAndDatabases.map((i) => {
                const isDatabase = i.kind === 'database';
                return (
                  <li key={i.kind + i.id} className="flex min-h-11 items-center gap-2 pr-2" data-select-row>
                    {can.docs && tick({ kind: i.kind as 'doc' | 'database', id: i.id, name: i.title })}
                    <Link
                      to={`${base}/${isDatabase ? 'databases' : 'docs'}/${i.id}`}
                      {...dragProps({ kind: i.kind, id: i.id, projectId: projectId! }, can.docs)}
                      className="folder-page-row flex min-w-0 flex-1 items-center gap-3 self-stretch px-4 py-2.5 text-base hover:bg-muted/50"
                    >
                      {i.icon ? (
                        <span className="w-4 shrink-0 text-center leading-none" aria-hidden>{i.icon}</span>
                      ) : isDatabase ? (
                        <Database className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{i.title}</span>
                        <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          {isDatabase ? (
                            <>
                              <Badge tone="neutral" variant="outline">
                                Database
                              </Badge>
                              <span>{plural(i.rowCount ?? 0, 'row')}</span>
                            </>
                          ) : (
                            <>
                              <DocTypeTag docType={i.docType} />
                              <DocStatusBadge status={i.status} />
                            </>
                          )}
                        </span>
                      </span>
                      {!isDatabase && i.updatedAt !== undefined && (
                        <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{formatDistanceToNowStrict(i.updatedAt, { addSuffix: true })}</span>
                      )}
                    </Link>
                    {can.docs && <FolderPicker compact row={i.title} projectId={projectId!} value={folder._id} onChange={(to) => void fileItem(i.kind, i.id, to)} />}
                  </li>
                );
              })}
            </Card>
          </section>
        )}
        {appPages.length > 0 && (
          <section aria-label="App pages">
            <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">
              App pages <span className="font-normal">{appPages.length}</span>
            </h2>
            <Card variant="list" render={<ul />}>
              {appPages.map((p) => (
                <li key={p._id} className="flex min-h-11 items-center gap-2 pr-2" data-app-page-row={p._id}>
                  <Link to={appPageUrl(p)} className="folder-page-row flex min-w-0 flex-1 items-center gap-3 self-stretch px-4 py-2.5 text-base hover:bg-muted/50">
                    {p.icon ? (
                      <span className="w-4 shrink-0 text-center leading-none" aria-hidden>{p.icon}</span>
                    ) : (
                      <AppWindow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{p.title}</span>
                      <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge tone="neutral" variant="outline">
                          App page
                        </Badge>
                        {p.pinned && <span>Pinned</span>}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </Card>
          </section>
        )}
        {KINDS.map(({ kind, label, icon: Icon, route }) => {
          const rows = items.filter((i) => i.kind === kind);
          if (!rows.length) return null;
          const editable = can[FEATURE[kind]];
          return (
            <section key={kind} aria-label={label}>
              <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">{label} <span className="font-normal">{rows.length}</span></h2>
              <Card variant="list" render={<ul />}>
                {rows.map((i) => (
                  <li key={i.id} className="flex min-h-11 items-center gap-2 pr-2" data-select-row>
                    {kind === 'board' && can.boards && tick({ kind: 'board', id: i.id, name: i.title })}
                    <Link to={`${base}/${route}/${i.id}`} {...dragProps({ kind, id: i.id, projectId: projectId! }, editable)} className="folder-page-row flex min-w-0 flex-1 items-center gap-3 self-stretch px-4 py-2.5 text-base hover:bg-muted/50">
                      {kind === 'issue' && i.status ? <StatusIcon status={i.status as Status} /> : kind === 'doc' && i.icon ? <span className="w-4 shrink-0 text-center leading-none" aria-hidden>{i.icon}</span> : <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                      {i.key && <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{i.key}</span>}
                      <span className="min-w-0 flex-1 truncate">{i.title}</span>
                    </Link>
                    {editable && <FolderPicker compact row={i.title} projectId={projectId!} value={folder._id} onChange={(to) => void fileItem(kind, i.id, to)} />}
                  </li>
                ))}
              </Card>
            </section>
          );
        })}
        {chosen.length > 0 && (
          <ItemsBar
            workspaceId={w.workspace._id}
            label="Selected pages, databases and boards"
            picked={chosen}
            shown={order.length}
            onSelectAll={() => all(order)}
            projectId={projectId}
            move
            archive={chosen.some((t) => t.kind !== 'database')}
            remove
            onClear={clear}
          />
        )}
        {contents !== undefined && !subfolders.length && !items.length && !appPages.length && (
          // The header already names the folder, and a long name made a two-line heading here.
          <Empty title="Nothing in this folder yet">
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
