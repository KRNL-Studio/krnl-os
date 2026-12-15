import { lazy, Suspense, useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { errorText } from '@/lib/errors';
import { documentUrl, isConflict, localDate, revisionNames } from './document';
import { PagePicker } from './PagePicker';
import { DocumentAttachments } from './DocumentAttachments';
import { Markdown } from '@/chat/Markdown';
import { Hint } from '@/components/Hint';

const RevisionPreview = lazy(() => import('./RevisionPreview').then((m) => ({ default: m.RevisionPreview })));

export type DocDetails = {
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

/** The page's settings sheet: the less common fields, location and attachments. Type, status and tags are on the page. */
export function DocumentDetails({ doc, canEdit }: { doc: Doc<'docs'>; canEdit: boolean }) {
  const details = useQuery(api.knowledge.details, { docId: doc._id }) as DocDetails | null | undefined;
  const move = useMutation(api.knowledge.move);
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
  return (
    <section aria-label="Page settings" className="min-w-0 space-y-6">
      {details?.parent && (
        <p className="text-sm break-words text-muted-foreground">
          Parent page{' '}
          <Link className="text-primary underline underline-offset-[3px]" to={documentUrl(details.parent)}>
            {details.parent.title}
          </Link>
        </p>
      )}
      <DocumentSettings doc={doc} canEdit={canEdit} successor={details?.successor} />
      <div className="space-y-3 border-t pt-5">
        <h3 className="text-sm font-medium">Location</h3>
        <div className="flex flex-wrap gap-2">
          {canEdit && !doc.databaseRowId && (
            <Button
              size="sm"
              variant="secondary"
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
          <p role="alert" className="text-sm text-destructive">
            {notice}
          </p>
        )}
        {picker && (
          <div className="space-y-2">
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
            <p className="text-xs text-muted-foreground">
              {doc.projectId ? 'Choose a parent in this project.' : 'Choose a parent in this workspace.'} The page will
              use its parent’s folder and access.
            </p>
          </div>
        )}
      </div>
      <div className="border-t pt-5">
        <DocumentAttachments docId={doc._id} canEdit={canEdit} />
      </div>
    </section>
  );
}

/**
 * Links to and from a page, and its child pages. Used by the page's Backlinks panel. Each group has the one group label
 * (spec 2.8) and is left out when it has nothing in it; with nothing in any, one line says so.
 */
export function DocumentLinks({ details }: { details: DocDetails | null | undefined }) {
  // The heading and two link rows, at their own 28 px heights.
  if (details === undefined)
    return (
      <div aria-hidden className="px-2">
        {['w-24', 'w-40', 'w-32'].map((width) => (
          <div key={width} className="flex h-7 items-center">
            <Skeleton className={`h-3 ${width}`} />
          </div>
        ))}
      </div>
    );
  if (details === null) return <p className="px-2 text-sm text-muted-foreground">Links are unavailable.</p>;
  const groups = [
    { label: 'Links to this page', docs: details.backlinks, complete: details.backlinksComplete },
    { label: 'Child pages', docs: details.children, complete: details.childrenComplete },
    { label: 'Links from this page', docs: details.links, complete: details.outgoingComplete },
    // A group shows when it has a page, or when the first pages it found were all hidden from you.
  ].filter((group) => group.docs.length > 0 || group.complete === false);
  if (!groups.length) return <p className="px-2 text-sm text-muted-foreground">No links to or from this page</p>;
  return (
    <div className="space-y-5">
      {groups.map((group) => (
        <section key={group.label} aria-label={group.label} className="min-w-0">
          <h3 className="mb-1 flex h-7 items-center gap-2 px-2 type-label">
            {group.label}
            {group.docs.length > 0 && <span className="font-normal tabular-nums">{group.docs.length}</span>}
          </h3>
          <ul>
            {group.docs.map((item) => (
              <li key={item._id}>
                <Link
                  to={documentUrl(item)}
                  className="flex h-7 min-w-0 items-center rounded-md px-2 text-sm text-foreground hover:bg-fill-hover"
                >
                  <span className="truncate">{item.title}</span>
                </Link>
              </li>
            ))}
          </ul>
          {group.complete === false && (
            <p className="px-2 pt-1 text-xs text-muted-foreground">
              Showing the first pages you can see. Search the library for more.
            </p>
          )}
        </section>
      ))}
    </div>
  );
}

function settingsOf(doc: Doc<'docs'>) {
  return {
    review: localDate(doc.reviewDueAt),
    source: doc.sourceUrl ?? '',
    successor: doc.supersededBy ?? '',
  };
}

/** Review date, source link and successor: the fields that are not on the page's property row. */
export function DocumentSettings({
  doc,
  canEdit,
  successor,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  successor?: Doc<'docs'> | null;
}) {
  const metadata = useMutation(api.knowledge.updateMetadata);
  const [fields, setFields] = useState(() => settingsOf(doc));
  const [baseline, setBaseline] = useState(() => JSON.stringify(settingsOf(doc)));
  // The details version this form was loaded at; a save from an older one is refused by the server.
  const [metadataVersion, setMetadataVersion] = useState(doc.metadataVersion ?? 0);
  const [choosingSuccessor, setChoosingSuccessor] = useState(false);
  const [successorTitle, setSuccessorTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const serverKey = JSON.stringify(settingsOf(doc));
  const formKey = JSON.stringify(fields);
  const dirty = formKey !== baseline;
  const currentVersion = doc.metadataVersion ?? 0;
  if ((baseline !== serverKey || metadataVersion !== currentVersion) && (!dirty || formKey === serverKey)) {
    setFields(settingsOf(doc));
    setBaseline(serverKey);
    setMetadataVersion(currentVersion);
  }
  const set = <K extends keyof typeof fields>(key: K, value: (typeof fields)[K]) =>
    setFields((current) => ({ ...current, [key]: value }));
  const superseded = doc.status === 'superseded' || !!fields.successor;
  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setNotice('');
        const source = fields.source.trim();
        try {
          const saved = await metadata({
            docId: doc._id,
            expectedMetadataVersion: metadataVersion,
            sourceUrl: source || null,
            reviewDueAt:
              fields.review === localDate(doc.reviewDueAt)
                ? (doc.reviewDueAt ?? null)
                : fields.review
                  ? new Date(`${fields.review}T00:00:00`).getTime()
                  : null,
            ...(fields.successor !== (doc.supersededBy ?? '')
              ? { supersededBy: fields.successor ? (fields.successor as Id<'docs'>) : null }
              : {}),
          });
          setMetadataVersion(saved.metadataVersion);
          setFields({ ...fields, source });
          toast.success('Settings saved');
        } catch (error) {
          if (isConflict(error)) {
            // Someone else saved these settings since this form loaded: show their values rather than
            // submitting this form's stale ones again.
            setFields(settingsOf(doc));
            setBaseline(JSON.stringify(settingsOf(doc)));
            setMetadataVersion(doc.metadataVersion ?? 0);
            setNotice(
              'These settings changed while you were editing them. Your unsaved changes were not saved; review the current settings and make your change again.',
            );
          } else setNotice(errorText(error));
          toast.error(errorText(error));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <div className="grid min-w-0 gap-1.5 text-sm font-medium">
          <span id="doc-review-due-label">Review due</span>
          <DatePicker
            id="doc-review-due"
            label="Review due"
            value={fields.review}
            disabled={busy}
            readOnly={!canEdit}
            onChange={(value) => set('review', value)}
          />
        </div>
        {doc.reviewedAt !== undefined && (
          <p className="self-end pb-2 text-xs text-muted-foreground">
            Reviewed {new Date(doc.reviewedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
          </p>
        )}
        <label className="grid min-w-0 gap-1.5 text-sm font-medium sm:col-span-2">
          Source URL
          <Input
            disabled={busy}
            type="url"
            readOnly={!canEdit}
            value={fields.source}
            onChange={(event) => set('source', event.target.value)}
            placeholder="https://…"
            className="font-normal"
          />
        </label>
      </div>
      {superseded && (
        <div className="min-w-0 space-y-2">
          <p className="text-sm font-medium">Superseded by</p>
          {fields.successor ? (
            <p className="text-sm break-words">
              {successor?._id === fields.successor ? (
                <Link className="text-primary underline underline-offset-[3px]" to={documentUrl(successor)}>
                  {successor.title}
                </Link>
              ) : (
                successorTitle || 'A successor is selected.'
              )}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">Choose the current page that replaces this one.</p>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => setChoosingSuccessor((value) => !value)}
              >
                {fields.successor ? 'Change successor' : 'Choose successor'}
              </Button>
              {fields.successor && doc.status !== 'superseded' && (
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => set('successor', '')}>
                  Clear successor
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {choosingSuccessor && canEdit && (
        <Card className="p-3">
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
        </Card>
      )}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={busy || !dirty}>
            {busy ? 'Saving…' : 'Save settings'}
          </Button>
          {dirty && baseline !== serverKey && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setFields(settingsOf(doc));
                setBaseline(serverKey);
                setMetadataVersion(currentVersion);
              }}
            >
              Load latest settings
            </Button>
          )}
        </div>
      )}
      {dirty && baseline !== serverKey && (
        <p className="text-xs text-muted-foreground">These settings changed elsewhere. Your unsaved edits are kept.</p>
      )}
      {notice && (
        <p role="alert" className="text-sm text-destructive">
          {notice}
        </p>
      )}
    </form>
  );
}

const pad = (n: number) => String(n).padStart(2, '0');
/** A calendar day as YYYY-MM-DD in the viewer's own zone. */
const dayValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/**
 * A day picker: a month grid in a popover, on the app's own buttons and tokens. Read-only it is
 * just the date as text. The value is YYYY-MM-DD, or '' for no date.
 */
export function DatePicker({
  id,
  label,
  value,
  onChange,
  disabled = false,
  readOnly = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const selected = parseDay(value);
  const shown = selected
    ? selected.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : 'Set a date';
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => {
    const base = selected ?? new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  if (readOnly) return <span className="text-sm font-normal">{selected ? shown : 'No date'}</span>;
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const lead = (new Date(year, monthIndex, 1).getDay() + 6) % 7;
  const count = new Date(year, monthIndex + 1, 0).getDate();
  const days: (Date | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: count }, (_, i) => new Date(year, monthIndex, i + 1)),
  ];
  const today = dayValue(new Date());
  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          const base = selected ?? new Date();
          setMonth(new Date(base.getFullYear(), base.getMonth(), 1));
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            id={id}
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled}
            className="justify-start font-normal"
          />
        }
      >
        <CalendarDays aria-hidden />
        <span id={`${id}-label`} className="sr-only">
          {label}
        </span>
        <span>{shown}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-3 p-3">
        <div className="flex items-center justify-between gap-2">
          <Hint label="Previous month">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Previous month"
              onClick={() => setMonth(new Date(year, monthIndex - 1, 1))}
              className="max-sm:size-11"
            >
              <ChevronLeft />
            </Button>
          </Hint>
          <p className="text-sm font-medium" aria-live="polite">
            {month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
          </p>
          <Hint label="Next month">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Next month"
              onClick={() => setMonth(new Date(year, monthIndex + 1, 1))}
              className="max-sm:size-11"
            >
              <ChevronRight />
            </Button>
          </Hint>
        </div>
        <div className="grid grid-cols-7 gap-y-1 text-center">
          {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((name) => (
            <span key={name} aria-hidden className="pb-1 text-xs text-muted-foreground">
              {name}
            </span>
          ))}
          {days.map((day, index) => {
            if (!day) return <span key={`blank-${index}`} aria-hidden />;
            const key = dayValue(day);
            const chosen = key === value;
            return (
              <Button
                key={key}
                variant="ghost"
                size="icon"
                aria-label={day.toLocaleDateString(undefined, {
                  weekday: 'long',
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric',
                })}
                aria-pressed={chosen}
                data-today={key === today || undefined}
                onClick={() => pick(key)}
                className="mx-auto size-9 font-normal tabular-nums text-foreground aria-pressed:bg-foreground aria-pressed:text-background aria-pressed:hover:bg-foreground data-today:font-semibold data-today:ring-1 data-today:ring-border max-sm:size-11"
              >
                {day.getDate()}
              </Button>
            );
          })}
        </div>
        <div className="flex items-center justify-between">
          <Button variant="ghost" size="sm" disabled={!value} onClick={() => pick('')}>
            Clear
          </Button>
          <Button variant="secondary" size="sm" onClick={() => pick(today)}>
            Today
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function RevisionHistory({
  doc,
  canEdit,
  onRestored,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  onRestored: () => void;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const revisions = useQuery(api.knowledge.revisions, { docId: doc._id, paginationOpts: { numItems: 20, cursor } });
  const restore = useAction(api.docs.restore);
  const exportPage = useAction(api.knowledge.exportPage);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const snapshot = useQuery(api.docs.revision, selected === null ? 'skip' : { docId: doc._id, revision: selected });
  const names = revisions ? revisionNames(revisions.page, revisions.isDone) : [];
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
    <div aria-label="Revision history" className="min-w-0">
      {revisions === undefined ? (
        <div aria-hidden className="space-y-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-32" />
        </div>
      ) : revisions === null ? (
        <p className="text-sm text-muted-foreground">History is unavailable.</p>
      ) : !revisions.page.length ? (
        <p className="text-sm text-muted-foreground">
          No revisions yet. The next edit saves the current version first.
        </p>
      ) : (
        <Card variant="list" render={<ol />}>
          {revisions.page.map((revision, i) => {
            const open = expanded === revision._id;
            return (
              <li key={revision._id} className="px-3 py-2.5">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{names[i]}</p>
                    <p className="text-xs text-muted-foreground">
                      <time dateTime={new Date(revision.createdAt).toISOString()}>
                        {new Date(revision.createdAt).toLocaleString(undefined, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </time>
                      {revision.createdByLabel ? ` · ${revision.createdByLabel}` : ''}
                    </p>
                    {revision.reason && <p className="mt-0.5 text-xs text-muted-foreground">{revision.reason}</p>}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={open}
                    aria-controls={`revision-${revision._id}`}
                    onClick={() => setExpanded(open ? null : revision._id)}
                  >
                    {open ? 'Hide' : 'Show'}
                  </Button>
                </div>
                {open && (
                  <div id={`revision-${revision._id}`} className="mt-2 space-y-2">
                    <p className="line-clamp-6 text-sm break-words whitespace-pre-wrap text-ink-700">
                      {revision.excerpt || 'No text excerpt in this revision.'}
                    </p>
                    {revision.blockCount > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Formatting is kept when this revision is restored.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          setSelected(revision.revision);
                          setRestoring(false);
                          setLatest(null);
                          setNotice('');
                        }}
                      >
                        Preview
                      </Button>
                      {canEdit && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void openRestore(revision.revision)}
                        >
                          Restore
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </Card>
      )}
      {(previous.length > 0 || (revisions && !revisions.isDone)) && (
        <nav className="mt-3 flex justify-between gap-2" aria-label="Revision pagination">
          <Button
            size="sm"
            variant="secondary"
            disabled={!previous.length || !revisions}
            onClick={() => {
              setCursor(previous[previous.length - 1]);
              setPrevious((items) => items.slice(0, -1));
            }}
          >
            Newer
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!revisions || revisions.isDone}
            onClick={() => {
              if (revisions) {
                setPrevious((items) => [...items, cursor]);
                setCursor(revisions.continueCursor);
              }
            }}
          >
            Older
          </Button>
        </nav>
      )}
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setSelected(null);
        }}
      >
        <DialogContent size="lg" className="max-h-[85dvh] overflow-auto">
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
            <Card className="min-w-0 p-3">
              <p className="text-xs text-muted-foreground">
                Saved revision {snapshot.revision}
                {Array.isArray(snapshot.blocks) ? ` (${snapshot.blocks.length} content blocks)` : ''}
              </p>
              <div className="mt-2 max-h-[50dvh] overflow-auto">
                <Suspense fallback={<p className="text-base text-muted-foreground">Rendering the revision…</p>}>
                  <RevisionPreview docId={doc._id} workspaceId={doc.workspaceId} revision={snapshot} />
                </Suspense>
              </div>
            </Card>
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
            <Card className="min-w-0 p-3">
              <p className="text-xs text-muted-foreground">
                Current revision {latest.revision}, which will be replaced
              </p>
              <div className="mt-2 max-h-44 overflow-auto">
                {latest.markdown ? (
                  <Markdown body={latest.markdown} className="text-base" />
                ) : (
                  <p className="text-base text-muted-foreground">The current page is empty.</p>
                )}
              </div>
            </Card>
          )}
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setSelected(null)}>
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
