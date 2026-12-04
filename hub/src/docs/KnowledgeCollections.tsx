import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, Link2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, Skeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { PageSection } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { templates, type DocType } from '@/knowledge/templates';
import { DocStatusTag } from '@/knowledge/DocBadges';
import { documentUrl, type KnowledgePage } from '@/knowledge/document';
import type { keepRow } from '@/knowledge/filters';
import { ItemIcon, LEAD, TRAIL, Updated, copyLink, databaseUrl, placeOf } from '@/knowledge/rows';
import type { FolderTree } from '@/folders/model';
import { errorText } from '@/lib/errors';
import type { LibraryDocument } from './DocsPage';

type DatabaseDoc = Doc<'databases'>;

/** Collections in this order: how work gets done first, working notes last. */
const ORDER: DocType[] = ['procedure', 'decision', 'reference', 'brief', 'note'];
const PLURAL: Record<DocType, string> = { procedure: 'Procedures', decision: 'Decisions', reference: 'References', brief: 'Briefs', note: 'Notes' };

/** The most recent pages the collections read. The server caps a page at 100 rows. */
const SAMPLE = 100;
/** Rows shown per collection before "View all". */
const PER = 3;

/**
 * Collections (docs/design/kernel-ui-spec.md 7, Knowledge list): the same pages as All, grouped. Needs review first,
 * then one section per page type with its newest three and a "View all", then the databases. Each section shows only
 * with something in it, and none of them sits in a card. The header's filters (project, folder, "is not") apply.
 */
export function KnowledgeCollections({
  workspaceId,
  projectId,
  base,
  tree,
  databases,
  canEdit,
  projectNameOf,
  keep,
  folderIds,
  onOpenType,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  base: string;
  tree: FolderTree;
  databases: DatabaseDoc[];
  canEdit: boolean;
  projectNameOf: (id?: string) => string | undefined;
  keep: ReturnType<typeof keepRow>;
  folderIds?: Id<'folders'>[] | null;
  onOpenType: (type: DocType) => void;
}) {
  const scope = folderIds === null ? { folderId: null } : folderIds ? { folderIds } : {};
  const review = useQuery(api.knowledge.page, {
    workspaceId,
    projectId,
    status: 'in_review',
    archived: false,
    ...scope,
    paginationOpts: { numItems: 20, cursor: null },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const sample = useQuery(api.knowledge.page, {
    workspaceId,
    projectId,
    archived: false,
    ...scope,
    paginationOpts: { numItems: SAMPLE, cursor: null },
  }) as KnowledgePage<LibraryDocument> | undefined;
  const late = useSkeletonDelay(!review || !sample);
  if (!review || !sample)
    return late ? (
      <div role="status" aria-label="Loading collections" className="grid gap-8">
        {[0, 1, 2].map((i) => (
          <div key={i}>
            <Skeleton className="mb-3 h-3 w-32" />
            <ListSkeleton rows={3} columns={LEAD} trailingColumns={TRAIL} offset={i} />
          </div>
        ))}
      </div>
    ) : null;

  const docs = sample.page.filter(keep);
  const waiting = review.page.filter(keep);
  const partial = !sample.isDone;
  const countOf = (n: number) => (partial ? undefined : n);
  const place = (doc: LibraryDocument) => (doc.parentId ? undefined : placeOf(projectNameOf(doc.projectId), pathIn(tree, doc.effectiveFolderId ?? doc.folderId)));

  if (!docs.length && !waiting.length && !databases.length) return <Empty line="No pages yet" />;

  return (
    <div>
      <PageSection title="Needs review" count={review.isDone ? waiting.length : undefined} empty={!waiting.length}>
        <List aria-label="Needs review" columns={LEAD} trailingColumns={TRAIL}>
          {waiting.map((doc) => (
            <ReviewRow key={doc._id} doc={doc} canEdit={canEdit} place={place(doc)} />
          ))}
        </List>
      </PageSection>
      {ORDER.map((type) => {
        const items = docs.filter((d) => (d.docType ?? 'note') === type).sort((a, b) => b.updatedAt - a.updatedAt);
        return (
          <PageSection
            key={type}
            title={PLURAL[type] ?? `${templates[type].label}s`}
            count={countOf(items.length)}
            empty={!items.length}
            action={
              items.length > PER || partial ? (
                <Button variant="ghost" size="sm" onClick={() => onOpenType(type)}>
                  View all
                </Button>
              ) : undefined
            }
          >
            <List aria-label={PLURAL[type]} columns={LEAD} trailingColumns={TRAIL}>
              {items.slice(0, PER).map((doc) => (
                <ListRow
                  key={doc._id}
                  href={documentUrl(doc)}
                  lead={[<ItemIcon key="i" icon={doc.icon} kind="doc" />]}
                  title={doc.title || 'Untitled'}
                  meta={<Meta place={place(doc)} status={<DocStatusTag status={doc.status} reviewDueAt={doc.reviewDueAt} />} />}
                  trailing={[<Updated key="t" at={doc.updatedAt} />]}
                  menu={[{ id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(documentUrl(doc)) }]}
                />
              ))}
            </List>
          </PageSection>
        );
      })}
      <PageSection title="Databases" count={databases.length} empty={!databases.length}>
        <List aria-label="Databases" columns={LEAD} trailingColumns={TRAIL}>
          {databases.map((d) => {
            const url = d.projectId ? databaseUrl(workspaceId, d._id, d.projectId) : `${base}/databases/${d._id}`;
            return (
              <ListRow
                key={d._id}
                href={url}
                lead={[<ItemIcon key="i" icon={d.icon} kind="database" />]}
                title={d.name || 'Untitled database'}
                meta={<Meta place={placeOf(projectNameOf(d.projectId), pathIn(tree, d.folderId))} />}
                trailing={[<span key="n">{d.rowCount} {d.rowCount === 1 ? 'row' : 'rows'}</span>]}
                menu={[{ id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(url) }]}
              />
            );
          })}
        </List>
      </PageSection>
    </div>
  );
}

function pathIn(folders: FolderTree, folderId?: Id<'folders'>) {
  return folderId && folders.byId.has(folderId) ? folders.path(folderId) : undefined;
}

function Meta({ place, status }: { place?: string; status?: React.ReactNode }) {
  if (!place && !status) return null;
  return (
    <span className="flex min-w-0 items-center gap-2">
      {place && <span className="truncate">{place}</span>}
      {status}
    </span>
  );
}

/**
 * A page waiting for review: the waiting dot in its gutter (an editor can move it), and Approve on the hovered or
 * current row. Approving checks the revision this row was read at, so content replaced since is not approved unseen.
 */
function ReviewRow({ doc, canEdit, place }: { doc: LibraryDocument; canEdit: boolean; place?: string }) {
  const updateMetadata = useMutation(api.knowledge.updateMetadata);
  const [busy, setBusy] = useState(false);
  const [now] = useState(Date.now);
  const approve = async () => {
    setBusy(true);
    try {
      await updateMetadata({ docId: doc._id, status: 'approved', expectedRevision: doc.revision ?? 0 });
      toast.success(`${doc.title || 'Untitled'} approved`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const due = doc.reviewDueAt !== undefined && doc.reviewDueAt < now;
  return (
    <ListRow
      href={documentUrl(doc)}
      waiting={canEdit}
      lead={[<ItemIcon key="i" icon={doc.icon} kind="doc" />]}
      title={doc.title || 'Untitled'}
      meta={<Meta place={[place, due ? 'review overdue' : ''].filter(Boolean).join(' · ') || undefined} />}
      trailing={[<Updated key="t" at={doc.updatedAt} />]}
      attention={
        canEdit ? (
          <Button variant="ghost" size="xs" disabled={busy} onClick={() => void approve()} aria-label={`Approve ${doc.title || 'Untitled'}`}>
            <Check aria-hidden />
            Approve
          </Button>
        ) : undefined
      }
      menu={[
        ...(canEdit ? [{ id: 'approve', label: 'Approve', icon: Check, disabled: busy, onSelect: () => void approve() }] : []),
        { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(documentUrl(doc)) },
      ]}
    />
  );
}
