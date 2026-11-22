import { useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import {
  BookOpen,
  ClipboardCheck,
  Database,
  FileText,
  Gavel,
  ListOrdered,
  StickyNote,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { templates, type DocType } from '@/knowledge/templates';
import { DocStatusBadge, DocTypeTag } from '@/knowledge/DocBadges';
import type { KnowledgePage } from '@/knowledge/document';
import { FolderChip, FolderLock } from '@/folders/FolderUI';
import type { FolderTree } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { plural } from '@/lib/selection';
import type { LibraryDocument } from './DocsPage';
import { useMetadataUpdate } from './nativeMetadata';

type DatabaseDoc = Doc<'databases'>;

/** Collections: one card per page type, a review queue, and the databases. Same data as the Tree view. */
const COLLECTIONS: { type: DocType; icon: LucideIcon; hint: string }[] = [
  { type: 'procedure', icon: ListOrdered, hint: 'How work gets done: sequences, replies, bounces.' },
  { type: 'decision', icon: Gavel, hint: 'What we chose and why. Approved ones are binding.' },
  { type: 'note', icon: StickyNote, hint: 'Working notes, call notes and briefs. Drafts by default.' },
  { type: 'reference', icon: BookOpen, hint: 'Facts to look up: voice, pricing, migration plan.' },
  { type: 'brief', icon: FileText, hint: 'What we are building, for whom, and the scope.' },
];

/** The most recent pages the collections read. The server caps a page at 100 rows. */
const SAMPLE = 100;

export function KnowledgeCollections({
  workspaceId,
  projectId,
  base,
  tree,
  databases,
  canEdit,
  projectNameOf,
  onOpenType,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  base: string;
  tree: FolderTree;
  databases: DatabaseDoc[];
  canEdit: boolean;
  projectNameOf: (id?: string) => string | undefined;
  onOpenType: (type: DocType) => void;
}) {
  const [folder, setFolder] = useState<'all' | Id<'folders'>>('all');
  const review = useQuery(api.knowledge.page, {
    workspaceId,
    projectId,
    status: 'in_review',
    archived: false,
    paginationOpts: { numItems: 20, cursor: null },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const sample = useQuery(api.knowledge.page, {
    workspaceId,
    projectId,
    archived: false,
    paginationOpts: { numItems: SAMPLE, cursor: null },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const folderTop = tree.children();
  const everything = sample?.page ?? [];
  // A folder's chip counts what is inside it, folders inside it included.
  const inFolder = (doc: LibraryDocument) =>
    folder === 'all' || (!!doc.effectiveFolderId && tree.within(folder).has(doc.effectiveFolderId));
  const countIn = (id: 'all' | Id<'folders'>) =>
    id === 'all'
      ? everything.length
      : everything.filter((doc) => !!doc.effectiveFolderId && tree.within(id).has(doc.effectiveFolderId)).length;
  const partial = sample ? !sample.isDone : false;
  const countLabel = (n: number) => (partial ? `${n}+` : String(n));
  const docs = everything.filter(inFolder);
  const recent = [...docs].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6);
  const waiting = (review?.page ?? []).filter(inFolder);
  const reviewMore = review ? !review.isDone : false;

  return (
    <div className="space-y-6">
      {folderTop.length > 0 && (
        <div role="group" aria-label="Folder" className="-mx-1 flex flex-wrap gap-2 px-1">
          <FolderFilterChip
            active={folder === 'all'}
            onClick={() => setFolder('all')}
            label="All"
            count={countLabel(countIn('all'))}
          />
          {folderTop.map((f) => (
            <FolderFilterChip
              key={f._id}
              active={folder === f._id}
              onClick={() => setFolder(f._id)}
              label={f.name}
              count={countLabel(countIn(f._id))}
              locked={!!f.restrictedTo}
            />
          ))}
        </div>
      )}

      <Card render={<section />} aria-labelledby="needs-review-heading">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <ClipboardCheck className="size-4 text-muted-foreground" aria-hidden />
          <h2 id="needs-review-heading" className="text-base font-medium">
            Needs review
          </h2>
          {canEdit && waiting.length > 0 ? (
            // Waiting on the person looking: the one count in orange.
            <span className="ml-1 inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary-fill px-1.5 text-2xs font-semibold text-primary-foreground tabular-nums">
              {reviewMore ? `${review?.page.length}+` : waiting.length}
            </span>
          ) : (
            <Badge tone="neutral" className="ml-1">
              {review ? (reviewMore ? `${review.page.length}+` : waiting.length) : '…'}
            </Badge>
          )}
          <span className="ml-auto hidden text-xs text-muted-foreground sm:inline">Only a person can approve</span>
        </div>
        {!review ? (
          <p className="px-4 py-4 text-base text-muted-foreground">Loading…</p>
        ) : !waiting.length ? (
          <p className="px-4 py-4 text-base text-muted-foreground">Nothing is waiting for review.</p>
        ) : (
          <ul className="divide-y divide-border">
            {waiting.map((doc) => (
              <ReviewRow
                key={doc._id}
                doc={doc}
                base={base}
                tree={tree}
                canEdit={canEdit}
                projectName={projectId ? undefined : projectNameOf(doc.projectId)}
              />
            ))}
          </ul>
        )}
      </Card>

      <section aria-labelledby="by-type-heading">
        <h2 id="by-type-heading" className="mb-2 px-1 text-xs font-medium text-muted-foreground">
          By type
        </h2>
        <div className="grid gap-3 md:grid-cols-2">
          {COLLECTIONS.map(({ type, icon: Icon, hint }) => {
            const items = docs.filter((d) => (d.docType ?? 'note') === type).sort((a, b) => b.updatedAt - a.updatedAt);
            return (
              <Card
                key={type}
                render={<section />}
                variant="padded"
                aria-label={`${templates[type].label}s`}
                className="flex flex-col"
              >
                <div className="flex items-center gap-2">
                  <Icon className="size-4 text-muted-foreground" aria-hidden />
                  <h3 className="text-base font-medium">{templates[type].label}s</h3>
                  <span className="ml-auto text-xs text-muted-foreground">{countLabel(items.length)}</span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
                {items.length > 0 ? (
                  <ul className="mt-3 divide-y divide-border border-t border-border">
                    {items.slice(0, 3).map((doc) => (
                      <li key={doc._id}>
                        <Link
                          to={`${base}/docs/${doc._id}`}
                          className="flex min-h-9 items-center gap-2 py-1.5 text-base hover:underline"
                        >
                          <span className="min-w-0 flex-1 truncate">{doc.title}</span>
                          <DocStatusBadge status={doc.status} archived={doc.archived} reviewDueAt={doc.reviewDueAt} />
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-3 text-base text-muted-foreground">None yet.</p>
                )}
                {items.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-auto self-start text-muted-foreground"
                    onClick={() => onOpenType(type)}
                  >
                    View all {countLabel(items.length)} →
                  </Button>
                )}
              </Card>
            );
          })}
          <Card render={<section />} variant="padded" aria-label="Databases" className="flex flex-col">
            <div className="flex items-center gap-2">
              <Database className="size-4 text-muted-foreground" aria-hidden />
              <h3 className="text-base font-medium">Databases</h3>
              <span className="ml-auto text-xs text-muted-foreground">{databases.length}</span>
            </div>
            {databases.length ? (
              <ul className="mt-3 divide-y divide-border border-t border-border">
                {databases.slice(0, 5).map((d) => (
                  <li key={d._id}>
                    <Link
                      to={`${base}/databases/${d._id}`}
                      className="flex min-h-9 items-center gap-2 py-1.5 text-base hover:underline"
                    >
                      <span className="min-w-0 flex-1 truncate">{d.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {plural(d.rowCount, 'row')}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-base text-muted-foreground">No databases yet.</p>
            )}
          </Card>
        </div>
      </section>

      <section aria-labelledby="recent-heading">
        <h2 id="recent-heading" className="mb-2 px-1 text-xs font-medium text-muted-foreground">
          Recently updated
        </h2>
        {!sample ? (
          <p className="px-1 text-base text-muted-foreground">Loading…</p>
        ) : !recent.length ? (
          <p className="px-1 text-base text-muted-foreground">No pages in this folder yet.</p>
        ) : (
          <Card variant="list" render={<ul />}>
            {recent.map((doc) => (
              <li key={doc._id}>
                <Link to={`${base}/docs/${doc._id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-base font-medium">{doc.title}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <DocTypeTag docType={doc.docType} />
                      {!projectId && projectNameOf(doc.projectId) && (
                        <span className="font-medium text-ink-700">{projectNameOf(doc.projectId)}</span>
                      )}
                      {!doc.parentId && (
                        <FolderChip
                          tree={tree}
                          folderId={doc.effectiveFolderId ?? doc.folderId}
                          className="max-w-full"
                        />
                      )}
                    </span>
                  </span>
                  <DocStatusBadge status={doc.status} archived={doc.archived} reviewDueAt={doc.reviewDueAt} />
                  <span className="hidden w-24 shrink-0 text-right text-xs text-muted-foreground sm:block">
                    {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
                  </span>
                </Link>
              </li>
            ))}
          </Card>
        )}
      </section>
    </div>
  );
}

function FolderFilterChip({
  active,
  onClick,
  label,
  count,
  locked,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: string;
  locked?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-sm transition-colors',
        active
          ? 'border-foreground/40 bg-accent font-medium text-foreground'
          : 'border-border text-muted-foreground hover:text-foreground',
      )}
    >
      <span className="truncate">{label}</span>
      {locked && <FolderLock own />}
      <span className="text-xs text-muted-foreground">{count}</span>
    </button>
  );
}

function ReviewRow({
  doc,
  base,
  tree,
  canEdit,
  projectName,
}: {
  doc: LibraryDocument;
  base: string;
  tree: FolderTree;
  canEdit: boolean;
  projectName?: string;
}) {
  const updateMetadata = useMetadataUpdate();
  const [busy, setBusy] = useState(false);
  const [now] = useState(Date.now);
  const approve = async () => {
    setBusy(true);
    try {
      // The revision this row was loaded at: content replaced since then is not approved unseen.
      await updateMetadata({ docId: doc._id, status: 'approved', expectedRevision: doc.revision ?? 0 });
      toast.success(`${doc.title} approved`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const due = doc.reviewDueAt !== undefined && doc.reviewDueAt < now;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <Link to={`${base}/docs/${doc._id}`} className="min-w-0 flex-1 hover:underline">
        <span className="block truncate text-base font-medium">{doc.title}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <DocTypeTag docType={doc.docType} />
          {projectName && <span className="font-medium text-ink-700">{projectName}</span>}
          {due && (
            <span className="text-warning-fg">
              Review due {formatDistanceToNowStrict(doc.reviewDueAt!, { addSuffix: true })}
            </span>
          )}
          {!doc.parentId && (
            <FolderChip tree={tree} folderId={doc.effectiveFolderId ?? doc.folderId} className="max-w-full" />
          )}
        </span>
      </Link>
      {canEdit && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void approve()}
          aria-label={`Approve ${doc.title}`}
        >
          Approve
        </Button>
      )}
    </li>
  );
}
