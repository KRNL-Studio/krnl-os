import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { uploadDocumentAttachment } from '@/knowledge/attachments';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/Hint';
import { Empty } from '@/components/ui/empty';
import { PageSkeleton, Skeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/ui/segmented';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { NotFound } from '@/shell/NotFound';
import { errorCode } from '@/shell/PanelBoundary';
import { isIdOf } from '@/lib/ids';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';
import type { Crumb } from '@/components/ui/breadcrumb';
import { useIsMobile } from '@/hooks/use-mobile';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  CalendarDays,
  Check,
  FormInput,
  GanttChart,
  Kanban,
  Lock,
  LayoutGrid,
  LayoutList,
  Plus,
  Table2,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { errorText } from '@/lib/errors';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
import { ViewSkeleton } from './ViewSkeleton';
import { ViewControls } from './ViewControls';
import { OptionSelect } from '@/components/OptionSelect';
import { cellMembers, emptyStateReplacesView } from './presentation';
import { sanitizeFilter } from './filterRules';
import { PropertyEditor } from './PropertyEditor';
import { ImportExport } from './ImportExport';
import { TemplateChoices, TemplateMenu, type TemplateActions } from './Templates';
import { Forms, WatchDatabase } from './Forms';
import { TableGrid, type HiddenRows } from './TableGrid';
import { OtherViews } from './Views';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { bulkBatches, type BulkEdit } from './bulk';
import { requestForView } from '../../shared/databaseViewRequest';
import { useRows, type RowSource } from './useRows';
import { useLastDatabaseChange } from './lastChange';
import {
  groupId,
  localDay,
  viewerZone,
  stableSerialize,
  type DatabaseRow,
  type Values,
  computedViewProperties,
  type ViewConfig,
  type ViewRequest,
  type ViewResult,
  type ViewType,
  DATABASE_NAME_MAX,
} from '../../shared/databases';
import './databases.css';
import { useSelectedTabInView } from './tabsInView';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';

const RowContent = lazy(() => import('./RowPage').then((m) => ({ default: m.RowContent })));

export type DatabaseData = {
  database: Doc<'databases'>;
  views: Doc<'databaseViews'>[];
  memberId?: string;
  canEdit: boolean;
  canComment: boolean;
  initial?: ViewResult;
  request: ViewRequest;
};

type FormAction = 'properties' | 'new-property' | 'forms' | 'import' | 'sheet' | 'export' | null;

/** Personal changes to a shared view live here, per viewer, until they are saved for everyone. */
const draftKey = (memberId: string | undefined, databaseId: string, viewId: string) =>
  `atlas:view-draft:${memberId ?? 'anon'}:${databaseId}:${viewId}`;

function readDraft(key: string): ViewConfig | undefined {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as { value?: ViewConfig }) : undefined;
    return parsed?.value && typeof parsed.value === 'object' ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

function writeDraft(key: string, value: ViewConfig | undefined) {
  try {
    if (value) localStorage.setItem(key, JSON.stringify({ value }));
    else localStorage.removeItem(key);
  } catch {
    /* Private windows can refuse storage; the draft still works for this page view. */
  }
}

export function DatabasePage() {
  const { databaseId } = useParams();
  const id = databaseId as Id<'databases'>;
  const navigate = useNavigate();
  // Deleting it for good from here (KOB-35). The database stops showing as the delete is sent, so none of its
  // queries fails once it has gone, and comes back only if the delete fails.
  const [deleting, setDeleting] = useState<{ leaveTo: string; going: boolean } | null>(null);
  // A cut-off link, or the id of something else, is Not found with no call.
  if (!isIdOf(databaseId, 'databases')) return <MissingDatabase />;
  return (
    <>
      {deleting?.going ? (
        <PageHeader trail={[{ label: 'Knowledge', to: deleting.leaveTo }]} />
      ) : (
        <Database key={databaseId} databaseId={id} onDelete={(leaveTo) => setDeleting({ leaveTo, going: false })} />
      )}
      {deleting && (
        <DeleteForeverDialog
          target={{ kind: 'database', id }}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting((d) => (d?.going ? d : null));
          }}
          onDeleting={(going) => setDeleting((d) => d && { ...d, going })}
          onDeleted={() => navigate(deleting.leaveTo)}
        />
      )}
    </>
  );
}

const viewTypes: { type: ViewType | 'form'; label: string; hint: string; icon: LucideIcon }[] = [
  { type: 'table', label: 'Table', hint: 'Rows and properties', icon: Table2 },
  { type: 'board', label: 'Board', hint: 'Cards in columns', icon: Kanban },
  { type: 'list', label: 'List', hint: 'Compact rows', icon: LayoutList },
  { type: 'gallery', label: 'Gallery', hint: 'Cards with covers', icon: LayoutGrid },
  { type: 'calendar', label: 'Calendar', hint: 'Items by date', icon: CalendarDays },
  { type: 'timeline', label: 'Timeline', hint: 'Date ranges', icon: GanttChart },
  { type: 'form', label: 'Form', hint: 'Public intake form', icon: FormInput },
];

/** The page while the database loads: the real header, then the title, the tabs and the table in their places. */
function DatabaseLoading() {
  const { projectId } = useParams();
  const w = useWorkspace();
  return (
    <div className="db-page">
      <PageHeader trail={[...(projectId ? [homeCrumb(w, projectId)] : []), { label: 'Knowledge' }]} />
      <div className="db-page-body">
        <div className="db-title-row" aria-hidden>
          <Skeleton className="size-5" />
          <Skeleton className="h-4 w-48" />
        </div>
        <div className="db-viewbar" aria-hidden>
          <div className="db-viewbar-lead">
            <Skeleton className="h-2.5 w-12" />
          </div>
          {/* The tools' place, so on a phone the bar is its two rows tall before the page loads too. */}
          <div className="db-tools" />
        </div>
        <ViewSkeleton className="mt-2" />
      </div>
    </div>
  );
}

/**
 * The database, or null when there is none to open. Both backends answer a database that was deleted, or never
 * was, with a not_found error: that is the Not found page (spec 3.18), as for issues, docs and boards, and not a
 * failure. Any other error still reaches the page's boundary. useQuery calls all its hooks before it throws, so
 * catching its error keeps the hooks in the same order on every render.
 */
function useOpenDatabase(databaseId: Id<'databases'>) {
  try {
    return useQuery(api.databases.open, { databaseId }) as DatabaseData | undefined;
  } catch (error) {
    if (errorCode(error) === 'not_found') return null;
    throw error;
  }
}

/** Not found under the Knowledge trail it would have had. */
function MissingDatabase() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const knowledge = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/docs`;
  return (
    <div className="flex min-h-(--shell-h) flex-col">
      <NotFound
        kind="record"
        noun="database"
        parent={[...(projectId ? [homeCrumb(w, projectId)] : []), { label: 'Knowledge', to: knowledge }]}
        back={{ label: 'Go to Knowledge', href: knowledge }}
      />
    </div>
  );
}

function Database({ databaseId, onDelete }: { databaseId: Id<'databases'>; onDelete: (leaveTo: string) => void }) {
  const data = useOpenDatabase(databaseId);
  const [viewId, setViewId] = useState<string>();
  const [addingView, setAddingView] = useState(false);
  const [viewName, setViewName] = useState('');
  const [viewActions, setViewActions] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [action, setAction] = useState<FormAction>(null);
  const controls = useRef<HTMLDivElement>(null);
  const deleteView = useMutation(api.databases.deleteView);
  const [visibility, setVisibility] = useState<'shared' | 'personal'>('shared');
  const [newType, setNewType] = useState<ViewType | 'form'>('table');
  const saveView = useMutation(api.databases.saveView);
  const w = useWorkspace();
  const tabStrip = useSelectedTabInView<HTMLDivElement>(viewId ?? data?.views[0]?._id);
  if (data === null) return <MissingDatabase />;
  if (!data) return <DatabaseLoading />;
  const { database, views, canEdit } = data;
  const view = views.find((v) => v._id === viewId) ?? views[0];
  const createView = async (type: ViewType, name: string) => {
    const id = await saveView({
      databaseId,
      name: name || type[0].toUpperCase() + type.slice(1),
      type,
      visibility,
      config:
        type === 'board'
          ? {
              groupBy: database.properties.find((p) => ['status', 'select', 'person'].includes(p.type))?.id,
            }
          : {},
    });
    setViewId(id);
    setViewName('');
    setAddingView(false);
  };
  const tabs = (
    <>
      <Tabs value={view?._id ?? ''} onValueChange={(next) => setViewId(String(next))} className="min-w-0">
        <TabsList
          ref={tabStrip}
          variant="line"
          aria-label="Database views"
          className="max-w-full justify-start overflow-x-auto [scrollbar-width:none] group-data-horizontal/tabs:h-full"
        >
          {views.map((v) => (
            <TabsTrigger
              key={v._id}
              value={v._id}
              // The active tab's underline sits on the bar's hairline (spec 3.7), inside the strip that scrolls.
              className="flex-none group-data-horizontal/tabs:after:bottom-0"
            >
              {v.visibility === 'personal' && <Lock aria-label="Personal view" />}
              {v.name}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <Popover
        open={addingView}
        onOpenChange={(open) => {
          setAddingView(open);
          if (open) {
            setNewType('table');
            setViewName('');
            setVisibility(canEdit ? 'shared' : 'personal');
          }
        }}
      >
        <Hint label="Add view">
          <PopoverTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Add view" />}>
            <Plus />
          </PopoverTrigger>
        </Hint>
        <PopoverContent align="start" className="db-panel w-80 gap-0 p-0">
          {/* The choices scroll and Create stays in sight, however short the window. */}
          <div className="db-panel-body min-h-0 overflow-y-auto">
            <div role="group" aria-label="Layout" className="flex flex-col">
              {viewTypes.map((tile) => (
                <Button
                  key={tile.type}
                  variant="ghost"
                  aria-pressed={newType === tile.type}
                  className="db-layout-choice"
                  onClick={() => setNewType(tile.type)}
                >
                  <tile.icon aria-hidden />
                  <span className="text-foreground">{tile.label}</span>
                  <span className="text-xs font-normal text-subtle-foreground">{tile.hint}</span>
                  {newType === tile.type && <Check aria-hidden className="ml-auto text-foreground" />}
                </Button>
              ))}
            </div>
            {newType !== 'form' && (
              <>
                <Input
                  aria-label="View name"
                  placeholder={viewTypes.find((t) => t.type === newType)?.label ?? 'View'}
                  value={viewName}
                  onChange={(e) => setViewName(e.target.value)}
                />
                {canEdit && (
                  <SegmentedControl
                    aria-label="Who sees it"
                    block
                    value={visibility}
                    onValueChange={setVisibility}
                    items={[
                      { value: 'shared', label: 'Everyone' },
                      { value: 'personal', label: 'Only me' },
                    ]}
                  />
                )}
              </>
            )}
          </div>
          <div className="db-panel-foot justify-end">
            <Button variant="ghost" size="sm" onClick={() => setAddingView(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                if (newType === 'form') {
                  setAddingView(false);
                  setAction('forms');
                  return;
                }
                void createView(newType, viewName).catch((e) => toast.error(errorText(e)));
              }}
            >
              Create
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
  return (
    // A table, gallery or list fills the work panel instead of scrolling with it (databases.css).
    <div className="db-page" data-fill={view && ['table', 'gallery', 'list'].includes(view.type) ? '' : undefined}>
      <PageHeader trail={databaseTrail(w, database)} />
      <div ref={controls} className="db-page-body">
        <div className="db-title-row">
          <span className="db-title-icon" aria-hidden>
            {database.icon ?? <Table2 />}
          </span>
          <DatabaseName databaseId={databaseId} name={database.name} readOnly={!canEdit} />
        </div>
        {database.description && <p className="db-description">{database.description}</p>}
        {view && (
          <DatabaseView
            key={view._id}
            data={data}
            view={view}
            tabs={tabs}
            action={action}
            setAction={setAction}
            onDelete={() =>
              onDelete(
                `/w/${data.database.workspaceId}${data.database.projectId ? `/p/${data.database.projectId}` : ''}/docs`,
              )
            }
            onViewActions={
              canEdit || view.visibility === 'personal'
                ? () => {
                    setViewName(view.name);
                    setVisibility(view.visibility ?? 'shared');
                    setViewActions(true);
                  }
                : undefined
            }
          />
        )}
      </div>
      <Sheet open={viewActions} onOpenChange={setViewActions}>
        <SheetContent
          finalFocus={() =>
            controls.current?.querySelector<HTMLButtonElement>('[aria-label="Database actions"]') ?? null
          }
        >
          <SheetHeader>
            <SheetTitle>Manage view</SheetTitle>
            <SheetDescription>
              {view?.visibility === 'personal'
                ? 'Only you see this view.'
                : 'Everyone who can see this database sees it.'}
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-6 p-5">
            <div className="space-y-2">
              <p className="type-label">Name</p>
              <div className="flex gap-2">
                <Input aria-label="Rename view" value={viewName} onChange={(e) => setViewName(e.target.value)} />
                <Button
                  variant="primary"
                  onClick={async () => {
                    try {
                      await saveView({
                        databaseId,
                        viewId: view._id,
                        name: viewName,
                        type: view.type,
                        config: view.config,
                      });
                      setViewActions(false);
                    } catch (e) {
                      toast.error(errorText(e));
                    }
                  }}
                >
                  Rename
                </Button>
              </div>
            </div>
            {(canEdit || view.visibility === 'personal') && (
              <div className="space-y-2">
                <p className="type-label">Duplicate as</p>
                <div className="flex flex-wrap items-center gap-2">
                  <OptionSelect
                    aria-label="Duplicate view visibility"
                    className="w-36"
                    value={visibility}
                    onChange={(value) => setVisibility(value as typeof visibility)}
                    options={[
                      ...(canEdit ? [{ value: 'shared', label: 'Everyone' }] : []),
                      { value: 'personal', label: 'Only me' },
                    ]}
                  />
                  <Button
                    variant="secondary"
                    onClick={async () => {
                      try {
                        const id = await saveView({
                          databaseId,
                          name: view.name,
                          type: view.type,
                          config: view.config,
                          visibility,
                        });
                        setViewId(id);
                        setViewActions(false);
                      } catch (e) {
                        toast.error(errorText(e));
                      }
                    }}
                  >
                    Duplicate view
                  </Button>
                </div>
              </div>
            )}
            <div className="border-t border-border pt-4">
              <Button
                variant="ghost"
                className="text-danger-fg hover:text-danger-fg"
                disabled={view.visibility !== 'personal' && views.filter((v) => v.visibility !== 'personal').length < 2}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 />
                Delete view
              </Button>
            </div>
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete “${view?.name ?? 'view'}”?`}
        description={
          view?.visibility === 'personal'
            ? 'This personal view is deleted for you. Rows are not affected.'
            : 'This view is removed for everyone who can see this database. Rows are not affected.'
        }
        confirmLabel="Delete view"
        destructive
        onConfirm={async () => {
          await deleteView({ databaseId, viewId: view._id });
          setViewId(undefined);
          setViewActions(false);
        }}
      />
    </div>
  );
}

/**
 * The trail to a database, as a document's reads: Project / Knowledge / Folder / Database in a project, and
 * Knowledge / Folder / Database in the workspace (spec 4.4: a workspace trail starts with the page).
 */
function databaseTrail(w: WorkspaceData, database: Doc<'databases'>): Crumb[] {
  const knowledge = `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}/docs`;
  const folder = database.folderId ? w.folders.find((f) => f._id === database.folderId) : undefined;
  return [
    ...(database.projectId ? [homeCrumb(w, database.projectId)] : []),
    { label: 'Knowledge', to: knowledge },
    ...(folder ? [{ label: folder.name, to: knowledge }] : []),
    { label: database.name },
  ];
}

/** The database name, as the page's 20/600 title. A live update does not replace a name the user is typing. */
function DatabaseName({
  databaseId,
  name,
  readOnly,
}: {
  databaseId: Id<'databases'>;
  name: string;
  readOnly: boolean;
}) {
  const rename = useMutation(api.databases.update);
  const [draft, setDraft] = useState(name);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(name);
  }, [name]);
  return (
    <Input
      aria-label="Database name"
      className="db-title"
      value={draft}
      maxLength={DATABASE_NAME_MAX}
      readOnly={readOnly}
      onFocus={() => {
        editing.current = true;
      }}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !composing(e)) e.currentTarget.blur();
      }}
      onBlur={() => {
        editing.current = false;
        const next = draft.trim();
        if (!next || next === name) {
          setDraft(name);
          return;
        }
        rename({ databaseId, name: next }).catch((e) => {
          setDraft(name);
          toast.error(errorText(e));
        });
      }}
    />
  );
}

/** Reports the number of matching rows to the toolbar, which sits outside the rows. */
function MatchCount({ total, onCount }: { total?: number; onCount: (count: number | undefined) => void }) {
  useEffect(() => {
    onCount(total);
  }, [total, onCount]);
  return null;
}

export function DatabaseView({
  data,
  view,
  onConfig,
  embedded = false,
  settingsEditable,
  initialSource,
  onViewActions,
  onDelete,
  action: controlledAction,
  setAction: setControlledAction,
  tabs,
}: {
  /** The start of the view bar: the page's view tabs, or a linked view's name and tabs. */
  tabs?: ReactNode;
  onViewActions?: () => void;
  /** Offers Delete forever, on the database's own page. */
  onDelete?: () => void;
  data: DatabaseData;
  view: Doc<'databaseViews'>;
  onConfig?: (config: ViewConfig) => void;
  embedded?: boolean;
  settingsEditable?: boolean;
  initialSource?: RowSource;
  action?: FormAction;
  setAction?: (action: FormAction) => void;
}) {
  // Three kinds of view. Embedded blocks keep their settings in the document. A personal view saves
  // at once. A shared view is personal until the viewer saves it for everyone.
  const mode = onConfig ? 'embedded' : view.visibility === 'personal' ? 'personal' : 'shared';
  const sessionOnly = mode === 'shared' && !data.canEdit;
  const storeKey = draftKey(data.memberId, data.database._id, view._id);
  const [draft, setDraft] = useState<ViewConfig | undefined>(() =>
    mode === 'shared' ? readDraft(storeKey) : undefined,
  );
  useEffect(() => {
    if (mode === 'shared') writeDraft(storeKey, draft);
  }, [mode, storeKey, draft]);
  const config: ViewConfig = (mode === 'shared' && draft) || view.config;
  const [search, setSearch] = useState('');
  const toolbar = useRef<HTMLDivElement>(null);
  const propertyOpener = useRef<'Database actions'>('Database actions');
  const returnFocus = () =>
    toolbar.current?.querySelector<HTMLButtonElement>('[aria-label="Database actions"]') ?? null;
  const [localAction, setLocalAction] = useState<FormAction>(null);
  const action = controlledAction !== undefined ? controlledAction : localAction;
  const setAction = setControlledAction ?? setLocalAction;
  const [anchor, setAnchor] = useState(() => localDay());
  // The side peek keeps the row's id, so its prev/next can step to another row in place.
  const [peekId, setPeekId] = useState<Id<'databaseRows'> | null>(null);
  const [matched, setMatched] = useState<number>();
  const rowQueue = useRef(new Map<string, Promise<{ batchId: string }>>());
  const [confirmSave, setConfirmSave] = useState(false);
  const { getAccessToken } = useAuth();
  const ensurePage = useMutation(api.databases.ensurePage);
  const appendFiles = useMutation(api.databases.appendFiles);
  const save = useMutation(api.databases.saveView);
  const prepare = useMutation(api.databases.prepareView);
  const add = useMutation(api.databases.rowsAdd);
  const backend = useConvex();
  const undo = useMutation(api.databases.undo);
  const databaseId = data.database._id;
  const w = useWorkspace();
  const { batch: lastBatch, remember: setLastBatch, forget } = useLastDatabaseChange(databaseId, w.me._id);
  const membersData = useQuery(api.members.list, { workspaceId: data.database.workspaceId });
  const archivedNames = useQuery(api.agents.archivedNames, { workspaceId: data.database.workspaceId });
  // Archived agents and forms still name the cells they are in, but no picker offers them (Cell.tsx, BulkActions.tsx).
  const members = [
    ...cellMembers(membersData),
    // Only agents are archived.
    ...(archivedNames ?? []).map((a) => ({ ...a, agent: true, archived: true })),
  ];
  const duplicateRows = useMutation(api.databaseRowCopies.duplicate);
  const update = useMutation(api.databases.rowsUpdate).withOptimisticUpdate((store, args) => {
    for (const query of store.getAllQueries(api.databases.view)) {
      if (query.args.databaseId !== args.databaseId || !query.value) continue;
      const page = query.value;
      store.setQuery(api.databases.view, query.args, {
        ...page,
        rows: page.rows.map((r) => {
          const edit = args.edits.find((e) => e.rowId === r._id);
          return edit
            ? {
                ...r,
                values: { ...r.values, ...edit.values },
                ...(edit.order !== undefined ? { order: edit.order } : {}),
              }
            : r;
        }),
      });
    }
  });
  const saved = view.config;
  const allIds = data.database.properties.map((p) => p.id);
  const removedBySave = (next: ViewConfig) =>
    (saved.visibleProperties ?? allIds).filter((id: string) => !(next.visibleProperties ?? allIds).includes(id));
  // Saving makes the draft the shared view. The draft is cleared only if it is still the same draft
  // that was saved, so a change made while the save was in flight is kept.
  const saveForEveryone = async () => {
    if (!draft) return;
    const sent = draft;
    await save({ databaseId, viewId: view._id, name: view.name, type: view.type, config: sent });
    setDraft((current) => (current === sent ? undefined : current));
  };
  const change = (next: ViewConfig) => {
    const apply = () => {
      if (mode === 'embedded') {
        onConfig?.(next);
        return;
      }
      if (mode === 'personal') {
        void save({ databaseId, viewId: view._id, name: view.name, type: view.type, config: next }).catch((e) =>
          toast.error(errorText(e)),
        );
        return;
      }
      setDraft(next);
    };
    const missing = computedViewProperties(data.database.properties, next).some(
      (id) => !data.database.storedComputed?.includes(id),
    );
    // A personal view's save prepares its own computed columns. Other views prepare first, then apply.
    if (missing && mode !== 'personal') {
      void prepare({ databaseId, request: next })
        .then(apply)
        .catch((e) => toast.error(errorText(e)));
    } else apply();
  };
  // Edits to one row are sent one after another, so an older edit cannot commit after a newer one (DB-4).
  // Edits to other rows, and the first edit to a row, are sent at once.
  const edit = (row: DatabaseRow, values: Values, order?: number) => {
    const send = () => update({ databaseId, edits: [{ rowId: row._id as Id<'databaseRows'>, values, order }] });
    const previous = rowQueue.current.get(row._id);
    const run = previous ? previous.then(send, send) : send();
    rowQueue.current.set(row._id, run);
    const clear = () => {
      if (rowQueue.current.get(row._id) === run) rowQueue.current.delete(row._id);
    };
    run.then(clear, clear);
    void run.then(
      (r) => {
        if (r.changed) setLastBatch(r.batchId);
      },
      (e) => toast.error(errorText(e)),
    );
  };
  // The server appends to the property's current list, so uploads that finish together keep each other (DB-5).
  const upload = (row: DatabaseRow, property: import('../../shared/databases').Property, files: File[]) => {
    void (async () => {
      const pageId = await ensurePage({ databaseId, rowId: row._id as Id<'databaseRows'> });
      const attachments = await Promise.all(
        files.map((file) => uploadDocumentAttachment(pageId, file, getAccessToken)),
      );
      const saved = await appendFiles({
        databaseId,
        rowId: row._id as Id<'databaseRows'>,
        propertyId: property.id,
        storageIds: attachments.map((a) => a.storageId),
      });
      setLastBatch(saved.batchId);
    })().catch((e) => toast.error(errorText(e)));
  };
  const sanitized = sanitizeFilter(config.filters, data.database.properties);
  const request = useMemo(
    () => requestForView(data.database.properties, view.type, { ...config, filters: sanitized }, anchor, search),
    [data.database.properties, view.type, config, sanitized, anchor, search],
  );
  const missingComputed = computedViewProperties(data.database.properties, request)
    .filter((id) => !data.database.storedComputed?.includes(id))
    .sort()
    .join(',');
  const [preparationError, setPreparationError] = useState('');
  useEffect(() => {
    if (!missingComputed) return;
    let cancelled = false;
    void prepare({ databaseId, request }).then(
      () => {
        if (!cancelled) setPreparationError('');
      },
      (e) => {
        if (!cancelled) setPreparationError(errorText(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [databaseId, missingComputed, prepare, request]);
  const computedReady = !missingComputed;
  const initial =
    view._id === data.views[0]._id && !search && stableSerialize(request) === stableSerialize(data.request)
      ? data.initial
      : undefined;
  const visible = (config.visibleProperties ?? allIds)
    .map((id) => data.database.properties.find((p) => p.id === id))
    .filter((p) => !!p);
  const paste = async (
    rows: DatabaseRow[],
    start: number,
    values: Values[],
    nextCursor: string | null,
    hidden: HiddenRows,
  ) => {
    const batchId = crypto.randomUUID();
    let changed = false;
    const seen = new Set(rows.map((r) => r._id));
    // A hidden row is one inside a collapsed group or subtree. Context-only ancestors are never written.
    const writable = (row: DatabaseRow) =>
      !row.contextOnly &&
      !hidden.groups.has(groupId(row.values[config.groupBy ?? ''])) &&
      !(row.ancestors ?? []).some((id) => hidden.items.has(id));
    const targets = rows.slice(start).filter(writable);
    try {
      for (let i = 0; i < values.length; i += 500) {
        const chunk = values.slice(i, i + 500);
        const available = targets;
        while (available.length < chunk.length && nextCursor) {
          const page: ViewResult = await backend.query(api.databases.view, {
            databaseId,
            request: { ...request, today: localDay(), timeZone: viewerZone(), cursor: nextCursor, limit: 500 },
          });
          nextCursor = page.cursor;
          available.push(...page.rows.filter((r) => !seen.has(r._id) && writable(r)));
          for (const row of page.rows) seen.add(row._id);
        }
        const selectedRows = available.splice(0, chunk.length);
        const edits = selectedRows.map((row, j) => ({ rowId: row._id as Id<'databaseRows'>, values: chunk[j] }));
        if (edits.length) {
          const result = await update({ databaseId, edits, batchId });
          changed ||= result.changed;
        }
        const fresh = chunk.slice(selectedRows.length);
        if (fresh.length) {
          await add({ databaseId, rows: fresh, batchId });
          changed = true;
        }
      }
      if (changed) setLastBatch(batchId);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const undoBatch = async (batchId: string) => {
    let cursor: string | undefined;
    const undoId = crypto.randomUUID();
    let conflicts = 0;
    do {
      const result = await undo({ databaseId, batchId, undoId, cursor });
      cursor = result.cursor ?? undefined;
      conflicts += result.conflicts;
    } while (cursor);
    forget(batchId);
    toast.success(conflicts ? `Undone. ${conflicts} later changes kept.` : 'Undone');
  };
  // Bulk actions on checked rows: one batch, so Undo reverts the whole action.
  const bulkWrite = async (rows: DatabaseRow[], change: BulkEdit, done: string) => {
    const batchId = crypto.randomUUID();
    let changed = false;
    try {
      for (const edits of bulkBatches(
        rows.map((r) => r._id as Id<'databaseRows'>),
        change,
      )) {
        const result = await update({ databaseId, batchId, edits });
        changed ||= result.changed;
      }
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    } finally {
      if (changed) setLastBatch(batchId);
    }
    toast.success(done, {
      ...(changed
        ? { action: { label: 'Undo', onClick: () => void undoBatch(batchId).catch((e) => toast.error(errorText(e))) } }
        : {}),
    });
  };
  const rowCount = (n: number) => `${n.toLocaleString('en-IN')} ${n === 1 ? 'row' : 'rows'}`;
  const bulk = {
    set: (rows: DatabaseRow[], values: Values) => bulkWrite(rows, { values }, `Updated ${rowCount(rows.length)}`),
    archive: (rows: DatabaseRow[]) => bulkWrite(rows, { archive: true }, `Archived ${rowCount(rows.length)}`),
    // Copies, each with its page, as one batch that Undo takes away (KOB-146).
    duplicate: async (rows: DatabaseRow[]) => {
      try {
        const r = await duplicateRows({ databaseId, rowIds: rows.map((row) => row._id as Id<'databaseRows'>) });
        setLastBatch(r.batchId);
        const why = r.skipped.length ? `Skipped ${rowCount(r.skipped.length)}: ${r.skipped[0].reason}` : undefined;
        (r.done ? toast.success : toast.error)(`Duplicated ${rowCount(r.done)}`, {
          description: why,
          ...(r.done
            ? {
                action: {
                  label: 'Undo',
                  onClick: () => void undoBatch(r.batchId).catch((e) => toast.error(errorText(e))),
                },
              }
            : {}),
        });
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    workspaceId: data.database.workspaceId,
  };
  const filtersOn = !!config.filters || !!search;
  const phone = useIsMobile();
  const [newRowId, setNewRowId] = useState<Id<'databaseRows'>>();
  const inlineTitle = view.type === 'table' && !phone && visible.some((property) => property.type === 'title');
  const newRecord: DatabaseRow | null | undefined = useQuery(
    api.databases.row,
    newRowId && inlineTitle ? { databaseId, rowId: newRowId } : 'skip',
  );
  const newRow = useNewRow(databaseId, add, ({ batchId, ids }) => {
    setLastBatch(batchId);
    if (view.type !== 'table' || !ids[0]) return;
    setNewRowId(ids[0]);
    if (!inlineTitle) setPeekId(ids[0]);
  });
  const templateActions = useRef<TemplateActions>(null);
  const draftRemoves = draft ? removedBySave(draft) : [];
  const canAdd = data.canEdit && !data.database.conversion;
  const menu = (
    <>
      {data.canEdit && !embedded && (
        <>
          <DropdownMenuItem
            onClick={() => {
              propertyOpener.current = 'Database actions';
              setAction('properties');
            }}
          >
            Properties
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setAction('forms')}>Forms</DropdownMenuItem>
          {!data.database.conversion && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>New from template</DropdownMenuSubTrigger>
              <DropdownMenuSubContent width="md">
                <TemplateChoices
                  database={data.database}
                  actions={{
                    create: (template) => templateActions.current?.create(template),
                    manage: () => templateActions.current?.manage(),
                  }}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
        </>
      )}
      {/* Always there for an editor, so the menu does not move when there is something to undo. */}
      {data.canEdit && (
        <DropdownMenuItem
          disabled={!lastBatch}
          onClick={async () => {
            if (!lastBatch) return;
            try {
              await undoBatch(lastBatch);
            } catch (e) {
              toast.error(errorText(e));
            }
          }}
        >
          Undo last change
        </DropdownMenuItem>
      )}
      <WatchDatabase databaseId={databaseId} menu />
      {!embedded && (
        <>
          <DropdownMenuSeparator />
          {canAdd && (
            <>
              <DropdownMenuItem onClick={() => setAction('import')}>Import CSV</DropdownMenuItem>
              <DropdownMenuItem onClick={() => setAction('sheet')}>Import from Google Sheets</DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem onClick={() => setAction('export')}>Export</DropdownMenuItem>
        </>
      )}
      {onViewActions && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onViewActions}>Manage view</DropdownMenuItem>
        </>
      )}
      {onDelete && data.canEdit && mayDeleteForever(w, data.database.createdBy) && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            Delete forever
          </DropdownMenuItem>
        </>
      )}
    </>
  );
  return (
    <>
      <div ref={toolbar} className={cn('db-view-toolbar', embedded && 'db-embed-controls')}>
        <ViewControls
          type={view.type}
          lead={tabs}
          actions={menu}
          properties={data.database.properties}
          members={members}
          config={config}
          change={change}
          editable={settingsEditable ?? true}
          description={
            embedded
              ? 'Settings belong to this document block.'
              : mode === 'shared'
                ? 'Changes apply only to you until you save them for everyone.'
                : view.visibility === 'personal'
                  ? 'Only you see this view.'
                  : 'Everyone who can see this database sees this view.'
          }
          search={search}
          setSearch={setSearch}
          matched={matched}
          totalRows={data.database.rowCount}
          onAddProperty={
            data.canEdit && !embedded && !data.database.conversion
              ? () => {
                  propertyOpener.current = 'Database actions';
                  setAction('new-property');
                }
              : undefined
          }
          trailing={
            !canAdd ? undefined : embedded ? (
              <Hint label="New row">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`New row in ${data.database.name}`}
                  disabled={newRow.pending}
                  onClick={() => void newRow.create()}
                >
                  <Plus />
                  <span className="max-md:hidden">New</span>
                </Button>
              </Hint>
            ) : (
              <TemplateMenu
                ref={templateActions}
                database={data.database}
                create={(template) => void newRow.create(template)}
                creating={newRow.pending}
              />
            )
          }
        />
        {mode === 'shared' && draft && (
          <div className="db-draft" role="status">
            <span className="min-w-0 flex-1 truncate">
              {sessionOnly ? 'These changes are only for you, on this page' : 'Only you see these changes'}
            </span>
            <Button size="xs" variant="ghost" onClick={() => setDraft(undefined)}>
              Reset
            </Button>
            {sessionOnly ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={async () => {
                  try {
                    await save({
                      databaseId,
                      name: `${view.name} (personal)`,
                      type: view.type,
                      config: draft,
                      visibility: 'personal',
                    });
                    setDraft(undefined);
                    toast.success('Personal view saved');
                  } catch (e) {
                    toast.error(errorText(e));
                  }
                }}
              >
                Save as personal view
              </Button>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                className="text-foreground"
                onClick={() => {
                  if (draftRemoves.length) setConfirmSave(true);
                  else void saveForEveryone().catch((e) => toast.error(errorText(e)));
                }}
              >
                Save for everyone
              </Button>
            )}
          </div>
        )}
        {data.canEdit && !embedded && (
          <>
            <PropertyEditor
              databaseId={databaseId}
              properties={data.database.properties}
              conversion={data.database.conversion}
              returnFocus={() =>
                toolbar.current?.querySelector<HTMLButtonElement>(`[aria-label="${propertyOpener.current}"]`) ?? null
              }
              open={action === 'properties' || action === 'new-property'}
              startNew={action === 'new-property'}
              onOpenChange={(open) => {
                if (!open) setAction(null);
              }}
            />
            <Forms
              database={data.database}
              returnFocus={returnFocus}
              open={action === 'forms'}
              onOpenChange={(open) => {
                if (!open) setAction(null);
              }}
            />
          </>
        )}
      </div>
      {!embedded && (
        <div>
          <ImportExport
            returnFocus={returnFocus}
            mode={action === 'import' || action === 'sheet' || action === 'export' ? action : null}
            onClose={() => setAction(null)}
            database={data.database}
            request={request}
            visible={visible}
            editable={data.canEdit && !data.database.conversion}
            imported={setLastBatch}
            undoImport={undoBatch}
            members={members}
          />
        </div>
      )}
      <ConfirmDialog
        open={confirmSave}
        onOpenChange={setConfirmSave}
        title="Hide properties for everyone?"
        description={
          <>
            {draftRemoves.length} {draftRemoves.length === 1 ? 'property' : 'properties'} will be hidden in this view
            for everyone who can see it. The values stay in the database and you can show them again.
          </>
        }
        confirmLabel="Save for everyone"
        destructive
        onConfirm={saveForEveryone}
      />
      {!computedReady ? (
        preparationError ? (
          <p role="alert" className="py-4 text-sm text-danger-fg">
            {preparationError}
          </p>
        ) : (
          <ViewSkeleton type={view.type} />
        )
      ) : (
        <Rows
          key={JSON.stringify({ request, properties: data.database.properties })}
          databaseId={databaseId}
          request={request}
          initial={initial}
          source={initialSource}
          render={(rows) => (
            <>
              <MatchCount total={rows.metadata?.total} onCount={setMatched} />
              {rows.offset > 0 && (
                <Button size="sm" variant="ghost" onClick={rows.loadPrevious}>
                  Earlier rows
                </Button>
              )}
              {rows.metadata &&
              rows.metadata.total === 0 &&
              !newRecord &&
              emptyStateReplacesView(view.type, data.database.rowCount === 0) ? (
                <EmptyView
                  noRows={data.database.rowCount === 0}
                  canEdit={canAdd}
                  onNew={() => void newRow.create()}
                  onClear={() => {
                    change({ ...config, filters: undefined });
                    setSearch('');
                  }}
                  filtered={filtersOn}
                />
              ) : rows.metadata ? (
                view.type === 'table' ? (
                  <TableGrid
                    databaseId={databaseId}
                    offset={rows.offset}
                    rows={rows.rows}
                    properties={visible}
                    config={config}
                    metadata={rows.metadata}
                    newRow={newRecord}
                    onLeaveNewRow={() => setNewRowId(undefined)}
                    editable={canAdd}
                    members={members}
                    onNew={canAdd ? () => void newRow.create() : undefined}
                    onAddProperty={
                      canAdd && !embedded
                        ? () => {
                            propertyOpener.current = 'Database actions';
                            setAction('new-property');
                          }
                        : undefined
                    }
                    loading={rows.loading}
                    hasMore={rows.hasMore}
                    loadMore={rows.loadMore}
                    edit={edit}
                    paste={(targets, start, values, hidden) =>
                      void paste(targets, start, values, rows.nextCursor, hidden)
                    }
                    open={(row) => setPeekId(row._id as Id<'databaseRows'>)}
                    configure={change}
                    upload={upload}
                    bulk={bulk}
                  />
                ) : (
                  <>
                    <OtherViews
                      offset={rows.offset}
                      loading={rows.loading}
                      hasMore={rows.hasMore}
                      loadMore={rows.loadMore}
                      loadPrevious={rows.loadPrevious}
                      type={view.type}
                      rows={rows.rows}
                      properties={visible}
                      allProperties={data.database.properties}
                      config={config}
                      metadata={rows.metadata}
                      members={members}
                      editable={data.canEdit && !data.database.conversion}
                      configurable={settingsEditable ?? true}
                      request={request}
                      databaseId={databaseId}
                      add={(values) => {
                        void add({ databaseId, rows: [values] }).then(
                          (r) => setLastBatch(r.batchId),
                          (e) => toast.error(errorText(e)),
                        );
                      }}
                      anchor={anchor}
                      setAnchor={setAnchor}
                      change={change}
                      edit={edit}
                      open={(row) => setPeekId(row._id as Id<'databaseRows'>)}
                      upload={upload}
                      addProperty={
                        data.canEdit && !embedded && !data.database.conversion
                          ? () => setAction('new-property')
                          : undefined
                      }
                    />
                    {rows.hasMore && (
                      <div className="db-table-footer">
                        <Button size="sm" variant="ghost" disabled={rows.loading} onClick={rows.loadMore}>
                          Load more
                        </Button>
                      </div>
                    )}
                  </>
                )
              ) : (
                <ViewSkeleton type={view.type} />
              )}
            </>
          )}
        />
      )}
      <Sheet
        open={!!peekId}
        onOpenChange={(open) => {
          if (!open) {
            setPeekId(null);
            if (!inlineTitle) setNewRowId(undefined);
          }
        }}
      >
        <SheetContent showCloseButton={false} className="db-row-peek w-full! max-w-2xl! overflow-y-auto p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>Row page</SheetTitle>
            <SheetDescription>Properties, notes and comments.</SheetDescription>
          </SheetHeader>
          {peekId && (
            <Suspense fallback={<PageSkeleton kind="record" />}>
              <RowContent
                key={peekId}
                data={data}
                rowId={peekId}
                side
                onOpenRow={setPeekId}
                focusTitle={peekId === newRowId}
                onFinishTitle={peekId === newRowId ? () => setNewRowId(undefined) : undefined}
              />
            </Suspense>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

/** A "New" action that cannot create two rows: a second press while one is pending does nothing. */
function useNewRow(
  databaseId: Id<'databases'>,
  add: (args: {
    databaseId: Id<'databases'>;
    rows: Values[];
    template?: string;
  }) => Promise<{ batchId: string; ids: Id<'databaseRows'>[] }>,
  added: (result: { batchId: string; ids: Id<'databaseRows'>[] }) => void,
) {
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  return {
    pending,
    create: async (template?: string) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setPending(true);
      try {
        added(await add({ databaseId, rows: [{}], template }));
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        inFlight.current = false;
        setPending(false);
      }
    },
  };
}

/** No rows: one line and at most one action (spec 3.14). The view's bar, tabs and chips stay above it. */
function EmptyView({
  noRows,
  canEdit,
  filtered,
  onNew,
  onClear,
}: {
  noRows: boolean;
  canEdit: boolean;
  filtered: boolean;
  onNew: () => void;
  onClear: () => void;
}) {
  if (!noRows && filtered)
    return <Empty texture={false} line="No rows match" action={{ label: 'Clear filters', onClick: onClear }} />;
  return (
    <Empty
      texture={false}
      line={noRows ? 'No rows yet' : 'No rows in this view'}
      hint={noRows && canEdit ? 'Paste from a spreadsheet, or import a CSV' : undefined}
      action={canEdit && noRows ? { label: 'New row', icon: Plus, onClick: onNew } : undefined}
    />
  );
}

function Rows({
  databaseId,
  request,
  initial,
  source,
  render,
}: {
  databaseId: Id<'databases'>;
  request: ViewRequest;
  initial?: ViewResult;
  source?: RowSource;
  render: (rows: ReturnType<typeof useRows>) => React.ReactNode;
}) {
  const rows = useRows(databaseId, request, initial, source);
  return render(rows);
}
