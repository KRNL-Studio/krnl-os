import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { prefetchDocs } from '@/lib/prefetch';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronDown, Database, FileText, Folder as FolderIcon, AppWindow, Pin, Plus, Search, SlidersHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OptionSelect } from '@/components/OptionSelect';
import { statuses, templates, type DocType } from '@/knowledge/templates';
import { DocStatusBadge, DocTypeTag } from '@/knowledge/DocBadges';
import { useKnowledgeView, type KnowledgeView } from '@/knowledge/view';
import { documentUrl, type KnowledgeHit, type KnowledgePage } from '@/knowledge/document';
import { ImportDocument } from '@/knowledge/ImportDocument';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { homeCrumb } from '@/shell/crumbs';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useCan, useShellActions, useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { FolderChip, FolderLock, FolderPicker } from '@/folders/FolderUI';
import { dragProps, folderTree, useFileItem, useFolders, type FolderTree } from '@/folders/model';
import { KnowledgeCollections } from './KnowledgeCollections';
import { plural, useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar } from '@/components/ItemsBar';
import { appPageUrl, knowledgePages, searchAppPages, type AppPageSummary } from '@/appPages/core';
import { useAppPages, useAppPagesAvailable } from '@/appPages/useAppPages';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';

export type LibraryDocument = Doc<'docs'> & { effectiveFolderId?: Id<'folders'>; excerpt?: string };
type Status = NonNullable<Doc<'docs'>['status']>;
type DatabaseDoc = Doc<'databases'>;

export function DocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  return <DocsLibrary key={`${w.workspace._id}:${projectId ?? ''}`} projectId={projectId} />;
}

/** Knowledge for one project, or for the whole workspace when there is no project. */
function DocsLibrary({ projectId }: { projectId?: string }) {
  const w = useWorkspace();
  const pid = projectId as Id<'projects'> | undefined;
  const canEdit = useCan('docs', 'edit', projectId);
  const [view, setView] = useKnowledgeView();
  const [search, setSearch] = useState('');
  const q = useDeferredValue(search.trim());
  // Search covers the current project unless the viewer asks for every project.
  const [scope, setScope] = useState<'project' | 'all'>(projectId ? 'project' : 'all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [typeFilter, setTypeFilter] = useState<DocType | ''>('');
  const [statusFilter, setStatusFilter] = useState<Status | ''>('');
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const databases: DatabaseDoc[] = useQuery(api.databases.list, { workspaceId: w.workspace._id, projectId: pid }) ?? [];
  const createDatabase = useMutation(api.databases.create);
  const importDocument = useAction(api.knowledge.importDocument);
  const navigate = useNavigate();
  const { newAppPage } = useShellActions();
  const appPagesHere = useAppPagesAvailable(canEdit ? w.workspace._id : undefined);
  const tree = useFolders(projectId);
  // Search hits can sit in any project, so their folder paths come from every folder the viewer sees.
  const everyFolder = useMemo(() => folderTree(w.folders), [w.folders]);
  const base = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}`;
  useEffect(prefetchDocs, []);
  const filtering = !!(typeFilter || statusFilter || archived);
  const scopedProject = scope === 'project' ? pid : undefined;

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

  const trail = [homeCrumb(w, projectId), { label: projectId ? 'Knowledge' : 'All knowledge' }];
  const placeholder = projectId
    ? `Search ${w.projects.find((p) => p.project._id === projectId)?.project.name ?? 'this project'}`
    : 'Search all knowledge';

  return (
    <>
      <PageHeader trail={trail}>
        {canEdit && (
          <>
            <ImportDocument workspaceId={w.workspace._id} projectId={pid} disabled={creating} compact />
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" disabled={creating} aria-label="New" />}>
                <Plus />
                <span>{creating ? 'Creating…' : 'New'}</span>
                <ChevronDown />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-56">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Document</DropdownMenuLabel>
                  {Object.entries(templates).map(([value, item]) => (
                    <DropdownMenuItem key={value} onClick={() => void newDoc(value as DocType)}>
                      <FileText />
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Database</DropdownMenuLabel>
                  <DropdownMenuItem onClick={() => void newDatabase()}>
                    <Database />
                    Empty database
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void newDatabase(true)}>
                    <Database />
                    From a Google Sheet
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                {appPagesHere && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>App page</DropdownMenuLabel>
                      <DropdownMenuItem onClick={() => newAppPage(projectId ? { projectId } : {})}>
                        <AppWindow />
                        New app page…
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 basis-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              aria-label={placeholder}
              placeholder={placeholder}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="pl-8"
            />
          </div>
          {!q && view === 'tree' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setFiltersOpen((value) => !value)}
              aria-expanded={filtersOpen}
              aria-controls="document-filters"
            >
              <SlidersHorizontal />
              Filters
              {filtering && ` (${Number(!!typeFilter) + Number(!!statusFilter) + Number(archived)})`}
            </Button>
          )}
          <Tabs value={view} onValueChange={(next) => setView(next as KnowledgeView)}>
            <TabsList aria-label="Knowledge view" className="h-8">
              <TabsTrigger value="tree" className="px-3 text-sm">
                Tree
              </TabsTrigger>
              <TabsTrigger value="collections" className="px-3 text-sm">
                Collections
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        {q && projectId && (
          <ScopeChips
            scope={scope}
            onChange={setScope}
            projectName={w.projects.find((p) => p.project._id === projectId)?.project.name ?? 'This project'}
          />
        )}
        {q ? (
          <SearchResults
            key={`${w.workspace._id}:${projectId ?? ''}:${scope}:${q}`}
            workspaceId={w.workspace._id}
            projectId={scopedProject}
            q={q}
            projects={w.projects}
            folders={everyFolder}
          />
        ) : view === 'collections' ? (
          <KnowledgeCollections
            key={`${w.workspace._id}:${projectId ?? ''}:collections`}
            workspaceId={w.workspace._id}
            projectId={pid}
            base={base}
            tree={tree}
            databases={databases}
            canEdit={canEdit}
            projectNameOf={(id) => w.projects.find((p) => p.project._id === id)?.project.name}
            onOpenType={(type) => {
              setTypeFilter(type);
              setView('tree');
            }}
          />
        ) : (
          <>
            {filtersOpen && (
              <FilterPanel
                typeFilter={typeFilter}
                onType={setTypeFilter}
                statusFilter={statusFilter}
                onStatus={setStatusFilter}
                archived={archived}
                onArchived={setArchived}
              />
            )}
            <TreeLibrary
              key={`${w.workspace._id}:${projectId ?? ''}:${typeFilter}:${statusFilter}:${archived}`}
              workspaceId={w.workspace._id}
              projectId={pid}
              base={base}
              tree={tree}
              everyFolder={everyFolder}
              projects={w.projects}
              databases={databases}
              docType={typeFilter || undefined}
              status={statusFilter || undefined}
              archived={archived}
              canEdit={canEdit}
              creating={creating}
              onNewDoc={() => newDoc()}
            />
          </>
        )}
      </div>
    </>
  );
}

/** Search scope: the current project, or every project in the workspace. */
function ScopeChips({
  scope,
  onChange,
  projectName,
}: {
  scope: 'project' | 'all';
  onChange: (scope: 'project' | 'all') => void;
  projectName: string;
}) {
  const chip = (value: 'project' | 'all', label: string) => (
    <button
      type="button"
      aria-pressed={scope === value}
      onClick={() => onChange(value)}
      className="inline-flex h-7 items-center rounded-full border px-3 text-sm transition-colors aria-pressed:border-foreground/40 aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-foreground not-aria-pressed:border-border not-aria-pressed:text-muted-foreground not-aria-pressed:hover:text-foreground"
    >
      {label}
    </button>
  );
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
      role="group"
      aria-label="Search scope"
    >
      <span>Searching</span>
      {chip('project', projectName)}
      {chip('all', 'All projects')}
    </div>
  );
}

function FilterPanel({
  typeFilter,
  onType,
  statusFilter,
  onStatus,
  archived,
  onArchived,
}: {
  typeFilter: DocType | '';
  onType: (value: DocType | '') => void;
  statusFilter: Status | '';
  onStatus: (value: Status | '') => void;
  archived: boolean;
  onArchived: (value: boolean) => void;
}) {
  return (
    <Card id="document-filters" className="flex flex-wrap items-center gap-3 p-3">
      <OptionSelect
        size="sm"
        className="min-w-36"
        aria-label="Type"
        value={typeFilter}
        onChange={(next) => onType(next as DocType | '')}
        options={[
          { value: '', label: 'All types' },
          ...Object.entries(templates).map(([value, item]) => ({ value: value as DocType, label: item.label })),
        ]}
      />
      <OptionSelect
        size="sm"
        className="min-w-36"
        aria-label="Status"
        value={statusFilter}
        onChange={(next) => onStatus(next as Status | '')}
        options={[
          { value: '', label: 'All statuses' },
          ...statuses.map((value) => ({
            value,
            label: value.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase()),
          })),
        ]}
      />
      <label className="flex items-center gap-2 text-base text-muted-foreground">
        <Switch checked={archived} onCheckedChange={onArchived} aria-label="Show archived" />
        Show archived
      </label>
    </Card>
  );
}

function Pagination({
  page,
  previous,
  onPrevious,
  onNext,
  label = 'Library pagination',
}: {
  page?: KnowledgePage<unknown>;
  previous: (string | null)[];
  onPrevious: () => void;
  onNext: () => void;
  label?: string;
}) {
  if (!previous.length && page?.isDone) return null;
  return (
    <nav className="mt-4 flex items-center justify-between gap-2" aria-label={label}>
      <Button variant="outline" disabled={!page || !previous.length} onClick={onPrevious}>
        Previous
      </Button>
      <span className="text-xs text-muted-foreground">Page {previous.length + 1}</span>
      <Button variant="outline" disabled={!page || page.isDone} onClick={onNext}>
        Next
      </Button>
    </nav>
  );
}

/** Where a row lives, for rows in a flat list: its project (across the workspace) and its folder path. */
function PlaceLine({
  projectName,
  folders,
  folderId,
}: {
  projectName?: string;
  folders: FolderTree;
  folderId?: Id<'folders'>;
}) {
  if (!projectName && !folderId) return null;
  return (
    <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      {projectName && <span className="truncate font-medium text-ink-700">{projectName}</span>}
      {folderId && <FolderChip tree={folders} folderId={folderId} className="max-w-full" />}
    </span>
  );
}

function SearchResults({
  workspaceId,
  projectId,
  q,
  projects,
  folders,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  q: string;
  projects: WorkspaceData['projects'];
  folders: FolderTree;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const page = useQuery(api.knowledge.search, {
    workspaceId,
    q,
    ...(projectId ? { projectId } : { workspace: true }),
    paginationOpts: { numItems: 40, cursor },
  }) as KnowledgePage<KnowledgeHit> | undefined;
  // App Pages are the core's own: found by title, shown above the first page of results, and nowhere on a
  // backend without them.
  const apps = useOptionalQuery(
    searchAppPages,
    cursor === null ? { workspaceId, q, ...(projectId ? { projectId } : {}) } : 'skip',
  );
  const appHits = apps.status === 'ok' ? apps.value : [];
  return (
    <>
      {appHits.length > 0 && (
        <Card variant="list" render={<ul />} className="mb-3" aria-label="App pages">
          {appHits.map((hit) => (
            <li key={`app:${hit._id}`}>
              <Link
                to={appPageUrl(hit)}
                className="block px-4 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <AppWindow className="size-3" aria-hidden />
                  App page
                </span>
                <span className="block break-words text-base font-medium">{hit.title}</span>
                <PlaceLine
                  projectName={projects.find((p) => p.project._id === hit.projectId)?.project.name}
                  folders={folders}
                  folderId={hit.folderId}
                />
              </Link>
            </li>
          ))}
        </Card>
      )}
      <div aria-live="polite" aria-busy={!page}>
        {!page ? (
          <p className="text-base text-muted-foreground">Searching…</p>
        ) : !page.page.length && appHits.length ? null : !page.page.length ? (
          <Empty title={page.isDone && !previous.length ? 'No results' : 'No results on this page'}>
            {page.isDone
              ? projectId
                ? 'Try another phrase, or search all projects.'
                : 'Try another phrase.'
              : 'Continue to the next page to search more.'}
          </Empty>
        ) : (
          <Card variant="list" render={<ul />}>
            {page.page.map((hit) => {
              const project = projects.find((p) => p.project._id === hit.projectId)?.project;
              return (
                <li key={`${hit.type}:${hit.id}`}>
                  <Link
                    to={hit.url}
                    className="block px-4 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="text-xs text-muted-foreground">{HIT_LABEL[hit.type] ?? hit.type}</span>
                    <span className="block break-words text-base font-medium">{hit.title}</span>
                    <span className="line-clamp-2 break-words text-base text-muted-foreground">{hit.snippet}</span>
                    <PlaceLine projectName={project?.name} folders={folders} folderId={hit.folderId} />
                  </Link>
                </li>
              );
            })}
          </Card>
        )}
      </div>
      {page?.truncated && (
        <p className="mt-3 text-sm text-muted-foreground">
          Search stopped after 500 matches, so some may be missing. Add a word or two to narrow it.
        </p>
      )}
      <Pagination
        page={page}
        previous={previous}
        label="Search pagination"
        onPrevious={() => {
          setCursor(previous[previous.length - 1]);
          setPrevious((items) => items.slice(0, -1));
        }}
        onNext={() => {
          if (page) {
            setPrevious((items) => [...items, cursor]);
            setCursor(page.continueCursor);
          }
        }}
      />
    </>
  );
}

const HIT_LABEL: Record<string, string> = {
  doc: 'Page',
  row: 'Database row',
  issue: 'Issue',
  message: 'Message',
  board: 'Board',
};

/**
 * The Tree view. At a project's root (no filter) it lists the project's folders, then the pages
 * and databases that are in no folder. Filtered, or in the workspace, it is one flat list with
 * each row's project and folder.
 */
function TreeLibrary({
  workspaceId,
  projectId,
  base,
  tree,
  everyFolder,
  projects,
  databases,
  docType,
  status,
  archived,
  canEdit,
  creating,
  onNewDoc,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  base: string;
  tree: FolderTree;
  everyFolder: FolderTree;
  projects: WorkspaceData['projects'];
  databases: DatabaseDoc[];
  docType?: DocType;
  status?: Status;
  archived: boolean;
  canEdit: boolean;
  creating: boolean;
  onNewDoc: () => Promise<void>;
}) {
  const filtering = !!(docType || status || archived);
  const root = !!projectId && !filtering;
  const contents = useQuery(api.folders.contents, root && projectId ? { projectId } : 'skip');
  // App Pages sit beside pages and databases. Filters are about documents, so a filtered list leaves them out.
  const everyAppPage = useAppPages(workspaceId, projectId);
  const appPages = filtering ? [] : root ? knowledgePages(everyAppPage, { folderId: null }) : everyAppPage;
  const folders = root ? tree.children() : [];
  const countIn = (id: Id<'folders'>) => {
    const inside = tree.within(id);
    const pages =
      (contents ?? []).filter((item) => (item.kind === 'doc' || item.kind === 'database') && inside.has(item.folderId))
        .length + everyAppPage.filter((p) => p.folderId && inside.has(p.folderId)).length;
    const below = inside.size - 1;
    return [
      pages ? `${pages} ${pages === 1 ? 'item' : 'items'}` : 'Empty',
      below ? `${below} ${below === 1 ? 'folder' : 'folders'}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const shownDatabases = filtering ? [] : databases.filter((d) => (root ? !d.folderId : true));
  const projectNameOf = (id?: string) => projects.find((p) => p.project._id === id)?.project.name;

  return (
    <div className="space-y-6">
      {folders.length > 0 && (
        <section aria-label="Folders">
          <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">Folders</h2>
          <Card variant="list" render={<ul />}>
            {folders.map((folder) => (
              <li key={folder._id}>
                <Link
                  to={`${base}/f/${folder._id}`}
                  className="flex min-h-12 items-center gap-3 px-4 py-2.5 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate text-base font-medium">{folder.name}</span>
                    {folder.restrictedTo && <FolderLock own />}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">{countIn(folder._id)}</span>
                </Link>
              </li>
            ))}
          </Card>
        </section>
      )}
      <section aria-label={root && folders.length ? 'Not in a folder' : 'Pages and databases'}>
        {root && folders.length > 0 && (
          <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">Not in a folder</h2>
        )}
        <DocList
          workspaceId={workspaceId}
          projectId={projectId}
          base={base}
          everyFolder={everyFolder}
          projectNameOf={projectNameOf}
          root={root}
          hasFolders={folders.length > 0}
          docType={docType}
          status={status}
          archived={archived}
          canEdit={canEdit}
          creating={creating}
          databases={shownDatabases}
          appPages={appPages}
          filtering={filtering}
          onNewDoc={onNewDoc}
        />
      </section>
    </div>
  );
}

function DocList({
  workspaceId,
  projectId,
  base,
  everyFolder,
  projectNameOf,
  root,
  hasFolders,
  docType,
  status,
  archived,
  canEdit,
  creating,
  databases,
  appPages,
  filtering,
  onNewDoc,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  base: string;
  everyFolder: FolderTree;
  projectNameOf: (id?: string) => string | undefined;
  root: boolean;
  hasFolders: boolean;
  docType?: DocType;
  status?: Status;
  archived: boolean;
  canEdit: boolean;
  creating: boolean;
  databases: DatabaseDoc[];
  appPages: AppPageSummary[];
  filtering: boolean;
  onNewDoc: () => Promise<void>;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const fileItem = useFileItem();
  const [now] = useState(Date.now);
  const page = useQuery(api.knowledge.page, {
    workspaceId,
    projectId,
    docType,
    status,
    archived,
    ...(root ? { folderId: null } : {}),
    paginationOpts: { numItems: 40, cursor },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const docs = page?.page ?? [];
  const ids = new Set(docs.map((doc) => doc._id));
  // Ticking several pages and databases to move, archive, restore or delete them together (KOB-146).
  const showDatabases = databases.length > 0 && !previous.length;
  const showAppPages = appPages.length > 0 && !previous.length;
  const tickable = [
    ...(showDatabases
      ? databases.map((d) => ({ kind: 'database' as const, id: d._id, name: d.name, archived: false }))
      : []),
    ...docs.map((d) => ({ kind: 'doc' as const, id: d._id, name: d.title || 'Untitled', archived: !!d.archived })),
  ];
  const order: string[] = tickable.map((t) => t.id);
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const chosen = tickable.filter((t) => checked.has(t.id));
  const tick = (id: string, name: string) =>
    canEdit && (
      <SelectCheck
        name={name}
        checked={checked.has(id)}
        onCheck={(range) => toggle(order, order.indexOf(id), range)}
        className="doc-select absolute top-4 left-3"
      />
    );
  const children = new Map<string, LibraryDocument[]>();
  for (const doc of docs) {
    const parent = doc.parentId && ids.has(doc.parentId) && doc.parentId !== doc._id ? doc.parentId : '';
    children.set(parent, [...(children.get(parent) ?? []), doc]);
  }
  const renderDoc = (doc: LibraryDocument, ancestors = new Set<string>()): React.ReactNode => {
    if (ancestors.has(doc._id)) return null;
    const descendants = children.get(doc._id) ?? [];
    const next = new Set(ancestors).add(doc._id);
    const folderId = doc.effectiveFolderId ?? doc.folderId;
    const canFile = canEdit && !!projectId && !doc.parentId;
    const reviewDue = doc.reviewDueAt !== undefined && doc.reviewDueAt < now && doc.status !== 'approved';
    return (
      <li key={doc._id} className="relative" data-select-row>
        {tick(doc._id, doc.title || 'Untitled')}
        <Link
          to={documentUrl(doc)}
          {...dragProps({ kind: 'doc', id: doc._id, projectId: projectId ?? '' }, canFile)}
          className={cn(
            'doc-library-row flex items-start gap-3 py-3 pr-2 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring',
            canEdit ? 'pl-9' : 'pl-2',
          )}
        >
          <span className="mt-0.5 flex w-6 shrink-0 justify-center text-lg leading-none" aria-hidden>
            {doc.icon ?? <FileText className="size-5 text-muted-foreground" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="doc-library-title block truncate text-base font-medium">{doc.title}</span>
            {(doc.excerpt || doc.markdown) && (
              <span className="doc-library-excerpt mt-0.5 line-clamp-1 text-base text-muted-foreground">
                {doc.excerpt ?? doc.markdown.replace(/[#>*_`]/g, '').slice(0, 160)}
              </span>
            )}
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <DocTypeTag docType={doc.docType} />
              <DocStatusBadge status={doc.status} archived={doc.archived} reviewDueAt={doc.reviewDueAt} />
              {reviewDue && <span className="text-xs text-warning-fg">Review due</span>}
              {doc.parentId && !ids.has(doc.parentId) && (
                <span className="text-xs text-muted-foreground">Child page</span>
              )}
            </span>
            {!root && !doc.parentId && (
              <PlaceLine projectName={projectNameOf(doc.projectId)} folders={everyFolder} folderId={folderId} />
            )}
            <span className="mt-1 block truncate text-xs text-muted-foreground sm:hidden">
              {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
            </span>
          </span>
          <span className="hidden shrink-0 pt-0.5 text-xs text-muted-foreground sm:inline">
            {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
          </span>
          {canFile && <span className="w-7 shrink-0" aria-hidden />}
        </Link>
        {canFile && (
          <FolderPicker
            compact
            row={doc.title}
            projectId={projectId ?? ''}
            value={doc.folderId}
            onChange={(to) => void fileItem('doc', doc._id, to)}
            className="doc-folder-picker absolute top-2.5 right-2"
          />
        )}
        {descendants.length > 0 && (
          <ul className={next.size < 4 ? 'ml-4 border-l border-border sm:ml-6' : 'border-l border-border'}>
            {descendants.map((child) => renderDoc(child, next))}
          </ul>
        )}
      </li>
    );
  };
  const roots = children.get('') ?? [];
  // Nothing unfiled is fine when folders above it say where things are.
  const nothingHere = !docs.length && !showDatabases && !showAppPages && !(root && hasFolders && page?.isDone && !previous.length);
  return (
    <>
      <div aria-live="polite" aria-busy={!page}>
        {!page ? (
          <p className="text-base text-muted-foreground">Loading…</p>
        ) : nothingHere ? (
          <Empty
            title={
              !page.isDone || previous.length
                ? 'No matches on this page yet'
                : filtering
                  ? 'No documents match these filters'
                  : archived
                    ? 'No archived documents'
                    : 'No documents yet'
            }
            action={canEdit && !archived && !filtering && page.isDone && !previous.length && { label: <><Plus /> New document</>, disabled: creating, onClick: () => void onNewDoc() }}
          >
            {!page.isDone
              ? 'Continue to the next page to check more.'
              : root
                ? 'Create a page or database here, or drag one onto a folder.'
                : 'Create a document or import a Markdown or JSON file.'}
          </Empty>
        ) : docs.length || showDatabases || showAppPages ? (
          <Card variant="list" render={<ul />} data-selecting={checked.size ? '' : undefined}>
            {showAppPages &&
              appPages.map((p) => (
                <AppPageRow key={p._id} page={p} indent={canEdit} root={root} folders={everyFolder} projectNameOf={projectNameOf} />
              ))}
            {showDatabases &&
              databases.map((d) => (
                <li key={d._id} className="relative" data-select-row>
                  {tick(d._id, d.name)}
                  <Link
                    to={`${base}/databases/${d._id}`}
                    {...dragProps({ kind: 'database', id: d._id, projectId: projectId ?? '' }, canEdit && !!projectId)}
                    onFocus={() => void import('@/databases/DatabasePage')}
                    className={cn(
                      'doc-library-row flex items-start gap-3 py-3 pr-2 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring',
                      canEdit ? 'pl-9' : 'pl-2',
                    )}
                  >
                    <span className="mt-0.5 flex w-6 shrink-0 justify-center text-lg leading-none" aria-hidden>
                      {d.icon ?? <Database className="size-5 text-muted-foreground" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="doc-library-title block truncate text-base font-medium">{d.name}</span>
                      <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge tone="neutral" variant="outline">
                          Database
                        </Badge>
                        <span>{plural(d.rowCount, 'row')}</span>
                      </span>
                      {!root && (
                        <PlaceLine
                          projectName={projectNameOf(d.projectId)}
                          folders={everyFolder}
                          folderId={d.folderId}
                        />
                      )}
                    </span>
                    {canEdit && projectId && <span className="w-7 shrink-0" aria-hidden />}
                  </Link>
                  {/* Filed from its row like a page is, rather than only by ticking it first. */}
                  {canEdit && projectId && (
                    <FolderPicker
                      compact
                      row={d.name}
                      projectId={projectId}
                      value={d.folderId}
                      onChange={(to) => void fileItem('database', d._id, to)}
                      className="doc-folder-picker absolute top-2.5 right-2"
                    />
                  )}
                </li>
              ))}
            {(roots.length ? roots : docs).map((doc) => renderDoc(doc))}
          </Card>
        ) : null}
      </div>
      {chosen.length > 0 && (
        <ItemsBar
          workspaceId={workspaceId}
          label="Selected pages and databases"
          picked={chosen}
          shown={order.length}
          onSelectAll={() => all(order)}
          projectId={projectId}
          move={!!projectId}
          archive={chosen.some((t) => t.kind === 'doc' && !t.archived)}
          restore={chosen.some((t) => t.archived)}
          remove
          onClear={clear}
        />
      )}
      <Pagination
        page={page}
        previous={previous}
        onPrevious={() => {
          setCursor(previous[previous.length - 1]);
          setPrevious((items) => items.slice(0, -1));
        }}
        onNext={() => {
          if (page) {
            setPrevious((items) => [...items, cursor]);
            setCursor(page.continueCursor);
          }
        }}
      />
    </>
  );
}

/** An App Page in the Knowledge list: its own icon and tag, opening on its own route. */
function AppPageRow({
  page,
  indent,
  root,
  folders,
  projectNameOf,
}: {
  page: AppPageSummary;
  indent: boolean;
  root: boolean;
  folders: FolderTree;
  projectNameOf: (id?: string) => string | undefined;
}) {
  return (
    <li className="relative" data-app-page-row={page._id}>
      <Link
        to={appPageUrl(page)}
        onFocus={() => void import('@/appPages/AppPageRoute')}
        className={cn(
          'doc-library-row flex items-start gap-3 py-3 pr-2 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring',
          indent ? 'pl-9' : 'pl-2',
        )}
      >
        <span className="mt-0.5 flex w-6 shrink-0 justify-center text-lg leading-none" aria-hidden>
          {page.icon ?? <AppWindow className="size-5 text-muted-foreground" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="doc-library-title block truncate text-base font-medium">{page.title}</span>
          <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Badge tone="neutral" variant="outline">
              App page
            </Badge>
            {page.pinned && (
              <span className="inline-flex items-center gap-1">
                <Pin className="size-3" aria-hidden />
                Pinned
              </span>
            )}
          </span>
          {!root && <PlaceLine projectName={projectNameOf(page.projectId)} folders={folders} folderId={page.folderId} />}
        </span>
        {page.updatedAt !== undefined && (
          <span className="hidden shrink-0 pt-0.5 text-xs text-muted-foreground sm:inline">
            {formatDistanceToNowStrict(page.updatedAt, { addSuffix: true })}
          </span>
        )}
      </Link>
    </li>
  );
}
