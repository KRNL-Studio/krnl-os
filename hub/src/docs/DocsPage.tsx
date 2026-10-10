import { useDeferredValue, useEffect, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { prefetchDocs } from '@/lib/prefetch';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronDown, FileText, Plus, SlidersHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Input } from '@/components/ui/input';
import { statuses, templates, type DocType } from '@/knowledge/templates';
import { documentUrl, type KnowledgeHit, type KnowledgePage } from '@/knowledge/document';
import { ImportDocument } from '@/knowledge/ImportDocument';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/shell/PageHeader';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useCan, useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { FolderChip, FolderFilter, FolderPicker } from '@/folders/FolderUI';
import { dragProps, useFileItem, useFolders, type FolderTree } from '@/folders/model';

type LibraryDocument = Doc<'docs'> & { effectiveFolderId?: Id<'folders'>; excerpt?: string };
type Status = NonNullable<Doc<'docs'>['status']>;

export function DocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  return <DocsLibrary key={`${w.workspace._id}:${projectId ?? ''}`} projectId={projectId} />;
}

function DocsLibrary({ projectId }: { projectId?: string }) {
  const w = useWorkspace();
  const entry = useProject(projectId);
  const canEdit = useCan('docs', 'edit', projectId);
  const [search, setSearch] = useState('');
  const q = useDeferredValue(search.trim());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [typeFilter, setTypeFilter] = useState<DocType | ''>('');
  const [statusFilter, setStatusFilter] = useState<Status | ''>('');
  const [archived, setArchived] = useState(false);
  const [folder, setFolder] = useState('all');
  const [creating, setCreating] = useState(false);
  const backend = useConvex();
  const databases = useQuery(api.databases.list, { workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> | undefined });
  const createDatabase = useMutation(api.databases.create);
  const importDocument = useAction(api.knowledge.importDocument);
  const navigate = useNavigate();
  const tree = useFolders(projectId);
  useEffect(prefetchDocs, []);
  const selectedFolder = folder !== 'all' && folder !== 'none' ? (folder as Id<'folders'>) : undefined;
  const newDoc = async (template: DocType = 'note') => {
    setCreating(true);
    try {
      const id = crypto.randomUUID();
      const result = await importDocument({
        workspaceId: w.workspace._id,
        projectId: projectId as Id<'projects'> | undefined,
        folderId: selectedFolder,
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
      const id = await createDatabase({ workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> | undefined, folderId: selectedFolder, name: 'Untitled database' });
      navigate(`/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/databases/${id}${fromSheet ? '?import=sheet' : ''}`);
    } catch (e) { toast.error(errorText(e)); }
    finally { setCreating(false); }
  };

  return (
    <>
      <PageHeader
        crumbs={
          entry ? (
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />
              {entry.project.name}
            </span>
          ) : undefined
        }
        title="Knowledge"
      >
        {canEdit && (
          <>
            <ImportDocument
              workspaceId={w.workspace._id}
              projectId={projectId as Id<'projects'> | undefined}
              folderId={selectedFolder}
              disabled={creating}
              compact
            />
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" disabled={creating} aria-label="New document" />}>
                <Plus />
                <span>{creating ? 'Creating…' : 'New'}</span>
                <ChevronDown />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuItem onClick={() => void newDatabase()}>Database</DropdownMenuItem>
                <DropdownMenuItem onClick={() => void newDatabase(true)}>New database from a Google Sheet</DropdownMenuItem>
                {Object.entries(templates).map(([value, item]) => (
                  <DropdownMenuItem key={value} onClick={() => void newDoc(value as DocType)}>
                    {item.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-4xl px-4 py-5 sm:px-6">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Input
            aria-label="Search workspace knowledge"
            placeholder="Search workspace knowledge"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-w-0 basis-56 flex-1"
          />
          {projectId && <FolderFilter tree={tree} value={folder} onChange={setFolder} />}
          {!q && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setFiltersOpen((value) => !value)}
              aria-expanded={filtersOpen}
              aria-controls="document-filters"
            >
              <SlidersHorizontal />
              Filters
              {(!!typeFilter || !!statusFilter || archived) &&
                ` (${Number(!!typeFilter) + Number(!!statusFilter) + Number(archived)})`}
            </Button>
          )}
        </div>
        {q ? (
          <SearchResults key={`${w.workspace._id}:${projectId ?? ''}:${q}`} workspaceId={w.workspace._id} projectId={projectId as Id<'projects'> | undefined} q={q} />
        ) : (
          <>
            {!archived && !typeFilter && !statusFilter && databases?.filter((d) => folder === 'all' || (folder === 'none' ? !d.folderId : d.folderId === selectedFolder)).map((d) => <Link key={d._id} to={`/w/${d.workspaceId}${d.projectId ? `/p/${d.projectId}` : ''}/databases/${d._id}`} onMouseEnter={() => { void import('@/databases/DatabasePage'); backend.prefetch(api.databases.open, { databaseId: d._id }); }} onFocus={() => backend.prefetch(api.databases.open, { databaseId: d._id })} className="flex items-center gap-3 border-b px-2 py-3 hover:bg-muted/50"><span className="text-lg" aria-hidden>{d.icon ?? '▦'}</span><span className="min-w-0 flex-1"><span className="block truncate font-medium">{d.name}</span><span className="text-xs text-muted-foreground">Database · {d.rowCount.toLocaleString('en-IN')} rows</span></span></Link>)}
            {filtersOpen && (
              <div id="document-filters" className="mb-4 flex flex-wrap items-center gap-3 border-b pb-4">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  Type
                  <select
                    aria-label="Type"
                    value={typeFilter}
                    onChange={(event) => setTypeFilter(event.target.value as DocType | '')}
                    className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
                  >
                    <option value="">All types</option>
                    {Object.entries(templates).map(([value, item]) => (
                      <option key={value} value={value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  Status
                  <select
                    aria-label="Status"
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value as Status | '')}
                    className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
                  >
                    <option value="">All statuses</option>
                    {statuses.map((value) => (
                      <option key={value} value={value}>
                        {value.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase())}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={archived} onChange={(event) => setArchived(event.target.checked)} />
                  Show archived
                </label>
              </div>
            )}
            <LibraryResults
              key={`${w.workspace._id}:${projectId ?? ''}:${folder}:${typeFilter}:${statusFilter}:${archived}`}
              workspaceId={w.workspace._id}
              projectId={projectId as Id<'projects'> | undefined}
              tree={tree}
              folder={folder}
              docType={typeFilter || undefined}
              status={statusFilter || undefined}
              archived={archived}
              canEdit={canEdit}
              creating={creating}
              newDoc={newDoc}
            />
          </>
        )}
      </div>
    </>
  );
}

function Empty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="py-12">
      <h2 className="text-base font-medium">{title}</h2>
      {children && <p className="mt-2 max-w-sm text-sm text-muted-foreground">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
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

function SearchResults({ workspaceId, projectId, q }: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'>; q: string }) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const page = useQuery(api.knowledge.search, { workspaceId, q, ...(projectId ? { projectId } : { workspace: true }), paginationOpts: { numItems: 40, cursor } }) as
    KnowledgePage<KnowledgeHit> | undefined;
  return (
    <>
      <div aria-live="polite" aria-busy={!page}>
        {!page ? (
          <p className="text-sm text-muted-foreground">Searching…</p>
        ) : !page.page.length ? (
          <Empty title={page.isDone && !previous.length ? 'No results' : 'No results on this page'}>
            {page.isDone
              ? 'Try another phrase or return to an earlier page.'
              : 'Continue to the next page to search more workspace content.'}
          </Empty>
        ) : (
          <ul className="divide-y border-y">
            {page.page.map((hit) => (
              <li key={`${hit.type}:${hit.id}`}>
                <Link
                  to={hit.url}
                  className="block px-2 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="text-xs capitalize text-muted-foreground">
                    {hit.type === 'doc' ? 'Document' : hit.type}
                  </span>
                  <span className="block break-words font-medium">{hit.title}</span>
                  <span className="line-clamp-2 break-words text-sm text-muted-foreground">{hit.snippet}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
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

function LibraryResults({
  workspaceId,
  projectId,
  tree,
  folder,
  docType,
  status,
  archived,
  canEdit,
  creating,
  newDoc,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  tree: FolderTree;
  folder: string;
  docType?: DocType;
  status?: Status;
  archived: boolean;
  canEdit: boolean;
  creating: boolean;
  newDoc: () => Promise<void>;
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
    ...(folder === 'none'
      ? { folderId: null }
      : folder !== 'all'
        ? { folderIds: [...tree.within(folder as Id<'folders'>)] as Id<'folders'>[] }
        : {}),
    paginationOpts: { numItems: 40, cursor },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const docs = page?.page ?? [];
  const ids = new Set(docs.map((doc) => doc._id));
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
    return (
      <li key={doc._id} className="relative">
        <Link
          to={documentUrl(doc)}
          {...dragProps({ kind: 'doc', id: doc._id, projectId: projectId ?? '' }, canFile)}
          className="doc-library-row flex items-start gap-3 px-2 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="mt-0.5 flex w-6 shrink-0 justify-center text-lg leading-none" aria-hidden>
            {doc.icon ?? <FileText className="size-5 text-muted-foreground" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="doc-library-title block truncate font-medium">{doc.title}</span>
            {(doc.excerpt || doc.markdown) && (
              <span className="doc-library-excerpt mt-0.5 line-clamp-1 block text-sm text-muted-foreground">
                {doc.excerpt ?? doc.markdown.replace(/[#>*_`]/g, '').slice(0, 160)}
              </span>
            )}
            <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>{templates[doc.docType ?? 'note'].label}</span>
              <span className="capitalize">
                {doc.archived ? 'Archived' : (doc.status ?? 'draft').replace(/_/g, ' ')}
              </span>
              {doc.reviewDueAt !== undefined && doc.reviewDueAt < now && (
                <span className="text-amber-700 dark:text-amber-400">Review due</span>
              )}
              {doc.parentId && !ids.has(doc.parentId) && <span>Child page</span>}
            </span>
            {!doc.parentId && folder === 'all' && (
              <FolderChip tree={tree} folderId={folderId} className="mt-1 max-w-full" />
            )}
            <span className="mt-1 block truncate text-xs text-muted-foreground sm:hidden">
              {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
            </span>
          </span>
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
          </span>
          {canFile && <span className="w-7 shrink-0" aria-hidden />}
        </Link>
        {canFile && (
          <FolderPicker
            compact
            projectId={projectId}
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
  return (
    <>
      <div aria-live="polite" aria-busy={!page}>
        {!page ? (
          <p className="text-sm text-muted-foreground">Loading documents…</p>
        ) : !docs.length ? (
          <Empty
            title={
              !page.isDone || previous.length
                ? 'No documents on this page'
                : docType || status || folder !== 'all'
                  ? 'No documents match these filters'
                  : archived
                    ? 'No archived documents'
                    : 'No documents yet'
            }
            action={
              canEdit &&
              !archived &&
              !docType &&
              !status &&
              folder === 'all' &&
              page.isDone &&
              !previous.length && (
                <Button disabled={creating} onClick={() => void newDoc()}>
                  <Plus />
                  New document
                </Button>
              )
            }
          >
            {!page.isDone
              ? 'Continue to the next page to check more documents.'
              : 'Create a document or import a Markdown or JSON file.'}
          </Empty>
        ) : (
          <ul className="divide-y divide-border/70 border-y">
            {(roots.length ? roots : docs).map((doc) => renderDoc(doc))}
          </ul>
        )}
      </div>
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
