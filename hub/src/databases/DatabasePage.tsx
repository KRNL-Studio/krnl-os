import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useParams } from 'react-router';
import { toast } from 'sonner';
import { useAuth } from '@workos-inc/authkit-react';
import { uploadDocumentAttachment } from '@/knowledge/attachments';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/shell/PageHeader';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { errorText } from '@/lib/errors';
import { ViewSkeleton } from './ViewSkeleton';
import { ViewControls } from './ViewControls';
import { PropertyEditor } from './PropertyEditor';
import { ImportExport } from './ImportExport';
import { TemplateMenu } from './Templates';
import { Forms, WatchDatabase } from './Forms';
import { TableGrid } from './TableGrid';
import { OtherViews } from './Views';
import { requestForView } from '../../shared/databaseViewRequest';
import { useRows, type RowSource } from './useRows';
import {
  stableSerialize,
  type DatabaseRow,
  type Values,
  computedViewProperties,
  type ViewConfig,
  type ViewRequest,
  type ViewResult,
  type ViewType,
} from '../../shared/databases';
import './databases.css';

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
export function DatabasePage() {
  const { databaseId } = useParams();
  return <Database key={databaseId} databaseId={databaseId as Id<'databases'>} />;
}
function Database({ databaseId }: { databaseId: Id<'databases'> }) {
  const data = useQuery(api.databases.open, { databaseId }) as DatabaseData | undefined;
  const [viewId, setViewId] = useState<string>();
  const [newView, setNewView] = useState(false);
  const [viewName, setViewName] = useState('');
  const [viewActions, setViewActions] = useState(false);
  const deleteView = useMutation(api.databases.deleteView);
  const [visibility, setVisibility] = useState<'shared' | 'personal'>('shared');
  const [viewType, setViewType] = useState<ViewType>('table');
  const saveView = useMutation(api.databases.saveView);
  const rename = useMutation(api.databases.update);
  if (!data)
    return (
      <>
        <PageHeader title="Opening database…" />
        <div className="p-5">
          <ViewSkeleton />
        </div>
      </>
    );
  const { database, views, canEdit } = data;
  const view = views.find((v) => v._id === viewId) ?? views[0];
  const base = `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}`;
  return (
    <div className="flex min-w-0 flex-col">
      <PageHeader
        back={{ to: `${base}/docs`, label: 'Knowledge' }}
        title={
          <span className="flex gap-2 items-center">
            <span aria-hidden>{database.icon ?? '▦'}</span>
            <input
              aria-label="Database name"
              key={database.name}
              defaultValue={database.name}
              readOnly={!canEdit}
              className="w-full min-w-0 bg-transparent outline-none"
              onBlur={(e) => {
                if (e.target.value.trim() && e.target.value !== database.name)
                  void rename({ databaseId, name: e.target.value }).catch((e) => toast.error(errorText(e)));
              }}
            />
          </span>
        }
      />
      <div className="min-w-0 px-4 py-5 sm:px-6">
        {database.description && <p className="mb-4 text-sm text-muted-foreground">{database.description}</p>}
        {(['shared', 'personal'] as const).map((group) => {
          const groupViews = views.filter((v) => (v.visibility ?? 'shared') === group);
          if (!groupViews.length && group === 'personal') return null;
          return (
            <div
              key={group}
              className="db-view-tabs"
              role="tablist"
              aria-label={group === 'shared' ? 'Shared views' : 'My views'}
            >
              <span className="db-view-group">{group === 'shared' ? 'Shared' : 'My views'}</span>
              {groupViews.map((v, index) => (
                <button
                  key={v._id}
                  role="tab"
                  aria-selected={view?._id === v._id}
                  tabIndex={view?._id === v._id ? 0 : -1}
                  className={`shrink-0 px-3 py-2 text-sm border-b-2 ${view?._id === v._id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground'}`}
                  onClick={() => setViewId(v._id)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? groupViews.length - 1
                          : event.key === 'ArrowRight'
                            ? (index + 1) % groupViews.length
                            : event.key === 'ArrowLeft'
                              ? (index + groupViews.length - 1) % groupViews.length
                              : -1;
                    if (next >= 0) {
                      event.preventDefault();
                      setViewId(groupViews[next]._id);
                      event.currentTarget.parentElement
                        ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                        .item(next)
                        ?.focus();
                    }
                  }}
                >
                  {v.name}
                </button>
              ))}
            </div>
          );
        })}
        <Button
          size="sm"
          variant="ghost"
          className="mb-3"
          onClick={() => {
            setVisibility(canEdit ? 'shared' : 'personal');
            setViewName('');
            setNewView(true);
          }}
        >
          + View
        </Button>
        {view && (canEdit || view.visibility === 'personal') && (
          <Button
            className="mb-3"
            size="sm"
            variant="ghost"
            onClick={() => {
              setViewName(view.name);
              setViewActions(true);
            }}
          >
            View actions
          </Button>
        )}
        {view && <DatabaseView key={view._id} data={data} view={view} />}
      </div>
      <Sheet open={viewActions} onOpenChange={setViewActions}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>View actions</SheetTitle>
            <SheetDescription>
              {view?.visibility === 'personal'
                ? 'Only you can see this view.'
                : 'Shared with everyone who can see this database.'}
            </SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4">
            <Input aria-label="Rename view" value={viewName} onChange={(e) => setViewName(e.target.value)} />
            <Button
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
              Save name
            </Button>
            <Button
              variant="outline"
              disabled={view.visibility !== 'personal' && views.filter((v) => v.visibility !== 'personal').length < 2}
              onClick={async () => {
                try {
                  await deleteView({ databaseId, viewId: view._id });
                  setViewId(undefined);
                  setViewActions(false);
                } catch (e) {
                  toast.error(errorText(e));
                }
              }}
            >
              Delete view
            </Button>
            {canEdit && view.visibility === 'personal' && (
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    const id = await saveView({
                      databaseId,
                      name: view.name,
                      type: view.type,
                      config: view.config,
                      visibility: 'shared',
                    });
                    setViewId(id);
                    setViewActions(false);
                  } catch (e) {
                    toast.error(errorText(e));
                  }
                }}
              >
                Duplicate as shared view
              </Button>
            )}
          </div>
        </SheetContent>
      </Sheet>
      <Sheet open={newView} onOpenChange={setNewView}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>New view</SheetTitle>
            <SheetDescription>
              {visibility === 'personal'
                ? 'Only you can see this view.'
                : 'Shared with everyone who can see this database.'}
            </SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            <Input
              aria-label="View name"
              placeholder="View name"
              value={viewName}
              onChange={(e) => setViewName(e.target.value)}
            />
            <label className="flex gap-2 items-center text-sm">
              Visibility{' '}
              <select
                aria-label="View visibility"
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as typeof visibility)}
              >
                {canEdit && <option value="shared">Shared</option>}
                <option value="personal">Personal</option>
              </select>
            </label>
            <select aria-label="View type" value={viewType} onChange={(e) => setViewType(e.target.value as ViewType)}>
              {(['table', 'board', 'list', 'gallery', 'calendar', 'timeline'] as const).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
            <Button
              onClick={async () => {
                try {
                  const id = await saveView({
                    databaseId,
                    name: viewName || viewType,
                    type: viewType,
                    visibility,
                    config:
                      viewType === 'board'
                        ? {
                            groupBy: database.properties.find((p) => ['status', 'select', 'person'].includes(p.type))
                              ?.id,
                          }
                        : {},
                  });
                  setViewId(id);
                  setNewView(false);
                  setViewName('');
                } catch (e) {
                  toast.error(errorText(e));
                }
              }}
            >
              Create view
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
export function DatabaseView({
  data,
  view,
  onConfig,
  embedded = false,
  settingsEditable,
  initialSource,
}: {
  data: DatabaseData;
  view: Doc<'databaseViews'>;
  onConfig?: (config: ViewConfig) => void;
  embedded?: boolean;
  settingsEditable?: boolean;
  initialSource?: RowSource;
}) {
  const sessionKey = `atlas:view:${data.memberId ?? ''}:${data.database._id}:${view._id}`;
  const sessionOnly = !onConfig && !data.canEdit && view.visibility !== 'personal';
  const draftBase = sessionOnly ? JSON.stringify(data.database.properties) : JSON.stringify(view.config);
  const [draft, setDraft] = useState<{ base: string; value: ViewConfig } | undefined>(() => {
    if (!sessionOnly) return undefined;
    try {
      const value = sessionStorage.getItem(sessionKey);
      const saved = value ? (JSON.parse(value) as { base: string; value: ViewConfig }) : undefined;
      return saved?.base === draftBase ? saved : undefined;
    } catch {
      return undefined;
    }
  });
  const config: ViewConfig = draft?.base === draftBase ? draft.value : view.config;
  const [search, setSearch] = useState('');
  const [anchor, setAnchor] = useState(() => new Date().toISOString().slice(0, 10));
  const [selected, setSelected] = useState<DatabaseRow | null>(null);
  const [lastBatch, setLastBatch] = useState<string>();
  const { getAccessToken } = useAuth();
  const ensurePage = useMutation(api.databases.ensurePage);
  const save = useMutation(api.databases.saveView);
  const prepare = useMutation(api.databases.prepareView);
  const add = useMutation(api.databases.rowsAdd);
  const backend = useConvex();
  const undo = useMutation(api.databases.undo);
  const databaseId = data.database._id;
  const membersData = useQuery(api.members.list, { workspaceId: data.database.workspaceId });
  const members = (membersData ?? []).map((m) => ({ id: m.member._id, name: m.member.name }));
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
  const change = (next: ViewConfig) => {
    const apply = () => {
      setDraft({ base: draftBase, value: next });
      if (onConfig) {
        onConfig(next);
        return;
      }
      if (sessionOnly) {
        try {
          sessionStorage.setItem(sessionKey, JSON.stringify({ base: draftBase, value: next }));
        } catch {
          /* The in-memory draft still works. */
        }
        return;
      }
      void save({ databaseId, viewId: view._id, name: view.name, type: view.type, config: next }).catch((e) => {
        setDraft(undefined);
        toast.error(errorText(e));
      });
    };
    const missing = computedViewProperties(data.database.properties, next).some(
      (id) => !data.database.storedComputed?.includes(id),
    );
    if (missing) {
      // Prepare local SQL keys before querying; never save a block/session configuration on its source view.
      const ready =
        onConfig || sessionOnly
          ? prepare({ databaseId, request: next })
          : save({ databaseId, viewId: view._id, name: view.name, type: view.type, config: next });
      void ready
        .then(() => {
          if (onConfig || sessionOnly) apply();
        })
        .catch((e) => toast.error(errorText(e)));
    } else apply();
  };
  const edit = (row: DatabaseRow, values: Values, order?: number) => {
    if (selected?._id === row._id) setSelected({ ...row, values: { ...row.values, ...values } });
    void update({ databaseId, edits: [{ rowId: row._id as Id<'databaseRows'>, values, order }] }).then(
      (r) => setLastBatch(r.batchId),
      (e) => toast.error(errorText(e)),
    );
  };
  const upload = (row: DatabaseRow, property: import('../../shared/databases').Property, files: File[]) => {
    void (async () => {
      const pageId = await ensurePage({ databaseId, rowId: row._id as Id<'databaseRows'> });
      const attachments = await Promise.all(
        files.map((file) => uploadDocumentAttachment(pageId, file, getAccessToken)),
      );
      const value = row.values[property.id];
      const ids = Array.isArray(value) ? value : [];
      edit(row, { [property.id]: [...ids, ...attachments.map((a) => a.storageId)] });
    })().catch((e) => toast.error(errorText(e)));
  };
  const request = useMemo(
    () => requestForView(data.database.properties, view.type, config, anchor, search),
    [data.database.properties, view.type, config, anchor, search],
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
        if (!cancelled) {
          setPreparationError('');
        }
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
  const visible = (config.visibleProperties ?? data.database.properties.map((p) => p.id))
    .map((id) => data.database.properties.find((p) => p.id === id))
    .filter((p) => !!p);
  const paste = async (
    rows: DatabaseRow[],
    start: number,
    values: Values[],
    nextCursor: string | null,
    excludedGroups: Set<string>,
  ) => {
    const batchId = crypto.randomUUID();
    const targets = rows.slice(start);
    const seen = new Set(rows.map((r) => r._id));
    try {
      for (let i = 0; i < values.length; i += 500) {
        const chunk = values.slice(i, i + 500);
        const available = targets;
        while (available.length < chunk.length && nextCursor) {
          const page: ViewResult = await backend.query(api.databases.view, {
            databaseId,
            request: { ...request, cursor: nextCursor, limit: 500 },
          });
          nextCursor = page.cursor;
          available.push(
            ...page.rows.filter(
              (r) => !seen.has(r._id) && !excludedGroups.has(JSON.stringify(r.values[config.groupBy ?? ''] ?? null)),
            ),
          );
          for (const row of page.rows) seen.add(row._id);
        }
        const selected = available.splice(0, chunk.length);
        const edits = selected.map((row, j) => ({ rowId: row._id as Id<'databaseRows'>, values: chunk[j] }));
        if (edits.length) await update({ databaseId, edits, batchId });
        const fresh = chunk.slice(selected.length);
        if (fresh.length) await add({ databaseId, rows: fresh, batchId });
      }
      setLastBatch(batchId);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <ViewControls
          properties={data.database.properties}
          members={members}
          config={config}
          change={change}
          editable={settingsEditable ?? true}
          description={
            embedded
              ? 'Settings belong to this document block.'
              : sessionOnly
                ? 'Changes apply only to you for this session.'
                : view.visibility === 'personal'
                  ? 'Only you can see this view.'
                  : 'Shared with everyone who can see this database.'
          }
          search={search}
          setSearch={setSearch}
        />
        <WatchDatabase databaseId={databaseId} />
        {sessionOnly && draft && (
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              try {
                await save({
                  databaseId,
                  name: `${view.name} (personal)`,
                  type: view.type,
                  config,
                  visibility: 'personal',
                });
                toast.success('Personal view saved. Find it under My views.');
              } catch (e) {
                toast.error(errorText(e));
              }
            }}
          >
            Save as personal view
          </Button>
        )}
        {data.canEdit && !embedded && (
          <>
            <PropertyEditor
              databaseId={databaseId}
              properties={data.database.properties}
              conversion={data.database.conversion}
            />
            <TemplateMenu database={data.database} added={setLastBatch} />
            <Forms database={data.database} />
            {lastBatch && (
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  try {
                    let cursor: string | undefined;
                    const undoId = crypto.randomUUID();
                    let conflicts = 0;
                    do {
                      const result = await undo({ databaseId, batchId: lastBatch, undoId, cursor });
                      cursor = result.cursor ?? undefined;
                      conflicts += result.conflicts;
                    } while (cursor);
                    setLastBatch(undefined);
                    toast.success(conflicts ? `Undone. ${conflicts} later changes kept.` : 'Batch undone');
                  } catch (e) {
                    toast.error(errorText(e));
                  }
                }}
              >
                Undo batch
              </Button>
            )}
          </>
        )}
      </div>
      {!embedded && (
        <div className="mb-3">
          <ImportExport
            database={data.database}
            request={request}
            visible={visible}
            editable={data.canEdit && !data.database.conversion}
            imported={setLastBatch}
            members={members}
          />
        </div>
      )}
      {!computedReady ? (
        preparationError ? (
          <p role="alert">{preparationError}</p>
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
              {rows.offset > 0 && (
                <Button size="sm" variant="ghost" onClick={rows.loadPrevious}>
                  Earlier rows
                </Button>
              )}
              {rows.metadata && rows.metadata.total === 0 && view.type === 'table' && (
                <p className="px-3 py-4 text-sm text-muted-foreground">
                  No matching rows. Change the filters or add a row.
                </p>
              )}
              {rows.metadata ? (
                view.type === 'table' ? (
                  <TableGrid
                    databaseId={databaseId}
                    offset={rows.offset}
                    rows={rows.rows}
                    properties={visible}
                    config={config}
                    metadata={rows.metadata}
                    editable={data.canEdit && !data.database.conversion}
                    members={members}
                    loading={rows.loading}
                    hasMore={rows.hasMore}
                    loadMore={rows.loadMore}
                    edit={edit}
                    paste={(targets, start, values, excluded) =>
                      void paste(targets, start, values, rows.nextCursor, excluded)
                    }
                    open={setSelected}
                    configure={change}
                    upload={upload}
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
                      open={setSelected}
                      upload={upload}
                    />
                    {rows.hasMore && (
                      <Button size="sm" variant="ghost" disabled={rows.loading} onClick={rows.loadMore}>
                        {rows.loading ? 'Loading…' : 'Load more rows'}
                      </Button>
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
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader className="sr-only">
            <SheetTitle>Row page</SheetTitle>
            <SheetDescription>Properties, notes and comments.</SheetDescription>
          </SheetHeader>
          {selected && (
            <Suspense fallback={<p className="p-5 text-sm text-muted-foreground">Opening row…</p>}>
              <RowContent key={selected._id} data={data} rowId={selected._id as Id<'databaseRows'>} side />
            </Suspense>
          )}
        </SheetContent>
      </Sheet>
    </>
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
