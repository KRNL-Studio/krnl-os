import { useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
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
import { ViewControls } from './ViewControls';
import { PropertyEditor } from './PropertyEditor';
import { TableGrid } from './TableGrid';
import { OtherViews } from './Views';
import { calendarDays } from '../../shared/databaseViews';
import { Cell } from './Cell';
import { useRows } from './useRows';
import {
  displayValue,
  stableSerialize,
  type DatabaseRow,
  type Values,
  type ViewConfig,
  type ViewRequest,
  type ViewResult,
  type ViewType,
} from '../../shared/databases';
import './databases.css';

type Data = {
  database: Doc<'databases'>;
  views: Doc<'databaseViews'>[];
  canEdit: boolean;
  canComment: boolean;
  initial: ViewResult;
  request: ViewRequest;
};
export function DatabasePage() {
  const { databaseId } = useParams();
  return <Database key={databaseId} databaseId={databaseId as Id<'databases'>} />;
}
function Database({ databaseId }: { databaseId: Id<'databases'> }) {
  const data = useQuery(api.databases.open, { databaseId }) as Data | undefined;
  const [viewId, setViewId] = useState<string>();
  const [newView, setNewView] = useState(false);
  const [viewName, setViewName] = useState('');
  const [viewActions, setViewActions] = useState(false);
  const deleteView = useMutation(api.databases.deleteView);
  const [viewType, setViewType] = useState<ViewType>('table');
  const saveView = useMutation(api.databases.saveView);
  const rename = useMutation(api.databases.update);
  if (!data) return <PageHeader title="Opening database…" />;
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
        <div
          className="flex items-center gap-1 overflow-x-auto border-b mb-4"
          role="tablist"
          aria-label="Database views"
        >
          {views.map((v) => (
            <button
              key={v._id}
              role="tab"
              aria-selected={view?._id === v._id}
              className={`shrink-0 px-3 py-2 text-sm border-b-2 ${view?._id === v._id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground'}`}
              onClick={() => setViewId(v._id)}
            >
              {v.name}
            </button>
          ))}
          {canEdit && (
            <button className="px-3 py-2 text-sm shrink-0" onClick={() => setNewView(true)}>
              + View
            </button>
          )}
        </div>
        {canEdit && view && (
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
        {view && <DatabaseView key={view._id} data={data} view={view} base={base} />}
      </div>
      <Sheet open={viewActions} onOpenChange={setViewActions}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>View actions</SheetTitle>
            <SheetDescription>Change this shared view.</SheetDescription>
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
              disabled={views.length < 2}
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
          </div>
        </SheetContent>
      </Sheet>
      <Sheet open={newView} onOpenChange={setNewView}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>New view</SheetTitle>
            <SheetDescription>A shared view of the same rows.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            <Input
              aria-label="View name"
              placeholder="View name"
              value={viewName}
              onChange={(e) => setViewName(e.target.value)}
            />
            <select aria-label="View type" value={viewType} onChange={(e) => setViewType(e.target.value as ViewType)}>
              {(['table', 'board', 'list', 'gallery', 'calendar'] as const).map((v) => (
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
function DatabaseView({ data, view, base }: { data: Data; view: Doc<'databaseViews'>; base: string }) {
  const [draft, setDraft] = useState<{ base: string; value: ViewConfig }>();
  const config: ViewConfig = draft?.base === JSON.stringify(view.config) ? draft.value : view.config;
  const [search, setSearch] = useState('');
  const [anchor, setAnchor] = useState(() => new Date().toISOString().slice(0, 10));
  const [selected, setSelected] = useState<DatabaseRow | null>(null);
  const [lastBatch, setLastBatch] = useState<string>();
  const { getAccessToken } = useAuth();
  const ensurePage = useMutation(api.databases.ensurePage);
  const save = useMutation(api.databases.saveView);
  const add = useMutation(api.databases.rowsAdd);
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
    setDraft({ base: JSON.stringify(view.config), value: next });
    void save({ databaseId, viewId: view._id, name: view.name, type: view.type, config: next }).catch((e) => {
      setDraft(undefined);
      toast.error(errorText(e));
    });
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
  const days = calendarDays(anchor, config.settings?.calendarMode ?? 'month');
  const dateProperty =
    data.database.properties.find((p) => p.id === config.settings?.dateProperty) ??
    data.database.properties.find((p) => p.type === 'date');
  const request: ViewRequest = useMemo(
    () => ({
      filters: config.filters,
      sorts: config.sorts,
      groupBy: config.groupBy,
      totals: config.totals,
      ...(search ? { search } : {}),
      ...(view.type === 'calendar' && dateProperty
        ? { dateRange: { propertyId: dateProperty.id, start: days[0], end: days[days.length - 1] } }
        : {}),
    }),
    [config.filters, config.sorts, config.groupBy, config.totals, search, view.type, dateProperty, days],
  );
  const initial =
    view._id === data.views[0]._id && !search && stableSerialize(request) === stableSerialize(data.request)
      ? data.initial
      : undefined;
  const visible = (config.visibleProperties ?? data.database.properties.map((p) => p.id))
    .map((id) => data.database.properties.find((p) => p.id === id))
    .filter((p) => !!p);
  const paste = async (rows: DatabaseRow[], start: number, values: Values[]) => {
    const batchId = crypto.randomUUID();
    try {
      for (let i = 0; i < values.length; i += 500) {
        const chunk = values.slice(i, i + 500);
        const edits = chunk.flatMap((value, j) =>
          rows[start + i + j] ? [{ rowId: rows[start + i + j]._id as Id<'databaseRows'>, values: value }] : [],
        );
        if (edits.length) await update({ databaseId, edits, batchId });
        const fresh = chunk.filter((_, j) => !rows[start + i + j]);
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
          editable={data.canEdit}
          search={search}
          setSearch={setSearch}
        />
        {data.canEdit && (
          <>
            <PropertyEditor
              databaseId={databaseId}
              properties={data.database.properties}
              conversion={data.database.conversion}
            />
            <Button
              size="sm"
              onClick={async () => {
                try {
                  const result = await add({ databaseId, rows: [{}] });
                  setLastBatch(result.batchId);
                } catch (e) {
                  toast.error(errorText(e));
                }
              }}
            >
              + Row
            </Button>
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
      <Rows
        key={JSON.stringify({ request, properties: data.database.properties })}
        databaseId={databaseId}
        request={request}
        initial={initial}
        render={(rows) => (
          <>
            {rows.offset > 0 && (
              <Button size="sm" variant="ghost" onClick={rows.loadPrevious}>
                Earlier rows
              </Button>
            )}
            {rows.metadata ? (
              view.type === 'table' ? (
                <TableGrid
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
                  paste={(start, values) => void paste(rows.rows, start, values)}
                  open={setSelected}
                  configure={change}
                  upload={upload}
                />
              ) : (
                <>
                  <OtherViews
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
              <p className="text-sm text-muted-foreground">Loading rows…</p>
            )}
          </>
        )}
      />
      <Sheet
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>
              {displayValue(selected?.values[data.database.properties.find((p) => p.type === 'title')!.id]) ||
                'Untitled'}
            </SheetTitle>
            <SheetDescription>Row properties</SheetDescription>
          </SheetHeader>
          {selected && (
            <div className="p-5 space-y-4">
              {data.database.properties.map((p) => (
                <div key={p.id} className="flex items-center gap-3">
                  <span className="w-32 shrink-0 text-sm text-muted-foreground">{p.name}</span>
                  <Cell
                    property={p}
                    value={selected.values[p.id]}
                    editable={data.canEdit}
                    members={members}
                    commit={(v) => edit(selected, { [p.id]: v })}
                    upload={(files) => upload(selected, p, files)}
                  />
                </div>
              ))}
              <Link to={`${base}/databases/${databaseId}/rows/${selected._id}`} className="text-sm text-primary">
                Open full page
              </Link>
            </div>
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
  render,
}: {
  databaseId: Id<'databases'>;
  request: ViewRequest;
  initial?: ViewResult;
  render: (rows: ReturnType<typeof useRows>) => React.ReactNode;
}) {
  const rows = useRows(databaseId, request, initial);
  return render(rows);
}
