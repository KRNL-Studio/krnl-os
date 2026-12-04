import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { X } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DocumentLinks, RevisionHistory, type DocDetails } from '@/knowledge/DocumentDetails';
import { revisionNames } from '@/knowledge/document';
import type { OutlineItem } from './DocEditor';

export type RailTab = 'outline' | 'backlinks' | 'activity' | 'revisions';

/** The page's headings, indented by level. Clicking one scrolls the body to it. */
export function OutlineList({ items, onJump }: { items: OutlineItem[]; onJump: (id: string) => void }) {
  if (!items.length) return null;
  const top = Math.min(...items.map((item) => item.level));
  return (
    <ol aria-label="Headings" className="space-y-0.5">
      {items.map((item, index) => (
        <li key={`${item.id}-${index}`}>
          <button
            type="button"
            onClick={() => onJump(item.id)}
            style={{ paddingLeft: `${(item.level - top) * 12 + 8}px` }}
            className="block w-full truncate rounded-md py-1.5 pr-2 text-left text-sm text-ink-700 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {item.text}
          </button>
        </li>
      ))}
    </ol>
  );
}

/** Floating contents for wide screens: the headings in the right margin, next to the text. */
export function DocToc({ items, onJump }: { items: OutlineItem[]; onJump: (id: string) => void }) {
  if (items.length < 2) return null;
  return (
    <nav aria-label="On this page" className="sticky top-16 hidden w-52 shrink-0 self-start pt-12 pr-6 xl:block">
      <p className="mb-2 px-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">On this page</p>
      <OutlineList items={items} onJump={onJump} />
    </nav>
  );
}

/**
 * The page panel: Outline, Backlinks, Activity and Revisions. It sits beside the page on
 * wide screens and opens as a sheet on a phone.
 */
export function DocContextRail({
  doc,
  canEdit,
  outline,
  tab,
  onTabChange,
  onJump,
  onRestored,
  onClose,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  outline: OutlineItem[];
  tab: RailTab;
  onTabChange: (tab: RailTab) => void;
  onJump: (id: string) => void;
  onRestored: () => void;
  onClose?: () => void;
}) {
  const details = useQuery(api.knowledge.details, { docId: doc._id }) as DocDetails | null | undefined;
  const backlinks = details?.backlinks.length ?? 0;
  // Counted up to the first page: a count is only worth showing when it is cheap to know.
  const saved = useQuery(api.knowledge.revisions, { docId: doc._id, paginationOpts: { numItems: 20, cursor: null } });
  const revisionCount = saved && saved.page.length ? (saved.isDone ? `${saved.page.length}` : '20+') : '';
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange(value as RailTab)}
      className="flex h-full min-h-0 flex-col gap-0"
    >
      <div className="flex items-center gap-1 border-b px-2 py-2">
        <TabsList className="h-8 min-w-0 flex-1 justify-start bg-transparent p-0" aria-label="Page panel">
          {(
            [
              ['outline', 'Outline'],
              ['backlinks', backlinks ? `Backlinks ${backlinks}` : 'Backlinks'],
              ['activity', 'Activity'],
              ['revisions', revisionCount ? `Revisions ${revisionCount}` : 'Revisions'],
            ] as const
          ).map(([value, label]) => (
            <TabsTrigger
              key={value}
              value={value}
              className="h-7 flex-none rounded-md px-1.5 text-sm font-medium text-muted-foreground data-active:bg-muted data-active:text-foreground dark:data-active:bg-muted"
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {onClose && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close panel"
            onClick={onClose}
            className="shrink-0 max-sm:size-11"
          >
            <X />
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <TabsContent value="outline">
          {outline.length ? (
            <OutlineList items={outline} onJump={onJump} />
          ) : (
            <p className="px-2 text-sm text-muted-foreground">Headings in the page appear here.</p>
          )}
        </TabsContent>
        <TabsContent value="backlinks">
          <DocumentLinks details={details} />
        </TabsContent>
        <TabsContent value="activity">
          <ActivityList docId={doc._id} createdAt={doc._creationTime} />
        </TabsContent>
        <TabsContent value="revisions">
          <RevisionHistory doc={doc} canEdit={canEdit} onRestored={onRestored} />
        </TabsContent>
      </div>
    </Tabs>
  );
}

/** Recent saves, newest first: who saved, when, and why. The full list with restore is under Revisions. */
function ActivityList({ docId, createdAt }: { docId: Id<'docs'>; createdAt: number }) {
  const revisions = useQuery(api.knowledge.revisions, { docId, paginationOpts: { numItems: 12, cursor: null } });
  if (revisions === undefined) return <p className="text-sm text-muted-foreground">Loading activity…</p>;
  if (revisions === null) return <p className="text-sm text-muted-foreground">Activity is unavailable.</p>;
  const names = revisionNames(revisions.page, revisions.isDone);
  return (
    <ol className="relative space-y-4 pl-4 before:absolute before:inset-y-1 before:left-[5px] before:w-px before:bg-border">
      {revisions.page.map((revision, i) => (
        <li key={revision._id} className="relative min-w-0">
          <span
            aria-hidden
            className="absolute top-1.5 -left-4 size-2.5 rounded-full bg-background ring-1 ring-ink-300"
          />
          <p className="text-sm break-words">
            <span className="font-medium">{revision.createdByLabel || 'Someone'}</span>{' '}
            <span className="text-muted-foreground">saved {names[i].toLowerCase()}</span>
          </p>
          {revision.reason && <p className="text-xs break-words text-muted-foreground">{revision.reason}</p>}
          <time className="text-xs text-muted-foreground" dateTime={new Date(revision.createdAt).toISOString()}>
            {formatDistanceToNowStrict(revision.createdAt, { addSuffix: true })}
          </time>
        </li>
      ))}
      <li className="relative min-w-0">
        <span aria-hidden className="absolute top-1.5 -left-4 size-2.5 rounded-full bg-ink-300" />
        <p className="text-sm text-muted-foreground">Page created</p>
        <time className="text-xs text-muted-foreground" dateTime={new Date(createdAt).toISOString()}>
          {formatDistanceToNowStrict(createdAt, { addSuffix: true })}
        </time>
      </li>
    </ol>
  );
}
