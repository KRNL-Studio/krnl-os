import { PageBar } from '@/components/PageBar';
import { updateRow } from './optimistic';
import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DocEditor as Editor } from '@/lib/lazyPages';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { ChevronDown, ChevronRight, ChevronUp, History, Maximize2, Pin, PinOff, X } from 'lucide-react';
import '@blocknote/shadcn/style.css';
import './record.css';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { PageSkeleton, Skeleton } from '@/components/ui/skeleton';
import { SheetClose } from '@/components/ui/sheet';
import { PageBody } from '@/shell/PageBody';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { chatDraftKey, clearChatDraft, readChatDraft, writeChatDraft } from '@/chat/drafts';
import { Markdown } from '@/chat/Markdown';
import { firstLine } from '@/chat/mentionText';
import { DocumentAttachments } from '@/knowledge/DocumentAttachments';
import { RevisionHistory } from '@/knowledge/DocumentDetails';
import { uploadDocumentAttachment } from '@/knowledge/attachments';
import { errorText } from '@/lib/errors';
import { Cell } from './Cell';
import { RowMenu } from './Subitems';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PropertyIcon } from './PropertyIcon';
import {
  cellMembers,
  type CellMember,
  formatStamp,
  isPinned,
  leadProperty,
  presentValue,
  recordBlock,
  undoLabel,
  withPin,
} from './presentation';
import { useLastDatabaseChange } from './lastChange';
import { requestForView } from '../../shared/databaseViewRequest';
import {
  displayValue,
  localDay,
  viewerZone,
  type CellValue,
  type DatabaseRow,
  type Property,
  type ViewConfig,
  type Values,
} from '../../shared/databases';
import { composing } from '@/lib/keys';
import { glideIntoView } from '@/lib/motion';
import { Hint } from '@/components/Hint';
import { isIdOf } from '@/lib/ids';
import { MissingDatabase, useFoundQuery } from './missing';

/** Below the two-column layout, the property list sits above the page body and is cut short. */
const narrowQuery = '(max-width: 1023px)';
function useNarrow() {
  return useSyncExternalStore(
    (change) => {
      const query = window.matchMedia(narrowQuery);
      query.addEventListener('change', change);
      return () => query.removeEventListener('change', change);
    },
    () => window.matchMedia(narrowQuery).matches,
  );
}

export type RowData = {
  database: Doc<'databases'>;
  views?: Doc<'databaseViews'>[];
  canEdit: boolean;
  canComment: boolean;
};
export function RowPage() {
  const { databaseId, rowId } = useParams();
  // A cut-off link, or the id of something else, is Not found with no call for it (spec 3.18). A bad row id under a
  // good database id is the row's Not found, with the way back to the database.
  if (!isIdOf(databaseId, 'databases')) return <MissingDatabase />;
  return (
    <Row
      databaseId={databaseId as Id<'databases'>}
      rowId={isIdOf(rowId, 'databaseRows') ? (rowId as Id<'databaseRows'>) : null}
    />
  );
}

function Row({ databaseId, rowId }: { databaseId: Id<'databases'>; rowId: Id<'databaseRows'> | null }) {
  const { projectId } = useParams();
  const data = useFoundQuery(api.databases.get, { databaseId }) as RowData | null | undefined;
  const w = useWorkspace();
  if (data === null) return <MissingDatabase />;
  // Show the way back to the table while the row loads.
  if (!data)
    return (
      <>
        <PageBar up={{ label: 'Table', to: `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/databases/${databaseId}` }} />
        <PageSkeleton kind="record" />
      </>
    );
  if (!rowId) return <MissingDatabase database={data.database} />;
  return <RowContent key={rowId} data={data} rowId={rowId} />;
}

/* Prev and next follow the database's first view (its filters and sorts). The ids are fetched once
 * per minute, page by page, and the list is cached, so stepping through rows costs no extra queries. */
const orderCache = new Map<string, { at: number; ids: string[] }>();
async function rowOrder(client: ReturnType<typeof useConvex>, data: RowData): Promise<string[]> {
  const config = (data.views?.[0]?.config ?? {}) as ViewConfig;
  const request = requestForView(
    data.database.properties,
    'table',
    { filters: config.filters, sorts: config.sorts },
    localDay(),
  );
  const key = JSON.stringify([data.database._id, request]);
  const hit = orderCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.ids;
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 25; page++) {
    const result: { rows: DatabaseRow[]; cursor: string | null } = await client.query(api.databases.view, {
      databaseId: data.database._id,
      request: { ...request, today: localDay(), timeZone: viewerZone(), limit: 100, cursor },
    });
    ids.push(...result.rows.map((row) => row._id));
    if (!result.cursor) break;
    cursor = result.cursor;
  }
  orderCache.set(key, { at: Date.now(), ids });
  return ids;
}

export function RowContent({
  data,
  rowId,
  side = false,
  onOpenRow,
  focusTitle = false,
  onFinishTitle,
}: {
  data: RowData;
  rowId: Id<'databaseRows'>;
  /** Shown in the side peek: a compact layout with "Open full page". */
  side?: boolean;
  /** The peek passes this to step to another row without leaving the table. Without it, steps open the full page. */
  onOpenRow?: (rowId: Id<'databaseRows'>) => void;
  focusTitle?: boolean;
  onFinishTitle?: () => void;
}) {
  const { database } = data;
  const databaseId = database._id;
  const row: DatabaseRow | null | undefined = useQuery(api.databases.row, { databaseId, rowId });
  const ensure = useMutation(api.databases.ensurePage);
  const { getAccessToken } = useAuth();
  const [opened, setOpened] = useState<Id<'docs'>>();
  const [notice, setNotice] = useState('');
  const [revisions, setRevisions] = useState(false);
  const [generation, setGeneration] = useState(0);
  // Kept while the row is open, so a field does not move as it is filled in.
  const [blank] = useState(focusTitle);
  const pageId = (row?.pageId as Id<'docs'> | undefined) ?? opened;
  const page = useQuery(api.docs.get, pageId ? { docId: pageId } : 'skip');
  const client = useConvex();
  const appendFiles = useMutation(api.databases.appendFiles);
  const saveProperties = useMutation(api.databases.properties);
  const narrow = useNarrow();
  const update = useMutation(api.databases.rowsUpdate).withOptimisticUpdate(updateRow);
  const rowExists = !!row;
  useEffect(() => {
    if (!rowExists || pageId) return;
    let active = true;
    void ensure({ databaseId, rowId }).then(
      (id) => {
        if (active) setOpened(id);
      },
      (error) => {
        if (active) setNotice(errorText(error));
      },
    );
    return () => {
      active = false;
    };
  }, [ensure, databaseId, rowId, rowExists, pageId]);
  const [order, setOrder] = useState<string[] | null>(null);
  const viewKey = JSON.stringify(data.views?.[0]?.config ?? {});
  useEffect(() => {
    let active = true;
    rowOrder(client, data).then(
      (ids) => active && setOrder(ids),
      () => active && setOrder(null),
    );
    return () => {
      active = false;
    };
    // The order depends on the database and its first view, not on the row being shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, databaseId, viewKey]);
  const members = useQuery(api.members.mentionable, { workspaceId: database.workspaceId });
  const names = useMemo(() => cellMembers(members), [members]);
  const w = useWorkspace();
  const { remember } = useLastDatabaseChange(databaseId, w.me._id);
  const place = `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}`;
  const base = `${place}/databases/${databaseId}`;
  const navigate = useNavigate();
  // Edits to this row run one at a time, so an older change can't land after a newer one (DB-4).
  // The first edit still applies at once; only a second edit made while one is pending waits for it.
  const heading = useRef<HTMLDivElement>(null);
  const pending = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef<DatabaseRow | null | undefined>(row);
  useEffect(() => {
    latest.current = row;
  }, [row]);
  const run = (build: () => Values | null) => {
    const send = async () => {
      const values = build();
      if (!values) return;
      const { batchId, changed } = await update({ databaseId, edits: [{ rowId, values }] });
      if (changed) remember(batchId);
    };
    const job = pending.current === 0 ? send() : queue.current.then(send);
    pending.current += 1;
    const settled = job
      .catch((e) => toast.error(errorText(e)))
      .finally(() => {
        pending.current -= 1;
      });
    queue.current = settled;
    return settled;
  };
  if (row === undefined) return <PageSkeleton kind="record" />;
  // A row that was deleted, or is of another database: Not found on its own page, a short line in the peek.
  if (!row && !side) return <MissingDatabase database={database} />;
  if (!row)
    return (
      <div className="p-5 space-y-3">
        <p>Row unavailable</p>
        <Link to={base} className="text-primary text-base">
          Back to {database.name}
        </Link>
      </div>
    );
  const titleProperty = database.properties.find((p) => p.type === 'title')!;
  const titleText = displayValue(row.values[titleProperty.id]);
  const editable = data.canEdit && !database.conversion;
  const commitValue = (propertyId: string) => (value: CellValue) => {
    void run(() => ({ [propertyId]: value }));
  };
  // The server appends to the list, so uploads that finish together keep each other (DB-5).
  const uploadFiles = (property: Property) => (files: File[]) => {
    if (!pageId) return;
    void (async () => {
      const uploaded = await Promise.all(files.map((file) => uploadDocumentAttachment(pageId, file, getAccessToken)));
      const { batchId } = await appendFiles({
        databaseId,
        rowId,
        propertyId: property.id,
        storageIds: uploaded.map((a) => a.storageId),
      });
      remember(batchId);
    })().catch((e) => toast.error(errorText(e)));
  };
  const cell = (p: Property) => (
    <Cell
      key={p.id}
      wrap
      property={p}
      value={row.values[p.id]}
      relations={row.relations?.[p.id]}
      error={row.computedErrors?.[p.id]}
      editable={editable}
      members={names}
      commit={commitValue(p.id)}
      open={p.type === 'files' ? () => glideIntoView(document.getElementById(`attachments-${rowId}`)) : undefined}
      upload={p.type === 'files' && pageId ? uploadFiles(p) : undefined}
    />
  );
  const index = order ? order.indexOf(rowId) : -1;
  const prev = index > 0 ? order![index - 1] : undefined;
  const next = order && index >= 0 && index < order.length - 1 ? order[index + 1] : undefined;
  const stepLink = (id: string | undefined, label: string, icon: React.ReactNode) =>
    id ? (
      onOpenRow ? (
        <Hint label={label}>
          <Button size="icon-sm" variant="ghost" aria-label={label} onClick={() => onOpenRow(id as Id<'databaseRows'>)}>
            {icon}
          </Button>
        </Hint>
      ) : (
        <Hint label={label}>
          <Button size="icon-sm" variant="ghost" aria-label={label} render={<Link to={`${base}/rows/${id}`} />}>
            {icon}
          </Button>
        </Hint>
      )
    ) : (
      <Hint label={label}>
        <Button size="icon-sm" variant="ghost" aria-label={label} disabled>
          {icon}
        </Button>
      </Hint>
    );
  const stepper = order && index >= 0 && (
    <div className="flex shrink-0 items-center gap-0.5" aria-label="Row navigation">
      <span className="mr-1 font-mono text-xs text-muted-foreground tabular-nums max-sm:hidden">
        {index + 1} / {order.length}
      </span>
      {stepLink(prev, 'Previous row', <ChevronUp />)}
      {stepLink(next, 'Next row', <ChevronDown />)}
    </div>
  );
  const lead = leadProperty(database.properties);
  const canPin = editable;
  const pin = (id: string, pinned: boolean) =>
    void saveProperties({ databaseId, properties: withPin(database.properties, id, pinned) }).catch((e) =>
      toast.error(errorText(e)),
    );
  const block = (
    <PropertyBlock
      properties={database.properties}
      row={row}
      cell={cell}
      blank={blank}
      limit={!blank && (side || narrow) ? 8 : undefined}
      onPin={canPin ? pin : undefined}
    />
  );
  const title = (
    <RecordTitle
      key={rowId}
      value={titleText}
      readOnly={!editable}
      autoFocus={editable && focusTitle}
      onFinish={onFinishTitle}
      onSave={(text) => {
        if (text !== titleText) void run(() => ({ [titleProperty.id]: text }));
      }}
    />
  );
  const leadPill = lead && (
    <div className="record-lead" title={lead.name}>
      <span className="sr-only">{lead.name}: </span>
      {cell(lead)}
    </div>
  );
  const body = pageId ? (
    <Suspense
      fallback={
        <div className="grid gap-2 py-2" aria-hidden>
          <Skeleton className="h-2.5 w-4/5" />
          <Skeleton className="h-2.5 w-3/5" />
        </div>
      }
    >
      <section aria-label="Page body" className="record-body">
        <Editor
          key={`${pageId}:${generation}`}
          docId={pageId}
          workspaceId={database.workspaceId}
          editable={data.canEdit}
        />
      </section>
    </Suspense>
  ) : (
    <p className="text-sm text-muted-foreground">Preparing the page…</p>
  );
  const hasFiles = database.properties.some((p) => p.type === 'files');
  const up = { label: database.name, to: base };
  if (side)
    return (
      <div className="record-peek min-w-0">
        <PageBar up={up} title={titleText} under={heading}>
          {stepper}
          <Hint label="Open full page">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Open full page"
              render={<Link to={`${base}/rows/${rowId}`} />}
            >
              <Maximize2 />
            </Button>
          </Hint>
          <Hint label="Close">
            <SheetClose render={<Button size="icon-sm" variant="ghost" aria-label="Close" />}>
              <X />
            </SheetClose>
          </Hint>
        </PageBar>
        <div className="record-peek-content">
          <div ref={heading} className="space-y-3">
            {title}
            {leadPill}
          </div>
          {block}
          {body}
          {pageId && hasFiles && (
            <div id={`attachments-${rowId}`}>
              <DocumentAttachments docId={pageId} canEdit={data.canEdit} />
            </div>
          )}
          <CommentBox data={data} rowId={rowId} members={names} compact />
        </div>
      </div>
    );
  return (
    <div className="record-page min-w-0">
      <PageBar up={up} title={titleText || 'Untitled'} under={heading}>
        {stepper}
        {/* An archived row is gone from its page, so go to the database rather than show the row's Not found. */}
        {data.canEdit && <RowMenu databaseId={databaseId} row={row} onArchived={() => void navigate(base)} />}
      </PageBar>
      <PageBody width="full">
        {notice && (
          <p role="alert" className="mb-3 text-base text-danger-fg">
            {notice}
          </p>
        )}
        <div className="record-layout">
          <div ref={heading} className="record-head min-w-0 space-y-3">
            {title}
            {leadPill}
          </div>
          <aside aria-label="Record properties" className="record-rail min-w-0">
            {block}
          </aside>
          <div className="record-main min-w-0 space-y-10">
            {body}
            {pageId && (
              <div id={`attachments-${rowId}`}>
                <DocumentAttachments docId={pageId} canEdit={data.canEdit} />
              </div>
            )}
            <CommentBox data={data} rowId={rowId} members={names} />
            <Activity data={data} rowId={rowId} />
            {pageId && (
              <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                <Button size="sm" variant="ghost" onClick={() => setRevisions(!revisions)}>
                  <History />
                  {revisions ? 'Hide page revisions' : 'Page revisions'}
                </Button>
              </div>
            )}
            {revisions && page && (
              <RevisionHistory doc={page.doc} canEdit={data.canEdit} onRestored={() => setGeneration((g) => g + 1)} />
            )}
          </div>
        </div>
      </PageBody>
    </div>
  );
}

/** The title is shown once, in the body. A focused draft is never replaced by a live update (DB-12). */
function RecordTitle({
  value,
  readOnly,
  autoFocus,
  onSave,
  onFinish,
}: {
  value: string;
  readOnly: boolean;
  autoFocus: boolean;
  onSave: (text: string) => void;
  onFinish?: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (field.current && !focused.current) field.current.value = value;
  }, [value]);
  return (
    <Textarea
      variant="bare"
      ref={field}
      autoFocus={autoFocus}
      aria-label="Row name"
      rows={1}
      defaultValue={value}
      placeholder="Untitled"
      readOnly={readOnly}
      className="record-title min-w-0 rounded-md"
      onFocus={(event) => {
        focused.current = true;
        if (autoFocus) event.currentTarget.select();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !composing(event)) {
          event.preventDefault();
          event.currentTarget.blur();
        }
        if (event.key === 'Escape') {
          event.currentTarget.value = value;
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => {
        focused.current = false;
        const text = event.target.value.trim() || 'Untitled';
        if (text !== value && !readOnly) onSave(text);
        onFinish?.();
      }}
    />
  );
}

/**
 * The row's properties as one compact list: pinned first, then filled ones in property order. Empty
 * ones fold behind "Show N empty", and automatic ones sit in Advanced. With a limit (the peek, narrow
 * screens) the filled list is cut short, so the page body stays near the top.
 */
function PropertyBlock({
  properties,
  row,
  cell,
  blank,
  limit,
  onPin,
}: {
  properties: Property[];
  row: DatabaseRow;
  cell: (p: Property) => React.ReactNode;
  /** Just added: every property is shown, in order, to be filled in. */
  blank?: boolean;
  limit?: number;
  onPin?: (id: string, pinned: boolean) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const { pinned, filled, empty, advanced: automaticProps } = recordBlock(properties, row.values, blank);
  const cut = limit !== undefined && !showAll && filled.length > limit;
  const shown = cut ? filled.slice(0, limit) : filled;
  const item = (p: Property) => {
    const isPin = isPinned(p);
    return (
      <div key={p.id} className="record-prop">
        <dt className="record-prop-label" title={p.name}>
          <PropertyIcon type={p.type} />
          <span className="truncate">{p.name}</span>
        </dt>
        <dd className="record-prop-value">{cell(p)}</dd>
        {onPin && (
          <Hint label={isPin ? 'Unpin' : 'Pin to the top'}>
            <Button
              variant="ghost"
              size="icon-xs"
              className="record-pin"
              data-pinned={isPin || undefined}
              aria-label={isPin ? `Unpin ${p.name}` : `Pin ${p.name} to the top`}
              onClick={() => onPin(p.id, !isPin)}
            >
              {isPin ? <PinOff aria-hidden /> : <Pin aria-hidden />}
            </Button>
          </Hint>
        )}
      </div>
    );
  };
  return (
    <div className="record-block">
      {pinned.length > 0 && (
        <dl className="record-props record-props-pinned" aria-label="Pinned properties">
          {pinned.map(item)}
        </dl>
      )}
      {shown.length > 0 && (
        <dl className="record-props" aria-label="Properties">
          {shown.map(item)}
        </dl>
      )}
      {showEmpty && empty.length > 0 && (
        <dl className="record-props" aria-label="Empty properties">
          {empty.map(item)}
        </dl>
      )}
      <div className="record-folds">
        {cut && (
          <Button variant="ghost" size="sm" className="record-fold" onClick={() => setShowAll(true)}>
            <ChevronDown aria-hidden />
            Show {filled.length - shown.length} more
          </Button>
        )}
        {limit !== undefined && showAll && filled.length > limit && (
          <Button variant="ghost" size="sm" className="record-fold" onClick={() => setShowAll(false)}>
            <ChevronUp aria-hidden />
            Show fewer
          </Button>
        )}
        {empty.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="record-fold"
            aria-expanded={showEmpty}
            onClick={() => setShowEmpty(!showEmpty)}
          >
            <ChevronRight className={showEmpty ? 'rotate-90' : ''} aria-hidden />
            {showEmpty ? 'Hide empty' : `Show ${empty.length} empty`}
          </Button>
        )}
        {automaticProps.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="record-fold"
            aria-expanded={advanced}
            onClick={() => setAdvanced(!advanced)}
          >
            <ChevronRight className={advanced ? 'rotate-90' : ''} aria-hidden />
            Advanced
            <span className="text-muted-foreground tabular-nums">{automaticProps.length}</span>
          </Button>
        )}
      </div>
      {advanced && automaticProps.length > 0 && (
        <dl className="record-props" aria-label="Advanced properties">
          {automaticProps.map(item)}
        </dl>
      )}
    </div>
  );
}

type Change = {
  _id: string;
  propertyId: string;
  before: CellValue;
  after: CellValue;
  author: string;
  at: number;
  batchId: string;
  undoneBy?: string;
  /** Rows the change's batch touched; Undo reverts all of them. */
  batchRows: number;
  batchMore: boolean;
};

function Activity({ data, rowId }: { data: RowData; rowId: Id<'databaseRows'> }) {
  const [cursor, setCursor] = useState<string>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const [confirming, setConfirming] = useState<Change | null>(null);
  const records = useQuery(api.databases.history, { databaseId: data.database._id, rowId, cursor });
  const undo = useMutation(api.databases.undo);
  const { me } = useWorkspace();
  const { forget } = useLastDatabaseChange(data.database._id, me._id);
  const revert = async (c: Change) => {
    const undoId = crypto.randomUUID();
    let next: string | undefined;
    let conflicts = 0;
    do {
      const r = await undo({ databaseId: data.database._id, batchId: c.batchId, cursor: next, undoId });
      next = r.cursor ?? undefined;
      conflicts += r.conflicts;
    } while (next);
    forget(c.batchId);
    toast.success(conflicts ? `Undone. ${conflicts} later changes kept.` : 'Undone');
  };
  return (
    <section className="space-y-3" aria-labelledby="record-activity">
      <h2 id="record-activity" className="record-section-title">
        Activity
      </h2>
      <ol className="space-y-3">
        {records?.page.map((c: Change) => {
          const property = data.database.properties.find((p) => p.id === c.propertyId);
          const label =
            property?.name ??
            (c.propertyId === '__created'
              ? 'Row created'
              : c.propertyId === '__archived'
                ? 'Archived'
                : c.propertyId === '__order'
                  ? 'Order'
                  : 'Removed property');
          const wording = undoLabel(c);
          return (
            <li key={c._id} className="record-activity-item">
              <span className="record-activity-dot" aria-hidden />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm">
                  <span className="font-medium">{label}</span>
                  {c.propertyId !== '__created' && property && (
                    <span className="text-muted-foreground">
                      {' '}
                      · from {presentValue(c.before, property) || 'Empty'} to {presentValue(c.after, property) || 'Empty'}
                    </span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {c.author} · {formatStamp(c.at)}
                  {wording.note && ` · ${wording.note}`}
                </p>
                {data.canEdit && !c.undoneBy && (
                  <Button
                    variant="link"
                    size="xs"
                    className="h-auto px-0"
                    onClick={() => {
                      if (wording.note) setConfirming(c);
                      else void revert(c).catch((e) => toast.error(errorText(e)));
                    }}
                  >
                    {wording.button}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {records && records.page.length === 0 && <p className="text-sm text-muted-foreground">No changes yet.</p>}
      {(previous.length > 0 || (records && !records.isDone)) && (
        <div className="flex gap-2">
          {previous.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setCursor(previous[previous.length - 1]);
                setPrevious(previous.slice(0, -1));
              }}
            >
              Newer changes
            </Button>
          )}
          {records && !records.isDone && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPrevious([...previous, cursor]);
                setCursor(records.continueCursor);
              }}
            >
              Earlier changes
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={!!confirming}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={confirming ? `${undoLabel(confirming).button}?` : 'Undo'}
        description={
          confirming
            ? `This change was made to ${confirming.batchRows.toLocaleString('en-IN')}${confirming.batchMore ? '+' : ''} rows at once, for example by an import or a bulk edit. Undo reverts it on every one of those rows, not only this one. Later edits are kept.`
            : ''
        }
        confirmLabel={confirming ? undoLabel(confirming).button : 'Undo'}
        destructive
        onConfirm={async () => {
          if (confirming) await revert(confirming);
          setConfirming(null);
        }}
      />
    </section>
  );
}

function CommentBox({
  data,
  rowId,
  members,
  compact = false,
}: {
  data: RowData;
  rowId: Id<'databaseRows'>;
  members: CellMember[];
  compact?: boolean;
}) {
  const w = useWorkspace();
  const client = useConvex();
  // Kept as a chat message being written is, so closing the row does not cost it.
  const draft = chatDraftKey(client.homeId, w.me._id, rowId);
  const [body, setBody] = useState(() => readChatDraft(draft)?.text ?? '');
  const write = (text: string) => {
    setBody(text);
    writeChatDraft(draft, { text, question: false, mentions: [], unsent: [] });
  };
  const [cursor, setCursor] = useState<string>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const args = { databaseId: data.database._id, rowId };
  const comments = useQuery(api.databasePages.comments, { ...args, cursor });
  const add = useMutation(api.databasePages.comment);
  const remove = useMutation(api.databasePages.removeComment);
  // Removing asks first, as deleting a chat message does: it goes for everyone.
  const [removing, setRemoving] = useState<{ id: Id<'databaseComments'>; line: string; open: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = `record-comments-${rowId}`;
  return (
    <section className="space-y-4" aria-labelledby={heading}>
      <h2 id={heading} className="record-section-title">
        Comments
      </h2>
      {data.canComment && (
        <form
          data-field-frame
          data-toast-clear
          className="record-composer"
          onSubmit={async (e) => {
            e.preventDefault();
            const submitted = body;
            setBusy(true);
            try {
              await add({ ...args, body: submitted });
              // Keep text typed while the request was in flight (DB-15).
              setBody((current) => (current === submitted ? '' : current));
              if (readChatDraft(draft)?.text === submitted) clearChatDraft(draft);
              setCursor(undefined);
              // Posting resets to the newest page, so the older-page history goes too (DB-25).
              setPrevious([]);
            } catch (error) {
              toast.error(errorText(error));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className="sr-only" htmlFor={`comment-${rowId}`}>
            {compact ? 'Comment on this row' : 'Write a comment'}
          </label>
          <Textarea
            variant="bare"
            id={`comment-${rowId}`}
            placeholder={compact ? 'Write a comment' : 'Add a comment'}
            rows={compact ? 1 : 2}
            className="record-textarea"
            maxLength={10000}
            value={body}
            onChange={(e) => write(e.target.value)}
          />
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={busy || !body.trim()}>
              Comment
            </Button>
          </div>
        </form>
      )}
      {comments && comments.page.length === 0 && !data.canComment && (
        <p className="text-sm text-muted-foreground">No comments yet.</p>
      )}
      {comments?.page.map(
        (c: {
          _id: Id<'databaseComments'>;
          body: string;
          author: string;
          by: string;
          _creationTime: number;
          canRemove: boolean;
        }) => {
          // The author is found by id, so two members with one name keep their own picture.
          const who = members.find((m) => m.id === c.by);
          return (
            <article className="record-comment" key={c._id}>
              <Avatar name={c.author} url={who?.url} agent={who?.agent} size="md" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {c.author}
                  <span className="ml-2 text-xs font-normal text-muted-foreground">{formatStamp(c._creationTime)}</span>
                </p>
                <div className="text-sm leading-5">
                  <Markdown body={c.body} />
                </div>
                {c.canRemove && (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-haspopup="dialog"
                    className="mt-1 -ml-2 text-muted-foreground hover:text-danger-fg"
                    onClick={(e) => {
                      // Safari does not focus a tapped button, and the question returns the focus to it.
                      e.currentTarget.focus({ preventScroll: true });
                      setRemoving({ id: c._id, line: firstLine(c.body), open: true });
                    }}
                  >
                    Remove comment
                  </Button>
                )}
              </div>
            </article>
          );
        },
      )}
      {(previous.length > 0 || (comments && !comments.isDone)) && (
        <div className="flex gap-2">
          {previous.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setCursor(previous[previous.length - 1]);
                setPrevious(previous.slice(0, -1));
              }}
            >
              Newer comments
            </Button>
          )}
          {comments && !comments.isDone && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPrevious([...previous, cursor]);
                setCursor(comments.continueCursor);
              }}
            >
              Earlier comments
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={!!removing?.open}
        onOpenChange={(open) => !open && setRemoving((r) => r && { ...r, open: false })}
        title="Remove this comment?"
        description={
          <>
            {removing?.line && (
              <span className="mb-2 block rounded-md bg-muted px-2.5 py-1.5 break-words text-foreground">
                “{removing.line}”
              </span>
            )}
            It goes for everyone, and this can’t be undone.
          </>
        }
        confirmLabel="Remove"
        destructive
        onConfirm={() => removing && remove({ commentId: removing.id })}
      />
    </section>
  );
}
