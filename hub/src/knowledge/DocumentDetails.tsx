import { useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { templates, statuses } from './templates';
import { documentUrl, isConflict, localDate } from './document';
import { PagePicker } from './PagePicker';
import { DocumentAttachments } from './DocumentAttachments';

type Details = {
  parent: Doc<'docs'> | null;
  successor?: Doc<'docs'> | null;
  children: Doc<'docs'>[];
  links: Doc<'docs'>[];
  backlinks: Doc<'docs'>[];
  linksComplete: boolean;
  outgoingComplete?: boolean;
  childrenComplete?: boolean;
  backlinksComplete?: boolean;
};
type Latest = { revision: number; baseVersion: number; markdown: string };
type Status = NonNullable<Doc<'docs'>['status']>;
const transitions: Record<Status, readonly Status[]> = {
  draft: ['draft', 'in_review'],
  in_review: ['draft', 'in_review', 'approved'],
  approved: ['approved', 'draft', 'superseded'],
  superseded: ['superseded', 'draft'],
};

export function DocumentDetails({
  doc,
  canEdit,
  onRestored,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  onRestored: () => void;
}) {
  const details = useQuery(api.knowledge.details, { docId: doc._id }) as Details | null | undefined;
  const move = useMutation(api.knowledge.move);
  const [history, setHistory] = useState(false);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setNotice('');
    try {
      await work();
      toast.success(message);
    } catch (error) {
      setNotice(errorText(error));
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const links = [
    {
      label: 'Child pages',
      docs: details?.children ?? [],
      complete: details?.childrenComplete ?? details?.linksComplete,
    },
    {
      label: 'Links from this page',
      docs: details?.links ?? [],
      complete: details?.outgoingComplete ?? details?.linksComplete,
    },
    {
      label: 'Links to this page',
      docs: details?.backlinks ?? [],
      complete: details?.backlinksComplete ?? details?.linksComplete,
    },
  ];
  return (
    <section aria-label="Document information" className="min-w-0">
      {details?.parent && (
        <p className="mb-3 break-words text-base text-muted-foreground">
          Parent:{' '}
          <Link className="underline" to={documentUrl(details.parent)}>
            {details.parent.title}
          </Link>
        </p>
      )}
      <div>
        <div>
          <MetadataForm key={doc._id} doc={doc} canEdit={canEdit} successor={details?.successor} />
        </div>
        {doc.sourceUrl && /^https?:\/\//i.test(doc.sourceUrl) && (
          <a href={doc.sourceUrl} target="_blank" rel="noreferrer" className="mt-3 block break-words text-base underline">
            Original source
          </a>
        )}
        {doc.reviewedAt !== undefined && (
          <p className="mt-2 text-xs text-muted-foreground">Reviewed {new Date(doc.reviewedAt).toLocaleDateString()}</p>
        )}
      </div>
      <div className="mt-5 flex flex-wrap gap-2 border-t pt-4">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setHistory((value) => !value)}
          aria-expanded={history}
          aria-controls="document-history"
        >
          {history ? 'Hide history' : 'Revision history'}
        </Button>
        {canEdit && !doc.databaseRowId && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setPicker((value) => !value)}
            aria-expanded={picker}
          >
            {picker ? 'Cancel move' : 'Move page'}
          </Button>
        )}
        {canEdit && doc.parentId && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(() => move({ docId: doc._id, parentId: null }), 'Moved to top level')}
          >
            Move to top level
          </Button>
        )}
      </div>
      {notice && (
        <p role="alert" className="mt-2 text-base text-destructive">
          {notice}
        </p>
      )}
      {picker && (
        <div className="mt-3 border-t pt-3">
          <PagePicker
            workspaceId={doc.workspaceId}
            projectId={doc.projectId}
            sameProject
            excludeId={doc._id}
            label="Choose a parent page"
            disabled={busy}
            onSelect={(hit) =>
              void run(async () => {
                await move({ docId: doc._id, parentId: hit.id as Id<'docs'> });
                setPicker(false);
              }, 'Page moved')
            }
          />
          <p className="mt-2 text-xs text-muted-foreground">
            {doc.projectId ? 'Choose a parent in this project.' : 'Choose a parent in this workspace.'} The page will
            use its parent’s folder and access.
          </p>
        </div>
      )}
      {history && (
        <div id="document-history" className="mt-3 border-t pt-3">
          <RevisionHistory key={doc._id} doc={doc} canEdit={canEdit} onRestored={onRestored} />
        </div>
      )}
      <details className="mt-5 border-t pt-4">
        <summary className="cursor-pointer text-base">Links and child pages</summary>
        {details === undefined ? (
          <p className="mt-2 text-base text-muted-foreground">Loading links and child pages…</p>
        ) : details === null ? (
          <p className="mt-2 text-base text-muted-foreground">Links and child pages are unavailable.</p>
        ) : (
          <div className="mt-3 space-y-4">
            {links.map((group) => (
              <div key={group.label} className="min-w-0">
                <h3 className="text-xs font-medium text-muted-foreground">{group.label}</h3>
                {group.docs.length ? (
                  group.docs.map((item) => (
                    <Link
                      key={item._id}
                      to={documentUrl(item)}
                      className="block break-words rounded px-2 py-1 text-base hover:bg-muted"
                    >
                      {item.title}
                    </Link>
                  ))
                ) : (
                  <p className="px-2 py-1 text-xs text-muted-foreground">None</p>
                )}
                {group.complete === false && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Showing the first accessible pages. Search the library for more.
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </details>
      <DocumentAttachments docId={doc._id} canEdit={canEdit} />
    </section>
  );
}

function fieldsOf(doc: Doc<'docs'>) {
  return {
    docType: doc.docType ?? 'note',
    status: doc.status ?? 'draft',
    tags: doc.tags?.join(', ') ?? '',
    review: localDate(doc.reviewDueAt),
    source: doc.sourceUrl ?? '',
    successor: doc.supersededBy ?? '',
  };
}

function MetadataForm({
  doc,
  canEdit,
  successor,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  successor?: Doc<'docs'> | null;
}) {
  const metadata = useMutation(api.knowledge.updateMetadata);
  const [fields, setFields] = useState(() => fieldsOf(doc));
  const [baseline, setBaseline] = useState(() => JSON.stringify(fieldsOf(doc)));
  // The details version this form was loaded at; a save from an older one is refused by the server.
  const [metadataVersion, setMetadataVersion] = useState(doc.metadataVersion ?? 0);
  const [choosingSuccessor, setChoosingSuccessor] = useState(false);
  const [successorTitle, setSuccessorTitle] = useState('');
  const [transitionRevision, setTransitionRevision] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const serverKey = JSON.stringify(fieldsOf(doc));
  const formKey = JSON.stringify(fields);
  const dirty = formKey !== baseline;
  const currentVersion = doc.metadataVersion ?? 0;
  if ((baseline !== serverKey || metadataVersion !== currentVersion) && (!dirty || formKey === serverKey)) {
    setFields(fieldsOf(doc));
    setBaseline(serverKey);
    setMetadataVersion(currentVersion);
  }
  const permitted = transitions[doc.status ?? 'draft'];
  const set = <K extends keyof typeof fields>(key: K, value: (typeof fields)[K]) =>
    setFields((current) => ({ ...current, [key]: value }));
  return (
    <form
      className="grid min-w-0 gap-3 sm:grid-cols-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (fields.status === 'superseded' && !fields.successor) {
          setNotice('Choose the page that supersedes this document.');
          setChoosingSuccessor(true);
          return;
        }
        setBusy(true);
        setNotice('');
        const tagsChanged = fields.tags !== (doc.tags?.join(', ') ?? '');
        const tagValues = tagsChanged
          ? [
              ...new Set(
                fields.tags
                  .split(',')
                  .map((tag) => tag.trim())
                  .filter(Boolean),
              ),
            ]
          : (doc.tags ?? []);
        const normalized = {
          ...fields,
          tags: tagsChanged ? tagValues.join(', ') : fields.tags,
          source: fields.source.trim(),
        };
        try {
          const saved = await metadata({
            docId: doc._id,
            expectedMetadataVersion: metadataVersion,
            docType: normalized.docType,
            ...(normalized.status !== (doc.status ?? 'draft')
              ? { status: normalized.status, expectedRevision: transitionRevision ?? doc.revision ?? 0 }
              : {}),
            tags: tagValues,
            sourceUrl: normalized.source || null,
            reviewDueAt:
              normalized.review === localDate(doc.reviewDueAt)
                ? (doc.reviewDueAt ?? null)
                : normalized.review
                  ? new Date(`${normalized.review}T00:00:00`).getTime()
                  : null,
            supersededBy: normalized.successor ? (normalized.successor as Id<'docs'>) : null,
          });
          setMetadataVersion(saved.metadataVersion);
          setFields(normalized);
          toast.success('Details saved');
        } catch (error) {
          if (isConflict(error)) {
            // Someone else saved these details (or the content) since this form loaded: show their values
            // rather than submitting this form's stale ones again.
            setFields(fieldsOf(doc));
            setBaseline(JSON.stringify(fieldsOf(doc)));
            setMetadataVersion(doc.metadataVersion ?? 0);
            setTransitionRevision(undefined);
            setNotice(
              'These details changed while you were editing them. Your unsaved changes were not saved; review the current details and make your change again.',
            );
          } else setNotice(errorText(error));
          toast.error(errorText(error));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="grid min-w-0 gap-1 text-xs">
        Type
        <select
          aria-label="Type"
          disabled={!canEdit || busy}
          value={fields.docType}
          onChange={(event) => set('docType', event.target.value as typeof fields.docType)}
          className="h-9 min-w-0 rounded-md border bg-background px-2 text-base"
        >
          {Object.entries(templates).map(([key, template]) => (
            <option key={key} value={key}>
              {template.label}
            </option>
          ))}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        Status
        <select
          aria-label="Status"
          disabled={!canEdit || busy}
          value={fields.status}
          onChange={(event) => {
            set('status', event.target.value as Status);
            setTransitionRevision(doc.revision ?? 0);
            if (event.target.value === 'superseded' && !fields.successor) setChoosingSuccessor(true);
          }}
          className="h-9 min-w-0 rounded-md border bg-background px-2 text-base"
        >
          {statuses.map((status) => (
            <option key={status} value={status} disabled={!permitted.includes(status)}>
              {status.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase())}
            </option>
          ))}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        Tags
        <Input
          aria-label="Tags"
          aria-describedby="document-tags-hint"
          disabled={busy}
          readOnly={!canEdit}
          value={fields.tags}
          onChange={(event) => set('tags', event.target.value)}
          placeholder="Comma-separated tags"
        />
        <span id="document-tags-hint" className="text-muted-foreground">
          Separate each tag with a comma.
        </span>
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        Review due
        <Input
          disabled={busy}
          type="date"
          readOnly={!canEdit}
          value={fields.review}
          onChange={(event) => set('review', event.target.value)}
        />
      </label>
      <label className="grid min-w-0 gap-1 text-xs sm:col-span-2">
        Source URL
        <Input
          disabled={busy}
          type="url"
          readOnly={!canEdit}
          value={fields.source}
          onChange={(event) => set('source', event.target.value)}
          placeholder="https://…"
        />
      </label>
      {(fields.status === 'superseded' || fields.successor) && (
        <div className="min-w-0 sm:col-span-2">
          <p className="text-xs">Successor page</p>
          {fields.successor ? (
            <p className="mt-1 break-words text-base">
              {successor?._id === fields.successor ? (
                <Link className="underline" to={documentUrl(successor)}>
                  {successor.title}
                </Link>
              ) : (
                successorTitle || 'A successor is selected.'
              )}
            </p>
          ) : (
            <p className="mt-1 text-base text-muted-foreground">Choose the current page that replaces this document.</p>
          )}
          {canEdit && (
            <div className="mt-2 flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setChoosingSuccessor((value) => !value)}
              >
                Choose successor
              </Button>
              {fields.successor && fields.status !== 'superseded' && (
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => set('successor', '')}>
                  Clear successor
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {choosingSuccessor && canEdit && (
        <div className="rounded border p-3 sm:col-span-2">
          <PagePicker
            workspaceId={doc.workspaceId}
            excludeId={doc._id}
            disabled={busy}
            label="Find the successor page"
            onSelect={(hit) => {
              set('successor', hit.id as Id<'docs'>);
              setSuccessorTitle(hit.title);
              setChoosingSuccessor(false);
            }}
          />
        </div>
      )}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <Button type="submit" size="sm" variant="outline" disabled={busy || !dirty}>
            {busy ? 'Saving…' : 'Save details'}
          </Button>
        </div>
      )}
      {dirty && baseline !== serverKey && (
        <div className="sm:col-span-2">
          <p className="text-xs text-muted-foreground">
            This information changed elsewhere. Your unsaved fields are still shown.
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setFields(fieldsOf(doc));
              setBaseline(serverKey);
            }}
          >
            Load latest information
          </Button>
        </div>
      )}
      {notice && (
        <p role="alert" className="text-base text-destructive sm:col-span-2">
          {notice}
        </p>
      )}
    </form>
  );
}

export function RevisionHistory({ doc, canEdit, onRestored }: { doc: Doc<'docs'>; canEdit: boolean; onRestored: () => void }) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const revisions = useQuery(api.knowledge.revisions, { docId: doc._id, paginationOpts: { numItems: 20, cursor } });
  const restore = useAction(api.docs.restore);
  const exportPage = useAction(api.knowledge.exportPage);
  const [selected, setSelected] = useState<number | null>(null);
  const snapshot = useQuery(api.docs.revision, selected === null ? 'skip' : { docId: doc._id, revision: selected });
  const [restoring, setRestoring] = useState(false);
  const [latest, setLatest] = useState<Latest | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const openRestore = async (revision: number) => {
    setSelected(revision);
    setRestoring(true);
    setLatest(null);
    setBusy(true);
    setNotice('');
    try {
      setLatest(await exportPage({ docId: doc._id }));
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div aria-label="Revision history">
      <h3 className="mb-2 text-base font-medium">Revision history</h3>
      {revisions === undefined ? (
        <p className="text-base text-muted-foreground">Loading history…</p>
      ) : !revisions.page.length ? (
        <p className="text-base text-muted-foreground">No revisions yet. The next edit saves the current version first.</p>
      ) : (
        <ul className="space-y-2">
          {revisions.page.map((revision) => (
            <li key={revision._id}>
              <details className="border-t py-2">
                <summary className="cursor-pointer break-words text-base">
                  <span>Revision {revision.revision}</span>{' '}
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {new Date(revision.createdAt).toLocaleString()}
                    {revision.createdByLabel ? ` by ${revision.createdByLabel}` : ''}
                  </span>
                  {revision.reason && (
                    <span className="mt-1 block text-xs text-muted-foreground">{revision.reason}</span>
                  )}
                </summary>
                <pre className="my-2 max-h-60 overflow-auto whitespace-pre-wrap break-words font-sans text-xs">
                  {revision.excerpt || 'No text excerpt in this revision.'}
                </pre>
                {revision.blockCount > 0 && (
                  <p className="mb-2 text-xs text-muted-foreground">
                    Formatting is preserved when this revision is restored.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setSelected(revision.revision);
                      setRestoring(false);
                      setLatest(null);
                      setNotice('');
                    }}
                  >
                    Preview revision
                  </Button>
                  {canEdit && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void openRestore(revision.revision)}
                    >
                      Restore this revision
                    </Button>
                  )}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {(previous.length > 0 || (revisions && !revisions.isDone)) && (
        <nav className="mt-3 flex justify-between gap-2" aria-label="Revision pagination">
          <Button
            size="sm"
            variant="outline"
            disabled={!previous.length || !revisions}
            onClick={() => {
              setCursor(previous[previous.length - 1]);
              setPrevious((items) => items.slice(0, -1));
            }}
          >
            Newer revisions
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!revisions || revisions.isDone}
            onClick={() => {
              if (revisions) {
                setPrevious((items) => [...items, cursor]);
                setCursor(revisions.continueCursor);
              }
            }}
          >
            Older revisions
          </Button>
        </nav>
      )}
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setSelected(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {restoring ? 'Restore' : 'Preview'} revision {selected}
            </DialogTitle>
            <DialogDescription>
              {restoring
                ? 'Restoring replaces the current content and creates a new revision. The current content remains in history, and the restored page returns to draft.'
                : 'This is the saved content of this revision.'}
            </DialogDescription>
          </DialogHeader>
          {snapshot === undefined ? (
            <p role="status" className="text-base">
              Reading the saved revision…
            </p>
          ) : snapshot === null ? (
            <p role="alert" className="text-base text-destructive">
              This revision is unavailable.
            </p>
          ) : (
            <div className="min-w-0 rounded border p-3">
              <p className="text-xs text-muted-foreground">
                Saved revision {snapshot.revision}
                {Array.isArray(snapshot.blocks) ? ` (${snapshot.blocks.length} content blocks)` : ''}
              </p>
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words font-sans text-base">
                {snapshot.markdown || 'No Markdown text in this revision.'}
              </pre>
            </div>
          )}
          {notice && (
            <p role="alert" className="text-base text-destructive">
              {notice}
            </p>
          )}
          {busy && !latest && (
            <p role="status" className="text-base">
              Reading the latest document…
            </p>
          )}
          {latest && (
            <div className="min-w-0 rounded border p-3">
              <p className="text-xs text-muted-foreground">
                Current revision {latest.revision}, which will be replaced
              </p>
              <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words font-sans text-base">
                {latest.markdown || 'No Markdown text in the current document.'}
              </pre>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setSelected(null)}>
              {restoring ? 'Cancel' : 'Close'}
            </Button>
            {canEdit && (
              <Button
                disabled={busy || !snapshot || selected === null || (restoring && !latest)}
                onClick={async () => {
                  if (selected === null || !snapshot) return;
                  if (!restoring) {
                    await openRestore(selected);
                    return;
                  }
                  if (!latest) return;
                  setBusy(true);
                  setNotice('');
                  try {
                    await restore({
                      docId: doc._id,
                      revision: selected,
                      expectedRevision: latest.revision,
                      baseVersion: latest.baseVersion,
                    });
                    setSelected(null);
                    onRestored();
                    toast.success('Revision restored as a draft');
                  } catch (error) {
                    setNotice(
                      isConflict(error)
                        ? 'The document changed while you were reviewing it. Its latest content is shown below. Review it before trying again.'
                        : errorText(error),
                    );
                    if (isConflict(error)) {
                      setLatest(null);
                      try {
                        setLatest(await exportPage({ docId: doc._id }));
                      } catch (readError) {
                        setNotice(errorText(readError));
                      }
                    }
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? 'Restoring…' : restoring ? 'Restore revision' : 'Restore this revision'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
