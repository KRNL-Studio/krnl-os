import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { AppWindow, ChevronDown, CircleDot, Database, FileText, FolderInput, FolderPlus, Hash, Link2, Lock, Plus, Waypoints } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { StatusGlyph, type StatusKind } from '@/components/StatusGlyph';
import { Toolbar } from '@/components/ui/toolbar';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useCan, useProject, useShellActions, useWorkspace } from '@/shell/workspace';
import { NewIssueDialog } from '@/issues/NewIssue';
import { NewChannel } from '@/chat/ChatPage';
import { DocStatusTag } from '@/knowledge/DocBadges';
import { ItemIcon, KEEP_STATUS, LEAD, TRAIL, Updated, copyLink } from '@/knowledge/rows';
import { errorText } from '@/lib/errors';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { FolderNameDialog, folderMoveItems, useFolderActions } from './FolderUI';
import { appPageUrl } from '@/appPages/core';
import { useAppPages, useAppPagesAvailable } from '@/appPages/useAppPages';
import { dragRef, parseRef, useCanOrganise, useDropItem, useFileItem, useFolders, type ItemKind } from './model';

type Filed = { kind: ItemKind; id: string; folderId: Id<'folders'>; title: string; key?: string; status?: string; icon?: string; updatedAt?: number; rowCount?: number; docType?: string };

const ROUTE: Record<ItemKind, string> = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'databases' };
const FEATURE = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'docs' } as const;
/** The order a folder lists its things in: folders first, then knowledge, then the rest. */
const RANK: Record<ItemKind, number> = { doc: 0, database: 1, board: 2, channel: 3, issue: 4 };

/**
 * One folder (docs/design/kernel-ui-spec.md 7, Folders): the trail "Project / Knowledge / Research", then one list of
 * the folders inside it, its pages and databases, and its boards, channels and issues. No card and no section labels:
 * each row's icon says what it is. "New" makes something here, and the folder's own actions are in the "⋯".
 */
export function FolderPage() {
  const { projectId, folderId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const tree = useFolders(projectId);
  const folder = tree.byId.get(folderId as Id<'folders'>);
  const contents = useQuery(api.folders.contents, { projectId: projectId as Id<'projects'> });
  const navigate = useNavigate();
  const fileItem = useFileItem();
  const dropItem = useDropItem();
  const createDoc = useMutation(api.docs.create);
  const createBoard = useMutation(api.boards.create);
  const createDatabase = useMutation(api.databases.create);
  const [making, setMaking] = useState<null | 'folder' | 'issue' | 'channel'>(null);
  const canOrganise = useCanOrganise(projectId!);
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const base = `/w/${w.workspace._id}/p/${projectId}`;
  const actions = useFolderActions(folder, () => void navigate(folder?.parentId ? `${base}/f/${folder.parentId}` : `${base}/docs`, { replace: true }));
  const can = {
    chat: useCan('chat', 'edit', projectId),
    issues: useCan('issues', 'edit', projectId),
    docs: useCan('docs', 'edit', projectId),
    boards: useCan('boards', 'edit', projectId),
  };
  // The folder's App Pages, pinned first. None on a backend without them, and "App page…" only where one can be made.
  const appPages = useAppPages(w.workspace._id, projectId, { folderId: folderId ?? null });
  const { newAppPage } = useShellActions();
  const appPagesHere = useAppPagesAvailable(can.docs ? w.workspace._id : undefined);
  const late = useSkeletonDelay(contents === undefined);
  const knowledge = { label: 'Knowledge', to: `${base}/docs` };
  if (!folder) return <NotFound kind="record" noun="folder" parent={[homeCrumb(w, entry.project._id), knowledge]} back={{ label: 'Go to Knowledge', href: `${base}/docs` }} />;

  const ancestors: typeof tree.folders = [];
  for (let f = folder.parentId ? tree.byId.get(folder.parentId) : undefined; f; f = f.parentId ? tree.byId.get(f.parentId) : undefined) ancestors.unshift(f);
  const subfolders = tree.children(folder._id);
  const items = (contents ?? [])
    .filter((i) => i.folderId === folder._id)
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || (a.kind === 'doc' ? (b.updatedAt ?? 0) - (a.updatedAt ?? 0) : a.title.localeCompare(b.title)));
  const countIn = (id: Id<'folders'>) => {
    const inside = tree.within(id);
    return (contents ?? []).filter((i) => inside.has(i.folderId)).length + inside.size - 1;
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
  const newItems: MenuItemSpec[] = [
    ...(can.docs
      ? [
          { id: 'page', label: 'Page', icon: FileText, onSelect: () => void newThing('doc') },
          { id: 'database', label: 'Database', icon: Database, onSelect: () => void newThing('database') },
          ...(appPagesHere ? [{ id: 'app', label: 'App page…', icon: AppWindow, onSelect: () => newAppPage({ projectId, folderId: folder._id }) }] : []),
        ]
      : []),
    ...(can.boards ? [{ id: 'board', label: 'Board', icon: Waypoints, onSelect: () => void newThing('board') }] : []),
    ...(can.issues ? [{ id: 'issue', label: 'Issue', icon: CircleDot, onSelect: () => setMaking('issue') }] : []),
    ...(can.chat ? [{ id: 'channel', label: 'Channel', icon: Hash, onSelect: () => setMaking('channel') }] : []),
    ...(canOrganise ? [{ separator: true } as const, { id: 'folder', label: 'Folder', icon: FolderPlus, onSelect: () => setMaking('folder') }] : []),
  ];

  // Pages, databases and boards can be ticked to move, archive or delete together (KOB-146).
  const tickable = (i: Filed) => (i.kind === 'doc' || i.kind === 'database' ? can.docs : i.kind === 'board' ? can.boards : false);
  const order = items.filter(tickable).map((i) => i.id);
  const picked: Picked[] = items.filter((i) => tickable(i) && checked.has(i.id)).map((i) => ({ kind: i.kind as Picked['kind'], id: i.id, name: i.title }));
  const anyTickable = order.length > 0;

  const rowFor = (i: Filed): ReactNode => {
    const editable = can[FEATURE[i.kind]];
    const url = `${base}/${ROUTE[i.kind]}/${i.id}`;
    const lead =
      i.kind === 'issue' && i.status ? <StatusGlyph s={i.status as StatusKind} /> : i.kind === 'channel' ? <Hash className="size-4 text-faint-foreground" aria-hidden /> : i.kind === 'board' ? <Waypoints className="size-4 text-faint-foreground" aria-hidden /> : <ItemIcon icon={i.icon} kind={i.kind === 'database' ? 'database' : 'doc'} />;
    const meta = i.kind === 'issue' ? <span className="font-mono">{i.key}</span> : i.kind === 'doc' ? <DocStatusTag status={i.status} /> : i.kind === 'database' && i.rowCount !== undefined ? `${i.rowCount} ${i.rowCount === 1 ? 'row' : 'rows'}` : undefined;
    const menu: MenuItemSpec[] = [
      ...(editable ? [{ id: 'move', label: 'Move to', icon: FolderInput, items: folderMoveItems(tree, folder._id, (to) => void fileItem(i.kind, i.id, to)) }] : []),
      { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) },
    ];
    const tick = tickable(i);
    return (
      <ListRow
        key={i.kind + i.id}
        href={url}
        lead={[lead]}
        title={i.title || 'Untitled'}
        meta={meta}
        trailing={[i.updatedAt !== undefined ? <Updated key="t" at={i.updatedAt} /> : null]}
        menu={menu}
        dragData={editable ? dragRef({ kind: i.kind, id: i.id, projectId: projectId! }) : undefined}
        {...(tick
          ? { selected: checked.has(i.id), onSelectedChange: (_: boolean, range: boolean) => toggle(order, order.indexOf(i.id), range) }
          : anyTickable
            ? { onSelectedChange: () => {}, className: '[&_[data-slot=row-check]]:invisible' }
            : {})}
      />
    );
  };

  const empty = contents !== undefined && !subfolders.length && !items.length && !appPages.length;

  return (
    <>
      <PageHeader
        trail={[
          homeCrumb(w, entry.project._id),
          knowledge,
          ...ancestors.map((a) => ({ label: a.name, to: `${base}/f/${a._id}` })),
          { label: folder.name, icon: tree.locked(folder._id) ? Lock : undefined },
        ]}
        actions={
          <Toolbar
            action={newItems.length ? <NewMenu items={newItems} /> : undefined}
            more={actions.items.length ? actions.items : undefined}
          />
        }
      />
      <PageBody width="list" className="folder-page">
        {contents === undefined ? (
          late ? <ListSkeleton rows={6} columns={LEAD} trailingColumns={TRAIL} menu /> : null
        ) : empty ? (
          <Empty line="No pages in this folder" action={can.docs ? { label: 'New page', icon: Plus, onClick: () => void newThing('doc') } : undefined} />
        ) : (
          <List aria-label={`In ${folder.name}`} columns={LEAD} trailingColumns={TRAIL} className={KEEP_STATUS}>
            {subfolders.map((f) => (
              <SubfolderRow
                key={f._id}
                folderId={f._id}
                href={`${base}/f/${f._id}`}
                count={countIn(f._id)}
                draggable={canOrganise}
                spacer={anyTickable}
                onDrop={(raw) => {
                  const item = parseRef(raw);
                  if (item) dropItem(item, f.projectId, f._id);
                }}
              />
            ))}
            {appPages.map((p) => {
              const url = appPageUrl(p);
              return (
                <ListRow
                  key={`app${p._id}`}
                  href={url}
                  lead={[<ItemIcon key="i" icon={p.icon ?? undefined} kind="app" />]}
                  title={p.title || 'Untitled'}
                  meta={p.pinned ? 'Pinned' : undefined}
                  trailing={[<Updated key="t" at={p.updatedAt} />]}
                  menu={[{ id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) }]}
                  {...(anyTickable ? { onSelectedChange: () => {}, className: '[&_[data-slot=row-check]]:invisible' } : {})}
                />
              );
            })}
            {items.map(rowFor)}
          </List>
        )}
        {picked.length > 0 && (
          <ItemsBar
            workspaceId={w.workspace._id}
            label="Selected pages, databases and boards"
            picked={picked}
            shown={order.length}
            onSelectAll={() => all(order)}
            projectId={projectId}
            move
            archive={picked.some((t) => t.kind !== 'database')}
            remove
            onClear={clear}
          />
        )}
      </PageBody>
      {actions.dialogs}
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

/** A folder inside this one: opens its page, takes dropped things, and carries its own menu. */
function SubfolderRow({ folderId, href, count, draggable, spacer, onDrop }: { folderId: Id<'folders'>; href: string; count: number; draggable: boolean; spacer: boolean; onDrop: (raw: string) => void }) {
  const { projectId } = useParams();
  const tree = useFolders(projectId);
  const folder = tree.byId.get(folderId);
  const { items, dialogs } = useFolderActions(folder);
  if (!folder) return null;
  return (
    <>
      <ListRow
        href={href}
        lead={[<ItemIcon key="i" kind="folder" />]}
        title={folder.name}
        meta={folder.restrictedTo ? <Lock className="size-3 text-subtle-foreground" aria-label="Restricted" /> : undefined}
        trailing={[count ? <span key="n">{count}</span> : null]}
        menu={items}
        menuLabel={`${folder.name}: folder actions`}
        onDropRef={onDrop}
        dragData={draggable ? dragRef({ kind: 'folder', id: folder._id, projectId: folder.projectId }) : undefined}
        {...(spacer ? { onSelectedChange: () => {}, className: '[&_[data-slot=row-check]]:invisible' } : {})}
      />
      {dialogs}
    </>
  );
}

/** "New" as a ghost button with its menu (spec 2.4). */
function NewMenu({ items }: { items: MenuItemSpec[] }) {
  return (
    <DropdownMenu>
      <Hint label="New in this folder">
        <DropdownMenuTrigger render={<Button variant="ghost" size="sm" aria-label="New" data-slot="toolbar-action" />}>
          <Plus aria-hidden />
          <span className="max-md:hidden">New</span>
          <ChevronDown aria-hidden className="text-faint-foreground max-md:hidden" />
        </DropdownMenuTrigger>
      </Hint>
      <MenuPopup items={items} />
    </DropdownMenu>
  );
}
