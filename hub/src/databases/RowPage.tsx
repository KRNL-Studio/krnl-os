import { lazy, Suspense, useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { useAuth } from '@workos-inc/authkit-react';
import '@blocknote/shadcn/style.css';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { Markdown } from '@/chat/Markdown';
import { DocumentAttachments } from '@/knowledge/DocumentAttachments';
import { RevisionHistory } from '@/knowledge/DocumentDetails';
import { uploadDocumentAttachment } from '@/knowledge/attachments';
import { errorText } from '@/lib/errors';
import { Cell } from './Cell';
import { RowMenu } from './Subitems';
import { displayValue, type CellValue, type DatabaseRow, type Values } from '../../shared/databases';

const Editor = lazy(() => import('@/docs/DocEditor').then((m) => ({ default: m.DocEditor })));
export type RowData = { database: Doc<'databases'>; canEdit: boolean; canComment: boolean };
export function RowPage() {
  const { databaseId, rowId } = useParams();
  const data = useQuery(api.databases.get, { databaseId: databaseId as Id<'databases'> }) as RowData | undefined;
  if (!data) return <PageHeader title="Opening row…" />;
  return <RowContent key={rowId} data={data} rowId={rowId as Id<'databaseRows'>} />;
}
export function RowContent({
  data,
  rowId,
  side = false,
}: {
  data: RowData;
  rowId: Id<'databaseRows'>;
  side?: boolean;
}) {
  const { database } = data;
  const databaseId = database._id;
  const row: DatabaseRow | null | undefined = useQuery(api.databases.row, { databaseId, rowId });
  const ensure = useMutation(api.databases.ensurePage);
  const { getAccessToken } = useAuth();
  const [opened, setOpened] = useState<Id<'docs'>>();
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState(false);
  const [revisions, setRevisions] = useState(false);
  const [generation, setGeneration] = useState(0);
  const pageId = (row?.pageId as Id<'docs'> | undefined) ?? opened;
  const page = useQuery(api.docs.get, pageId ? { docId: pageId } : 'skip');
  const update = useMutation(api.databases.rowsUpdate).withOptimisticUpdate((store, args) => {
    const cached = store.getQuery(api.databases.row, { databaseId, rowId });
    if (cached)
      store.setQuery(
        api.databases.row,
        { databaseId, rowId },
        { ...cached, values: { ...cached.values, ...args.edits[0].values } },
      );
  });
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
  const members = useQuery(api.members.list, { workspaceId: database.workspaceId });
  const names = (members ?? []).map((m) => ({ id: m.member._id, name: m.member.name }));
  const w = useWorkspace();
  const place = `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}`;
  const base = `${place}/databases/${databaseId}`;
  if (row === undefined) return <p className="p-5 text-base text-muted-foreground">Opening row…</p>;
  if (!row)
    return (
      <div className="p-5 space-y-3">
        <p>Row unavailable</p>
        <Link to={base} className="text-primary text-base">
          Back to {database.name}
        </Link>
      </div>
    );
  const title = database.properties.find((p) => p.type === 'title')!;
  const edit = (values: Values) => {
    void update({ databaseId, edits: [{ rowId, values }] }).catch((e) => toast.error(errorText(e)));
  };
  const propertyRow = (p: typeof title) => (
    <div key={p.id} className="flex items-center gap-3 min-h-11">
      <span className="w-28 shrink-0 text-base text-muted-foreground" title={p.name}>
        {p.name}
      </span>
      <div className="db-property-value flex-1 min-w-0 relative p-2 rounded">
        <Cell
          property={p}
          value={row.values[p.id]}
          relations={row.relations?.[p.id]}
          error={row.computedErrors?.[p.id]}
          editable={data.canEdit && !database.conversion}
          members={names}
          commit={(value) => edit({ [p.id]: value })}
          open={
            p.type === 'files'
              ? () => document.getElementById(`attachments-${rowId}`)?.scrollIntoView({ behavior: 'smooth' })
              : undefined
          }
          upload={
            pageId
              ? (files) => {
                  void (async () => {
                    const uploaded = await Promise.all(
                      files.map((file) => uploadDocumentAttachment(pageId, file, getAccessToken)),
                    );
                    const value = row.values[p.id];
                    edit({
                      [p.id]: [...(Array.isArray(value) ? value : []), ...uploaded.map((a) => a.storageId)],
                    });
                  })().catch((e) => toast.error(errorText(e)));
                }
              : undefined
          }
        />
      </div>
    </div>
  );
  return (
    <div className="min-w-0">
      <PageHeader
        title={displayValue(row.values[title.id]) || 'Untitled'}
        trail={
          side
            ? undefined
            : [
                homeCrumb(w, database.projectId),
                { label: 'Knowledge', to: `${place}/docs` },
                { label: database.name, to: base },
                { label: displayValue(row.values[title.id]) || 'Untitled' },
              ]
        }
      >
        {side && (
          <Button size="sm" variant="ghost" render={<Link to={`${base}/rows/${rowId}`} />}>
            Open full page
          </Button>
        )}
      </PageHeader>
      <div className="db-row-body mx-auto w-full max-w-5xl px-5 py-4 space-y-4">
        <textarea
          aria-label="Row name"
          rows={1}
          title={displayValue(row.values[title.id])}
          key={displayValue(row.values[title.id])}
          defaultValue={displayValue(row.values[title.id])}
          placeholder="Untitled"
          readOnly={!data.canEdit || !!database.conversion}
          className="db-row-title w-full min-w-0 bg-transparent font-semibold tracking-tight outline-none"
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              event.currentTarget.blur();
            }
            if (event.key === 'Escape') {
              event.currentTarget.value = displayValue(row.values[title.id]);
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => {
            if (event.target.value !== row.values[title.id]) edit({ [title.id]: event.target.value });
          }}
        />
        <div className="space-y-2">
          {database.properties
            .filter(
              (p) =>
                p.type !== 'title' &&
                !['created_time', 'created_by', 'edited_time', 'edited_by', 'unique_id'].includes(p.type),
            )
            .map(propertyRow)}
          <details className="db-system-properties">
            <summary className="cursor-pointer py-2 text-base text-muted-foreground">Show more</summary>
            {database.properties
              .filter((p) => ['created_time', 'created_by', 'edited_time', 'edited_by', 'unique_id'].includes(p.type))
              .map(propertyRow)}
          </details>
        </div>
        {notice && (
          <p role="alert" className="text-base text-destructive">
            {notice}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" onClick={() => setHistory(!history)}>
            {history ? 'Hide cell history' : 'Cell history'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRevisions(!revisions)}>
            {revisions ? 'Hide revisions' : 'Page revisions'}
          </Button>
          {data.canEdit && <RowMenu databaseId={databaseId} row={row} />}
        </div>
        {history && <CellHistory data={data} rowId={rowId} />}
        {revisions && page && (
          <RevisionHistory doc={page.doc} canEdit={data.canEdit} onRestored={() => setGeneration((g) => g + 1)} />
        )}
      </div>
      <div className="db-row-notes mx-auto w-full max-w-5xl">
        {pageId ? (
          <Suspense fallback={<p className="p-5 text-base text-muted-foreground">Opening editor…</p>}>
            <Editor
              key={`${pageId}:${generation}`}
              docId={pageId}
              workspaceId={database.workspaceId}
              editable={data.canEdit}
            />
          </Suspense>
        ) : (
          <p className="p-5 text-base text-muted-foreground">Preparing notes…</p>
        )}
      </div>
      <div className="mx-auto w-full max-w-5xl p-5" id={`attachments-${rowId}`}>
        {pageId && <DocumentAttachments docId={pageId} canEdit={data.canEdit} />}
        <Comments data={data} rowId={rowId} />
      </div>
    </div>
  );
}
function CellHistory({ data, rowId }: { data: RowData; rowId: Id<'databaseRows'> }) {
  const [cursor, setCursor] = useState<string>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const records = useQuery(api.databases.history, { databaseId: data.database._id, rowId, cursor });
  const undo = useMutation(api.databases.undo);
  return (
    <section className="border rounded-lg p-3 space-y-3" aria-label="Cell history">
      <h3 className="font-medium text-base">Cell history</h3>
      {records?.page.map(
        (c: {
          _id: string;
          propertyId: string;
          before: CellValue;
          after: CellValue;
          author: string;
          at: number;
          batchId: string;
          undoneBy?: string;
        }) => {
          const property = data.database.properties.find((p) => p.id === c.propertyId);
          return (
            <div className="text-xs border-b pb-2" key={c._id}>
              <p className="font-medium">
                {property?.name ??
                  (c.propertyId === '__created'
                    ? 'Row created'
                    : c.propertyId === '__archived'
                      ? 'Archived'
                      : c.propertyId === '__order'
                        ? 'Order'
                        : 'Removed property')}
              </p>
              {c.propertyId !== '__created' && (
                <p className="break-words">
                  {displayValue(c.before, property) || 'Empty'} → {displayValue(c.after, property) || 'Empty'}
                </p>
              )}
              <p className="text-muted-foreground">
                {c.author} · {new Date(c.at).toLocaleString()}
              </p>
              {data.canEdit && !c.undoneBy && (
                <button
                  className="text-primary mt-1"
                  onClick={async () => {
                    try {
                      const undoId = crypto.randomUUID();
                      let next: string | undefined;
                      let conflicts = 0;
                      do {
                        const r = await undo({
                          databaseId: data.database._id,
                          batchId: c.batchId,
                          cursor: next,
                          undoId,
                        });
                        next = r.cursor ?? undefined;
                        conflicts += r.conflicts;
                      } while (next);
                      toast.success(conflicts ? `Undone. ${conflicts} later changes kept.` : 'Batch undone');
                    } catch (e) {
                      toast.error(errorText(e));
                    }
                  }}
                >
                  Undo this batch
                </button>
              )}
            </div>
          );
        },
      )}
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
    </section>
  );
}
function Comments({ data, rowId }: { data: RowData; rowId: Id<'databaseRows'> }) {
  const [body, setBody] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const args = { databaseId: data.database._id, rowId };
  const comments = useQuery(api.databasePages.comments, { ...args, cursor });
  const add = useMutation(api.databasePages.comment);
  const remove = useMutation(api.databasePages.removeComment);
  const [busy, setBusy] = useState(false);
  return (
    <section className="mt-6 space-y-3" aria-label="Row comments">
      <h3 className="font-medium text-base">Comments</h3>
      {data.canComment && (
        <form
          className="space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await add({ ...args, body });
              setBody('');
              setCursor(undefined);
            } catch (error) {
              toast.error(errorText(error));
            } finally {
              setBusy(false);
            }
          }}
        >
          <textarea
            aria-label="Write a comment"
            placeholder="Write a comment…"
            className="w-full rounded border bg-background p-2 text-base"
            maxLength={10000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <Button type="submit" size="sm" disabled={busy || !body.trim()}>
            Comment
          </Button>
        </form>
      )}
      {comments?.page.map(
        (c: {
          _id: Id<'databaseComments'>;
          body: string;
          author: string;
          _creationTime: number;
          canRemove: boolean;
        }) => (
          <article className="border-t pt-3 text-base" key={c._id}>
            <p className="text-xs text-muted-foreground mb-1">
              {c.author} · {new Date(c._creationTime).toLocaleString()}
            </p>
            <Markdown body={c.body} />
            {c.canRemove && (
              <button
                className="text-xs text-muted-foreground mt-2"
                onClick={() => void remove({ commentId: c._id }).catch((e) => toast.error(errorText(e)))}
              >
                Remove comment
              </button>
            )}
          </article>
        ),
      )}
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
    </section>
  );
}
