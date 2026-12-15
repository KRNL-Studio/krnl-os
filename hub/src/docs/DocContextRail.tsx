import { useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { X } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useSkeletonDelay } from '@/shell/QueryState';
import { DocumentLinks, RevisionHistory, type DocDetails } from '@/knowledge/DocumentDetails';
import { revisionNames } from '@/knowledge/document';
import type { OutlineItem } from './DocEditor';
import { Hint } from '@/components/Hint';

export type RailTab = 'outline' | 'backlinks' | 'activity' | 'revisions';

/** The page's headings, indented by level. Clicking one scrolls the body to it; `current` is the one in view. */
export function OutlineList({
  items,
  onJump,
  current,
  size = 'sm',
}: {
  items: OutlineItem[];
  onJump: (id: string) => void;
  current?: string;
  /** `xs`: the margin outline, 12 px text-3 (spec 7, Doc page). */
  size?: 'xs' | 'sm';
}) {
  if (!items.length) return null;
  const top = Math.min(...items.map((item) => item.level));
  return (
    <ol aria-label="Headings" className="grid gap-px">
      {items.map((item, index) => {
        const here = item.id === current;
        return (
          <li key={`${item.id}-${index}`}>
            <Button
              variant="ghost"
              size={size === 'xs' ? 'xs' : 'sm'}
              aria-current={here ? 'location' : undefined}
              onClick={() => onJump(item.id)}
              style={{ paddingLeft: `${(item.level - top) * 12 + 8}px` }}
              className={`w-full justify-start truncate font-normal ${
                size === 'xs' ? 'text-subtle-foreground' : 'text-muted-foreground'
              } aria-[current=location]:text-foreground`}
            >
              <span className="truncate">{item.text}</span>
            </Button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Which heading the reader is at: the last one whose top has passed 96 px below the top of the view. Scrolling
 * happens in the page's panel, not the window, so it listens to every scroll on the document.
 */
/** Whether the window is wide enough for the margin's headings (Tailwind's xl, 1280 px). */
const WIDE = '(min-width: 1280px)';
function useWide() {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(WIDE).matches);
  useEffect(() => {
    const mql = window.matchMedia?.(WIDE);
    if (!mql) return;
    const onChange = () => setWide(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  return wide;
}

/** The heading in view, or nothing when there is no list to mark (fewer than two headings, or `enabled` off).
 *  Off, it adds no scroll listener and measures nothing. */
export function useCurrentHeading(items: OutlineItem[], enabled = true) {
  const [current, setCurrent] = useState<string | undefined>(undefined);
  const on = enabled && items.length >= 2;
  useEffect(() => {
    if (!on) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      let at: string | undefined = items[0]?.id;
      for (const item of items) {
        const el = document.querySelector(`[data-id="${CSS.escape(item.id)}"]`);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= 96) at = item.id;
        else break;
      }
      setCurrent(at);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    frame = requestAnimationFrame(measure);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      if (frame) cancelAnimationFrame(frame);
    };
  }, [items, on]);
  return on ? current : undefined;
}

/** The headings in the right margin from 1280 px, next to the text, with the one in view in text-1. */
export function DocToc({ items, onJump }: { items: OutlineItem[]; onJump: (id: string) => void }) {
  // The list shows from 1280 px only. Below that it is hidden, so it measures nothing on scroll.
  const current = useCurrentHeading(items, useWide());
  if (items.length < 2) return null;
  return (
    <nav aria-label="On this page" className="sticky top-16 hidden w-52 shrink-0 self-start pt-12 pr-6 xl:block">
      <p className="type-label mb-2 px-2">On this page</p>
      <OutlineList items={items} onJump={onJump} current={current} size="xs" />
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
              className="h-7 flex-none rounded-md px-2 text-sm font-medium text-muted-foreground data-active:bg-fill-selected data-active:text-foreground dark:data-active:bg-fill-selected"
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {onClose && (
          <Hint label="Close panel">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close panel"
              onClick={onClose}
              className="shrink-0 max-sm:size-11"
            >
              <X />
            </Button>
          </Hint>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <TabsContent value="outline">
          {outline.length ? (
            <OutlineList items={outline} onJump={onJump} />
          ) : (
            <p className="px-2 text-sm text-subtle-foreground">No headings yet</p>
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
  const late = useSkeletonDelay(revisions === undefined);
  if (revisions === undefined)
    return late ? (
      <div role="status" aria-label="Loading activity" className="grid gap-4">
        {[0, 1, 2].map((i) => (
          <div key={i} className="grid gap-1.5">
            <Skeleton className="h-3.5 w-3/4" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
    ) : null;
  if (revisions === null) return <p className="text-sm text-subtle-foreground">Activity is unavailable</p>;
  const names = revisionNames(revisions.page, revisions.isDone);
  return (
    <ol className="relative space-y-4 pl-4 before:absolute before:inset-y-1 before:left-1.25 before:w-px before:bg-border">
      {revisions.page.map((revision, i) => (
        <li key={revision._id} className="relative min-w-0">
          <span
            aria-hidden
            className="absolute top-1.5 -left-4 size-2.5 rounded-full bg-background ring-1 ring-border"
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
        <span aria-hidden className="absolute top-1.5 -left-4 size-2.5 rounded-full bg-faint-foreground" />
        <p className="text-sm text-muted-foreground">Page created</p>
        <time className="text-xs text-muted-foreground" dateTime={new Date(createdAt).toISOString()}>
          {formatDistanceToNowStrict(createdAt, { addSuffix: true })}
        </time>
      </li>
    </ol>
  );
}
