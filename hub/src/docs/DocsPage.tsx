import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import {
  AppWindow,
  Archive,
  BookOpen,
  ChevronDown,
  CircleDashed,
  Database,
  FileText,
  Folder as FolderIcon,
  FolderInput,
  FolderPlus,
  Link2,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Shapes,
  Sheet as SheetIcon,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { FilterChips, Toolbar, type ActiveFilter, type FilterField } from '@/components/ui/toolbar';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useCan, useShellActions, useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { prefetchDocs } from '@/lib/prefetch';
import { errorText } from '@/lib/errors';
import { plainKey } from '@/lib/keys';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { templates, type DocType } from '@/knowledge/templates';
import { DocStatusTag } from '@/knowledge/DocBadges';
import { useKnowledgeView, type KnowledgeView } from '@/knowledge/view';
import { documentUrl, type KnowledgeHit, type KnowledgePage } from '@/knowledge/document';
import { useImportDocument } from '@/knowledge/ImportDocument';
import { FIELD, NO_FOLDER, STATUS_OPTIONS, TYPE_OPTIONS, keepRow, knowledgeArgs, narrows, type KnowledgeArgs } from '@/knowledge/filters';
import { ItemIcon, type ItemKind, KEEP_STATUS, LEAD, Meta, TRAIL, Updated, copyLink, databaseUrl, placeOf } from '@/knowledge/rows';
import { FolderLock, FolderNameDialog, folderMoveItems, useFolderActions } from '@/folders/FolderUI';
import { dragRef, folderTree, parseRef, useCanOrganise, useDropItem, useFileItem, useFolders, type Folder, type FolderTree } from '@/folders/model';
import { KnowledgeCollections } from './KnowledgeCollections';
import { appPageUrl, searchAppPages, updateAppPage, type AppPageSummary } from '@/appPages/core';
import { useAppPages, useAppPagesAvailable } from '@/appPages/useAppPages';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';

export type LibraryDocument = Doc<'docs'> & { effectiveFolderId?: Id<'folders'>; excerpt?: string };
type DatabaseDoc = Doc<'databases'>;
type Filed = { kind: string; id: string; folderId: Id<'folders'>; title: string; icon?: string; status?: string; docType?: string; updatedAt?: number; rowCount?: number };


export function DocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  return <DocsLibrary key={`${w.workspace._id}:${projectId ?? ''}`} projectId={projectId} />;
}

/**
 * Knowledge, for one project or the whole workspace (docs/design/kernel-ui-spec.md 7, Knowledge list). The header holds
 * Filter (type, status, project, folder, and text to search), the All and Collections switch, "New" with its menu and
 * Import in the "⋯". The body is one list on the panel: in a project, its folders as rows that open in place, then the
 * pages and databases in no folder. Filtered, or across the workspace, it is one flat list with each row's place.
 */
function DocsLibrary({ projectId }: { projectId?: string }) {
  const w = useWorkspace();
  const pid = projectId as Id<'projects'> | undefined;
  const canEdit = useCan('docs', 'edit', projectId);
  const canOrganise = useCanOrganise(projectId ?? '');
  const [view, setView] = useKnowledgeView();
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const [creating, setCreating] = useState(false);
  const [newFolder, setNewFolder] = useState(false);
  const databases: DatabaseDoc[] | undefined = useQuery(api.databases.list, { workspaceId: w.workspace._id, projectId: pid });
  const createDatabase = useMutation(api.databases.create);
  const importDocument = useAction(api.knowledge.importDocument);
  const navigate = useNavigate();
  const { newAppPage } = useShellActions();
  // "New app page" shows only on a backend with App Pages, and only for someone who can make one here.
  const appPagesHere = useAppPagesAvailable(canEdit ? w.workspace._id : undefined);
  const appPages = useAppPages(w.workspace._id, projectId);
  const tree = useFolders(projectId);
  // Rows across the workspace can sit in any project, so their folder paths come from every folder the viewer sees.
  const everyFolder = useMemo(() => folderTree(w.folders), [w.folders]);
  const base = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}`;
  const importer = useImportDocument({ workspaceId: w.workspace._id, projectId: pid });
  useEffect(prefetchDocs, []);

  const args = knowledgeArgs(filters, pid, projectId ? tree : everyFolder);
  const keep = keepRow(filters, projectId ? tree : everyFolder);
  const projectNameOf = (id?: string) => w.projects.find((p) => p.project._id === id)?.project.name;

  const newDoc = async (template: DocType = 'note') => {
    setCreating(true);
    try {
      const id = crypto.randomUUID();
      const result = await importDocument({
        workspaceId: w.workspace._id,
        projectId: pid,
        title: 'Untitled',
        markdown: templates[template].markdown,
        docType: template,
        sourceId: `template:${id}`,
        sourceHash: id,
      });
      navigate(`${documentUrl({ _id: result.docId, workspaceId: w.workspace._id, projectId })}?new=1`);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setCreating(false);
    }
  };
  const newDatabase = async (fromSheet = false) => {
    setCreating(true);
    try {
      const id = await createDatabase({ workspaceId: w.workspace._id, projectId: pid, name: 'Untitled database' });
      navigate(`${base}/databases/${id}${fromSheet ? '?import=sheet' : ''}`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setCreating(false);
    }
  };

  // N makes a page, as the command menu says (lib/shortcuts.ts, doc.new).
  useEffect(() => {
    if (!canEdit) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'n' && e.key !== 'N') || e.shiftKey || !plainKey(e) || creating) return;
      e.preventDefault();
      void newDoc();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const fields: FilterField[] = [
    { id: FIELD.type, label: 'Type', icon: Shapes, single: true, values: () => TYPE_OPTIONS.map((t) => ({ ...t, icon: FileText })) },
    { id: FIELD.status, label: 'Status', icon: CircleDashed, single: true, values: () => STATUS_OPTIONS.map((s) => ({ ...s, icon: s.id === 'archived' ? Archive : undefined })) },
    ...(projectId
      ? []
      : [
          {
            id: FIELD.project,
            label: 'Project',
            icon: BookOpen,
            single: true,
            values: () => w.projects.map((p) => ({ id: p.project._id, label: p.project.name, glyph: <CrumbMark colour={p.project.color} /> })),
          },
        ]),
    ...(projectId && tree.folders.length
      ? [
          {
            id: FIELD.folder,
            label: 'Folder',
            icon: FolderIcon,
            single: true,
            values: () => [{ id: NO_FOLDER, label: 'Not in a folder' }, ...tree.flat.map(({ folder }) => ({ id: folder._id, label: tree.path(folder._id), icon: FolderIcon }))],
          },
        ]
      : []),
  ];
  const text = { id: FIELD.text, label: 'Text' };

  const newItems: MenuItemSpec[] = [
    { id: 'page', label: 'Page', icon: FileText, shortcut: 'doc.new', onSelect: () => void newDoc() },
    {
      id: 'template',
      label: 'Page from a template',
      icon: Shapes,
      items: (Object.keys(templates) as DocType[]).filter((t) => t !== 'note').map((t) => ({ id: t, label: templates[t].label, icon: FileText, onSelect: () => void newDoc(t) })),
    },
    { separator: true },
    { id: 'database', label: 'Database', icon: Database, onSelect: () => void newDatabase() },
    { id: 'sheet', label: 'Database from a Google Sheet', icon: SheetIcon, onSelect: () => void newDatabase(true) },
    ...(appPagesHere ? [{ id: 'app', label: 'App page…', icon: AppWindow, onSelect: () => newAppPage(projectId ? { projectId } : {}) }] : []),
    ...(projectId && canOrganise ? [{ separator: true } as const, { id: 'folder', label: 'Folder', icon: FolderPlus, onSelect: () => setNewFolder(true) }] : []),
  ];

  const trail = projectId ? [homeCrumb(w, projectId), { label: 'Knowledge' }] : [{ label: 'Knowledge' }];
  const filtered = narrows(filters);

  return (
    <>
      <PageHeader
        trail={trail}
        actions={
          <Toolbar<KnowledgeView>
            filter={{ fields, value: filters, onChange: setFilters, text }}
            view={{
              'value': view,
              'onValueChange': setView,
              'aria-label': 'Knowledge view',
              'items': [
                { value: 'tree', label: 'All' },
                { value: 'collections', label: 'Collections' },
              ],
            }}
            action={canEdit ? <NewMenu items={newItems} busy={creating || importer.busy} /> : undefined}
            more={canEdit ? [{ id: 'import', label: 'Import Markdown or JSON', icon: Upload, onSelect: importer.open }] : undefined}
          />
        }
        chips={filters.length ? <FilterChips fields={fields} value={filters} onChange={setFilters} text={text} /> : undefined}
      />
      <PageBody width="list">
        {args.q ? (
          <SearchResults key={`${args.projectId ?? ''}:${args.q}`} workspaceId={w.workspace._id} projectId={args.projectId} q={args.q} projects={w.projects} folders={everyFolder} />
        ) : view === 'collections' ? (
          <KnowledgeCollections
            key={`${w.workspace._id}:${projectId ?? ''}:collections`}
            workspaceId={w.workspace._id}
            projectId={args.projectId}
            base={base}
            tree={projectId ? tree : everyFolder}
            databases={
              args.docType || args.status || args.archived
                ? []
                : (databases ?? []).filter((d) => keep({ kind: 'database', projectId: d.projectId, folderId: d.folderId }) && (!args.projectId || d.projectId === args.projectId))
            }
            docType={args.docType}
            status={args.status}
            archived={args.archived}
            canEdit={canEdit}
            onNewDoc={() => void newDoc()}
            projectNameOf={projectId ? () => undefined : projectNameOf}
            keep={keep}
            folderIds={args.folderIds}
            onOpenType={(type) => {
              setFilters((f) => [...f.filter((x) => x.field !== FIELD.type), { field: FIELD.type, op: 'is', values: [type] }]);
              setView('tree');
            }}
          />
        ) : (
          <Library
            key={`${w.workspace._id}:${projectId ?? ''}:${JSON.stringify(args)}`}
            workspaceId={w.workspace._id}
            projectId={pid}
            base={base}
            tree={tree}
            everyFolder={everyFolder}
            databases={databases}
            appPages={appPages}
            args={args}
            keep={keep}
            filtered={filtered}
            canEdit={canEdit}
            projectNameOf={projectId ? () => undefined : projectNameOf}
            onNewDoc={() => void newDoc()}
          />
        )}
      </PageBody>
      {importer.element}
      {newFolder && projectId && (
        <FolderNameDialog
          projectId={projectId}
          onClose={(id) => {
            setNewFolder(false);
            if (id) navigate(`${base}/f/${id}`);
          }}
        />
      )}
    </>
  );
}

/** "New" as a ghost button with its menu (spec 2.4): Page, a page from a template, Database, Folder. */
function NewMenu({ items, busy }: { items: MenuItemSpec[]; busy: boolean }) {
  return (
    <DropdownMenu>
      <Hint label="New page" shortcut="doc.new">
        <DropdownMenuTrigger render={<Button variant="ghost" size="sm" aria-label="New" disabled={busy} data-slot="toolbar-action" />}>
          <Plus aria-hidden />
          <span className="max-md:hidden">New</span>
          <ChevronDown aria-hidden className="text-faint-foreground max-md:hidden" />
        </DropdownMenuTrigger>
      </Hint>
      <MenuPopup items={items} />
    </DropdownMenu>
  );
}

/** A folder's path, when the viewer can see that folder. */
function pathIn(folders: FolderTree, folderId?: Id<'folders'>) {
  return folderId && folders.byId.has(folderId) ? folders.path(folderId) : undefined;
}

/** Previous and next page of a long listing, quiet, under the list. */
function Pager({ page, previous, onPrevious, onNext, label }: { page?: { isDone: boolean }; previous: unknown[]; onPrevious: () => void; onNext: () => void; label: string }) {
  if (!previous.length && (!page || page.isDone)) return null;
  return (
    <nav className="mt-4 flex items-center justify-between gap-2" aria-label={label}>
      <Button variant="ghost" size="sm" disabled={!page || !previous.length} onClick={onPrevious}>
        Previous
      </Button>
      <span className="text-xs text-subtle-foreground tabular-nums">Page {previous.length + 1}</span>
      <Button variant="ghost" size="sm" disabled={!page || page.isDone} onClick={onNext}>
        Next
      </Button>
    </nav>
  );
}

function usePager() {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  return {
    cursor,
    previous,
    back: () => {
      setCursor(previous[previous.length - 1]);
      setPrevious((items) => items.slice(0, -1));
    },
    next: (continueCursor: string) => {
      setPrevious((items) => [...items, cursor]);
      setCursor(continueCursor);
    },
  };
}

const HIT_LABEL: Record<string, string> = { app: 'App page', doc: 'Page', row: 'Database row', issue: 'Issue', message: 'Message', board: 'Board' };
const HIT_KIND: Record<string, ItemKind> = { doc: 'doc', row: 'database', issue: 'issue', message: 'message', board: 'board' };

/** Typing text in Filter searches: titles and text, as two-line rows with the match under the title. */
function SearchResults({ workspaceId, projectId, q, projects, folders }: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'>; q: string; projects: WorkspaceData['projects']; folders: FolderTree }) {
  const pager = usePager();
  const page = useQuery(api.knowledge.search, {
    workspaceId,
    q,
    ...(projectId ? { projectId } : { workspace: true }),
    paginationOpts: { numItems: 40, cursor: pager.cursor },
  }) as KnowledgePage<KnowledgeHit> | undefined;
  // App Pages are the core's own: found by title, shown above the first page of results, and nowhere on a backend
  // without them.
  const apps = useOptionalQuery(searchAppPages, pager.cursor === null ? { workspaceId, q, ...(projectId ? { projectId } : {}) } : 'skip');
  const appHits = apps.status === 'ok' ? apps.value : [];
  const late = useSkeletonDelay(page === undefined);
  if (!page) return late ? <ListSkeleton density="two-line" rows={6} columns={LEAD} /> : null;
  if (!page.page.length && !appHits.length)
    return <Empty texture={false} line={page.isDone && !pager.previous.length ? 'No results' : 'No results on this page'} />;
  return (
    <>
      <List aria-label="Search results" density="two-line" columns={LEAD}>
        {appHits.map((hit) => {
          const project = projects.find((p) => p.project._id === hit.projectId)?.project;
          const place = placeOf(projectId ? undefined : project?.name, pathIn(folders, hit.folderId));
          return (
            <ListRow
              key={`app:${hit._id}`}
              href={appPageUrl(hit)}
              lead={[<ItemIcon key="i" icon={hit.icon ?? undefined} kind="app" />]}
              title={hit.title || 'Untitled'}
              meta={[HIT_LABEL.app, place].filter(Boolean).join(' · ')}
              secondary={hit.pinned ? 'Pinned to the top of Knowledge' : undefined}
            />
          );
        })}
        {page.page.map((hit) => {
          const project = projects.find((p) => p.project._id === hit.projectId)?.project;
          const place = placeOf(projectId ? undefined : project?.name, pathIn(folders, hit.folderId));
          return (
            <ListRow
              key={`${hit.type}:${hit.id}`}
              href={hit.url}
              lead={[<ItemIcon key="i" kind={HIT_KIND[hit.type] ?? 'doc'} />]}
              title={hit.title || 'Untitled'}
              meta={[HIT_LABEL[hit.type] ?? hit.type, place].filter(Boolean).join(' · ')}
              secondary={hit.snippet}
            />
          );
        })}
      </List>
      {page.truncated && <p className="mt-3 text-xs text-subtle-foreground">Search stopped after 500 matches. Add a word to narrow it.</p>}
      <Pager page={page} previous={pager.previous} label="Search pagination" onPrevious={pager.back} onNext={() => pager.next(page.continueCursor)} />
    </>
  );
}

/** Folders a viewer has opened in the tree, per project, remembered in this browser. Blocked storage just forgets. */
function useOpenFolders(projectId?: string) {
  const key = `atlas.knowledge.open.${projectId ?? ''}`;
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    try {
      return new Set(JSON.parse(window.localStorage.getItem(key) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (id: string, value: boolean) =>
    setOpen((now) => {
      const next = new Set(now);
      if (value) next.add(id);
      else next.delete(id);
      try {
        window.localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        /* Private window or blocked storage: the tree opens closed next time. */
      }
      return next;
    });
  return [open, toggle] as const;
}

type LibraryProps = {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  base: string;
  tree: FolderTree;
  everyFolder: FolderTree;
  databases?: DatabaseDoc[];
  /** The App Pages here, pinned first; none on a backend without them. */
  appPages: AppPageSummary[];
  args: KnowledgeArgs;
  keep: ReturnType<typeof keepRow>;
  filtered: boolean;
  canEdit: boolean;
  projectNameOf: (id?: string) => string | undefined;
  onNewDoc: () => void;
};

/**
 * The All view. In a project with no filter it is a tree: the project's folders, each opening in place onto its
 * folders, pages and databases, then the pages and databases in no folder, with child pages under their parent.
 * Filtered, or across the workspace, it is one flat list, each row with its project and folder in text-3.
 */
function Library({ workspaceId, projectId, base, tree, everyFolder, databases, appPages, args, keep, filtered, canEdit, projectNameOf, onNewDoc }: LibraryProps) {
  const root = !!projectId && !filtered;
  const pager = usePager();
  const fileItem = useFileItem();
  const update = useMutation(api.docs.update);
  const updateApp = useMutation(updateAppPage);
  const dropItem = useDropItem();
  const contents = useQuery(api.folders.contents, root && projectId && tree.folders.length ? { projectId } : 'skip') as Filed[] | null | undefined;
  const page = useQuery(api.knowledge.page, {
    workspaceId,
    projectId: args.projectId,
    docType: args.docType,
    status: args.status,
    archived: args.archived,
    ...(root || args.folderIds === null ? { folderId: null } : args.folderIds ? { folderIds: args.folderIds } : {}),
    paginationOpts: { numItems: 40, cursor: pager.cursor },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const [openFolders, toggleFolder] = useOpenFolders(projectId);
  const [closedPages, setClosedPages] = useState<ReadonlySet<string>>(new Set());
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);

  const loading = page === undefined || databases === undefined || (root && tree.folders.length > 0 && contents === undefined);
  const late = useSkeletonDelay(loading);
  if (loading) return late ? <ListSkeleton rows={8} columns={LEAD} trailingColumns={TRAIL} menu /> : null;

  const docs = page.page.filter(keep);
  const ids = new Set(docs.map((d) => d._id));
  // Databases have no type or status: a filter on those leaves them out. In the tree, filed ones sit in their folder.
  const typed = !!(args.docType || args.status || args.archived);
  const inScope = (d: { projectId?: Id<'projects'>; folderId?: Id<'folders'> }) =>
    (!args.projectId || d.projectId === args.projectId) &&
    (args.folderIds === null ? !d.folderId : args.folderIds ? !!d.folderId && args.folderIds.includes(d.folderId) : true) &&
    keep({ kind: 'database', projectId: d.projectId, folderId: d.folderId });
  const shownDatabases = pager.previous.length || typed ? [] : (databases ?? []).filter((d) => (root ? !d.folderId : inScope(d)));
  const folders = root ? tree.children() : [];
  const filed = contents ?? [];
  // App Pages sit beside pages and databases. Type and status are about documents, so those filters leave them out.
  const shownAppPages = pager.previous.length || typed ? [] : appPages.filter((p) => (root ? !p.folderId : inScope(p)));

  // Rows in the order they show, so ticking with Shift picks a range and the bar can select all.
  const picks: Picked[] = [];
  const pickOf = (item: Picked) => {
    if (!canEdit) return {};
    picks.push(item);
    return {
      selected: checked.has(item.id),
      onSelectedChange: (_: boolean, range: boolean) => toggle(order, picks.findIndex((p) => p.id === item.id), range),
    };
  };
  let order: string[] = [];

  const moveItems = (kind: 'doc' | 'database', id: string, folderId?: Id<'folders'>): MenuItemSpec[] =>
    canEdit && projectId && tree.folders.length ? [{ id: 'move', label: 'Move to', icon: FolderInput, items: folderMoveItems(tree, folderId, (to) => void fileItem(kind, id, to)) }] : [];

  const archive = async (doc: { _id: Id<'docs'>; title: string }, archived: boolean) => {
    try {
      await update({ docId: doc._id, archived });
      toast(archived ? 'Page archived' : 'Page restored', {
        duration: 8000,
        action: { label: 'Undo', onClick: () => void update({ docId: doc._id, archived: !archived }).catch((e: unknown) => toast.error(errorText(e))) },
      });
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const docMenu = (doc: { _id: Id<'docs'>; title: string; archived?: boolean; parentId?: Id<'docs'> }, folderId: Id<'folders'> | undefined, url: string): MenuItemSpec[] => [
    ...(doc.parentId ? [] : moveItems('doc', doc._id, folderId)),
    { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) },
    ...(canEdit
      ? [
          { separator: true } as const,
          doc.archived
            ? { id: 'restore', label: 'Restore', icon: RotateCcw, onSelect: () => void archive(doc, false) }
            : { id: 'archive', label: 'Archive', icon: Archive, onSelect: () => void archive(doc, true) },
        ]
      : []),
  ];

  const children = new Map<string, LibraryDocument[]>();
  for (const doc of docs) {
    const parent = root && doc.parentId && ids.has(doc.parentId) && doc.parentId !== doc._id ? doc.parentId : '';
    children.set(parent, [...(children.get(parent) ?? []), doc]);
  }

  const docRow = (doc: LibraryDocument, depth: number, seen = new Set<string>()): ReactNode[] => {
    if (seen.has(doc._id)) return [];
    const kids = root ? (children.get(doc._id) ?? []) : [];
    const open = !closedPages.has(doc._id);
    const folderId = doc.effectiveFolderId ?? doc.folderId;
    const url = documentUrl(doc);
    const next = new Set(seen).add(doc._id);
    return [
      <ListRow
        key={doc._id}
        href={url}
        depth={root ? depth : undefined}
        expanded={kids.length ? open : undefined}
        onExpandedChange={(v) =>
          setClosedPages((now) => {
            const s = new Set(now);
            if (v) s.delete(doc._id);
            else s.add(doc._id);
            return s;
          })
        }
        lead={[<ItemIcon key="i" icon={doc.icon} kind="doc" />]}
        title={doc.title || 'Untitled'}
        meta={<Meta place={root || doc.parentId ? undefined : placeOf(projectNameOf(doc.projectId), pathIn(everyFolder, folderId))} status={<DocStatusTag status={doc.status} archived={doc.archived} reviewDueAt={doc.reviewDueAt} />} />}
        trailing={[<Updated key="t" at={doc.updatedAt} />]}
        menu={docMenu(doc, doc.folderId, url)}
        dragData={canEdit && doc.projectId && !doc.parentId ? dragRef({ kind: 'doc', id: doc._id, projectId: doc.projectId }) : undefined}
        {...pickOf({ kind: 'doc', id: doc._id, name: doc.title || 'Untitled' })}
      />,
      ...(open ? kids.flatMap((kid) => docRow(kid, depth + 1, next)) : []),
    ];
  };

  const databaseRow = (d: { id: string; title: string; icon?: string; folderId?: Id<'folders'>; projectId?: string; rowCount?: number }, depth: number, flat: boolean) => {
    const url = databaseUrl(workspaceId, d.id, d.projectId);
    return (
      <ListRow
        key={d.id}
        href={url}
        depth={root ? depth : undefined}
        lead={[<ItemIcon key="i" icon={d.icon} kind="database" />]}
        title={d.title || 'Untitled database'}
        meta={<Meta place={[flat ? placeOf(projectNameOf(d.projectId), pathIn(everyFolder, d.folderId)) : '', d.rowCount !== undefined ? `${d.rowCount} ${d.rowCount === 1 ? 'row' : 'rows'}` : ''].filter(Boolean).join(' · ')} />}
        menu={[...moveItems('database', d.id, d.folderId), { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) }]}
        dragData={canEdit && d.projectId ? dragRef({ kind: 'database', id: d.id, projectId: d.projectId }) : undefined}
        {...pickOf({ kind: 'database', id: d.id, name: d.title || 'Untitled database' })}
      />
    );
  };

  const setPinned = (p: AppPageSummary, pinned: boolean) =>
    void updateApp({ pageId: p._id, expectedVersion: p.version, pinned }).then(
      () => toast(pinned ? 'Pinned to the top of Knowledge' : 'Unpinned'),
      (e: unknown) => toast.error(errorText(e)),
    );

  const appRow = (p: AppPageSummary, depth: number, flat: boolean) => {
    const url = appPageUrl(p);
    return (
      <ListRow
        key={p._id}
        href={url}
        depth={root ? depth : undefined}
        lead={[<ItemIcon key="i" icon={p.icon ?? undefined} kind="app" />]}
        title={p.title || 'Untitled'}
        meta={<Meta place={[flat ? placeOf(projectNameOf(p.projectId), pathIn(everyFolder, p.folderId)) : '', p.pinned ? 'Pinned' : ''].filter(Boolean).join(' · ')} />}
        trailing={[<Updated key="t" at={p.updatedAt} />]}
        menu={[
          { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) },
          ...(canEdit
            ? [p.pinned ? { id: 'unpin', label: 'Unpin', icon: PinOff, onSelect: () => setPinned(p, false) } : { id: 'pin', label: 'Pin to top', icon: Pin, onSelect: () => setPinned(p, true) }]
            : []),
        ]}
      />
    );
  };

  const folderRows = (folder: Folder, depth: number): ReactNode[] => {
    const open = openFolders.has(folder._id);
    const inside = filed.filter((i) => i.folderId === folder._id && (i.kind === 'doc' || i.kind === 'database'));
    const appsInside = appPages.filter((p) => p.folderId === folder._id);
    const subfolders = tree.children(folder._id);
    return [
      <FolderRow
        key={folder._id}
        folder={folder}
        depth={depth}
        href={`${base}/f/${folder._id}`}
        open={open}
        count={inside.length + appsInside.length + subfolders.length}
        onOpenChange={(v) => toggleFolder(folder._id, v)}
        onDrop={(raw) => {
          const item = parseRef(raw);
          if (item && dropItem(item, folder.projectId, folder._id)) toggleFolder(folder._id, true);
        }}
        draggable={canEdit}
      />,
      ...(open
        ? [
            ...subfolders.flatMap((f) => folderRows(f, depth + 1)),
            ...appsInside.map((p) => appRow(p, depth + 1, false)),
            ...inside
              .filter((i) => i.kind === 'doc')
              .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
              .map((i) => {
                const url = `${base}/docs/${i.id}`;
                const doc = { _id: i.id as Id<'docs'>, title: i.title };
                return (
                  <ListRow
                    key={i.id}
                    href={url}
                    depth={depth + 1}
                    lead={[<ItemIcon key="i" icon={i.icon} kind="doc" />]}
                    title={i.title || 'Untitled'}
                    meta={<Meta status={<DocStatusTag status={i.status} />} />}
                    trailing={[<Updated key="t" at={i.updatedAt} />]}
                    menu={docMenu(doc, folder._id, url)}
                    dragData={canEdit ? dragRef({ kind: 'doc', id: i.id, projectId: folder.projectId }) : undefined}
                    {...pickOf({ kind: 'doc', id: i.id, name: i.title || 'Untitled' })}
                  />
                );
              }),
            ...inside
              .filter((i) => i.kind === 'database')
              .sort((a, b) => a.title.localeCompare(b.title))
              .map((i) => databaseRow({ ...i, folderId: folder._id, projectId: folder.projectId }, depth + 1, false)),
          ]
        : []),
    ];
  };

  const roots = root ? (children.get('') ?? []) : docs;
  const rows: ReactNode[] = [
    ...folders.flatMap((f) => folderRows(f, 0)),
    ...shownAppPages.map((p) => appRow(p, 0, !root)),
    ...shownDatabases.map((d) => databaseRow({ id: d._id, title: d.name, icon: d.icon, folderId: d.folderId, projectId: d.projectId, rowCount: d.rowCount }, 0, !root)),
    ...roots.flatMap((doc) => docRow(doc, 0)),
  ];
  order = picks.map((p) => p.id);
  const chosen = picks.filter((p) => checked.has(p.id));

  if (!rows.length) {
    const first = page.isDone && !pager.previous.length;
    return (
      <>
        <Empty
          texture={first && !filtered}
          line={!first ? 'No matches on this page' : args.archived ? 'Nothing archived' : filtered ? 'No pages match these filters' : 'No pages yet'}
          hint={first && !filtered && canEdit ? 'Press N to add one' : undefined}
          action={first && !filtered && canEdit ? { label: 'New page', icon: Plus, onClick: onNewDoc } : undefined}
        />
        <Pager page={page} previous={pager.previous} label="Library pagination" onPrevious={pager.back} onNext={() => pager.next(page.continueCursor)} />
      </>
    );
  }

  return (
    <>
      <List
        aria-label={projectId ? 'Folders, pages and databases' : 'Pages and databases'}
        mode={root ? 'tree' : 'grid'}
        columns={LEAD}
        trailingColumns={TRAIL}
        // A folder is not ticked with pages (the bar files and archives pages), but it keeps the checkbox's room, so
        // its icon lines up with the pages' icons at the same depth.
        reserve={{ check: canEdit }}
        className={KEEP_STATUS}
      >
        {rows}
      </List>
      <Pager page={page} previous={pager.previous} label="Library pagination" onPrevious={pager.back} onNext={() => pager.next(page.continueCursor)} />
      {chosen.length > 0 && (
        <ItemsBar
          workspaceId={workspaceId}
          label="Selected pages and databases"
          picked={chosen}
          shown={order.length}
          onSelectAll={() => all(order)}
          projectId={projectId}
          move={!!projectId}
          archive={chosen.some((t) => t.kind === 'doc' && !docs.find((d) => d._id === t.id)?.archived)}
          restore={chosen.some((t) => !!docs.find((d) => d._id === t.id)?.archived)}
          remove
          onClear={clear}
        />
      )}
    </>
  );
}

/** A folder in the tree: opens in place, links to its page, takes dropped pages, and carries the folder's menu. */
function FolderRow({ folder, depth, href, open, count, onOpenChange, onDrop, draggable }: { folder: Folder; depth: number; href: string; open: boolean; count: number; onOpenChange: (v: boolean) => void; onDrop: (raw: string) => void; draggable: boolean }) {
  const { items, dialogs } = useFolderActions(folder);
  return (
    <>
      <ListRow
        href={href}
        depth={depth}
        expanded={count ? open : undefined}
        onExpandedChange={onOpenChange}
        lead={[<ItemIcon key="i" kind="folder" open={open && count > 0} />]}
        title={folder.name}
        meta={folder.restrictedTo ? <FolderLock own /> : undefined}
        trailing={[count ? <span key="n">{count}</span> : null]}
        menu={items}
        menuLabel={`${folder.name}: folder actions`}
        onDropRef={onDrop}
        dragData={draggable ? dragRef({ kind: 'folder', id: folder._id, projectId: folder.projectId }) : undefined}
      />
      {dialogs}
    </>
  );
}
