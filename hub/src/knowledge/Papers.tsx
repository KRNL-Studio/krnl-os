import { createContext, memo, useContext, useDeferredValue, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Pin } from 'lucide-react';
import { Link } from 'react-router';
import type { LibraryItem } from '../../shared/api';
import { AppPic } from '@/appPages/AppPic';
import { useLook } from '@/appPages/look';
import type { Says } from '@/appPages/says';
import { SelectCheck } from '@/components/SelectionBar';
import { MenuArea, MenuMore } from '@/components/ui/menu-area';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { dragProps } from '@/folders/model';
import { useIsMobile } from '@/hooks/use-mobile';
import { fullTime } from './time';
import { scrollerOf } from '@/lib/scrollerOf';
import { useMinute } from '@/lib/useMinute';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { useWorkspace } from '@/shell/workspace';
import { DocStatusTag } from './DocBadges';
import { FILED, endingOf, itemUrl, nameOf, saidOf } from './items';
import type { Lead } from '@/memory/useLeads';
import { usePicture, usePictureOf } from './pictures';
import '@/theme/reading.css';
import './library-page.css';

/** A card is no narrower than this, except on a phone, where two stand side by side. */
const NARROWEST = 250;
/** Under the picture: the room to the name, a line of name, a line of facts and the gap to the next row. */
const UNDER = 88;

type PaperProps = {
  item: LibraryItem;
  workspaceId: string;
  me: string;
  sort: 'edited' | 'made' | 'name';
  /** The project's name and colour, where the list holds more than one project. */
  project?: { name: string; color: string };
  /** The project the item can be dragged into a folder of, when the reader may file it. */
  dragIn?: string;
  picked: boolean;
  /** Whether it can be moved, archived or deleted with others. */
  pickable: boolean;
  /** Said and done under the card, such as Approve. */
  action?: ReactNode;
  now: number;
};

const Still = createContext(true);

/** A card's tick box and menu cost more than its picture and its words. They come after those, and while the list moves they wait. */
function Later({ children }: { children: ReactNode }) {
  const still = useDeferredValue(useContext(Still), false);
  const [here, setHere] = useState(false);
  if (still && !here) setHere(true);
  return here && children;
}

/** One thing in the library: a small picture of what is inside, its name, and one line about it. */
const Paper = memo(function Paper({
  item,
  workspaceId,
  me,
  sort,
  project,
  dragIn,
  picked,
  pickable,
  onPick,
  tapPicks,
  action,
  now,
  ...stop
}: PaperProps & { onPick: (id: string, range: boolean) => void; tapPicks: boolean; tabIndex: number; 'data-index': number }) {
  const { src, fresh } = usePicture(item);
  const name = nameOf(item);
  const filed = item.kind === 'app' || item.kind === 'file' ? undefined : FILED[item.kind];
  const under = item.kind === 'page' ? item.page : undefined;
  return (
    <div role="listitem" className="paper" data-menu={item.id} data-select-row data-picked={picked || undefined} data-kind={item.kind}>
      <Link
        to={itemUrl(workspaceId, item)}
        className="paper-link"
        onClick={(e) => {
          if (!pickable || !(tapPicks || e.shiftKey)) return;
          e.preventDefault();
          onPick(item.id, e.shiftKey);
        }}
        {...stop}
        {...dragProps({ kind: filed ?? 'doc', id: item.id, projectId: dragIn ?? '' }, !!dragIn && !!filed && !under)}
      >
        <span className="paper-pic" aria-hidden>
          {item.kind === 'app' && <AppPaper item={item} />}
          {src && <img src={src} alt="" decoding="async" draggable={false} data-fresh={fresh || undefined} />}
          {item.kind === 'file' && <span className="paper-ending">{endingOf(item.title, item.contentType)}</span>}
        </span>
        <span className="paper-name">
          {/* An app's own drawing is over its name already. */}
          {item.icon && item.kind !== 'app' && <span aria-hidden>{item.icon} </span>}
          {name}
        </span>
      </Link>
      <span className="paper-said">
        {project && (
          <span className="paper-project">
            <CrumbMark colour={project.color} />
            <span>{project.name}</span>
          </span>
        )}
        <time dateTime={new Date(item.editedAt).toISOString()} title={fullTime(item.editedAt)}>
          {saidOf(item, me, now, sort)}
          {under && `, in ${under.title || 'Untitled'}`}
        </time>
        {item.pinned && <Pin aria-label="Pinned" />}
        {item.kind === 'page' && <DocStatusTag status={item.status} />}
      </span>
      {action}
      <Later>
        {pickable && (
          <span className="paper-check">
            <SelectCheck name={name} checked={picked} onCheck={(range) => onPick(item.id, range)} />
          </span>
        )}
        <MenuMore of={item.id} label={`More actions for ${name}`} className="paper-more" />
      </Later>
    </div>
  );
});

/** What each app has to say now, where the list has asked them all (Library.tsx). */
export const AppsSay = createContext<Says>(new Map());

/** An app stands in the list under its own cover. */
function AppPaper({ item }: { item: Extract<LibraryItem, { kind: 'app' }> }) {
  const { projects } = useWorkspace();
  const project = projects.find((p) => p.project._id === item.projectId)?.project;
  return <AppPic look={useLook(item.title, item.cover, project?.color)} says={useContext(AppsSay).get(item.id)} />;
}

const none: Lead[] = [];

/** About me and the decisions, which stand first and are not things to pick, move or archive. */
function LeadPaper({ lead: { title, said, to, shape, blocks }, ...stop }: { lead: Lead; 'tabIndex': number; 'data-index': number }) {
  const { src, fresh } = usePictureOf(shape, blocks);
  return (
    <div role="listitem" className="paper">
      <Link to={to} className="paper-link" {...stop}>
        <span className="paper-pic" aria-hidden>
          {src && <img src={src} alt="" decoding="async" draggable={false} data-fresh={fresh || undefined} />}
        </span>
        <span className="paper-name">{title}</span>
      </Link>
      <span className="paper-said">{said}</span>
    </div>
  );
}

type Box = { cols: number; row: number; margin: number };

/**
 * Many cards, of which only the rows on screen are drawn. `count` may be more than there are items yet: the page keeps its height
 * while it waits for them, and `onNeed` is told how far down the reader is. Arrow keys, J and K move between cards, X picks one.
 */
export function Papers({
  leads = none,
  items,
  count: listed,
  start = 0,
  label,
  itemsFor,
  onNeed,
  onLeave,
  onPick,
  selecting,
  tapPicks,
  children,
}: {
  /** What stands before the items. */
  leads?: Lead[];
  items: LibraryItem[];
  count: number;
  /** How far down to begin: where the reader was when they left. */
  start?: number;
  label: string;
  itemsFor: (id: string) => MenuItemSpec[];
  onNeed: (last: number) => void;
  onLeave: (offset: number) => void;
  onPick: (id: string, range: boolean) => void;
  /** Some are picked, so every tick box shows. */
  selecting: boolean;
  /** A tap picks, in place of opening: on a phone, once one is picked. */
  tapPicks: boolean;
  children: (item: LibraryItem) => Omit<PaperProps, 'item' | 'now'>;
}) {
  const now = useMinute();
  const phone = useIsMobile();
  const host = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const [box, setBox] = useState<Box>({ cols: 0, row: 0, margin: 0 });
  const [stop, setStop] = useState(0);
  const landing = useRef<number | null>(null);
  const { cols, row, margin } = box;
  const count = leads.length + listed;

  useLayoutEffect(() => {
    const el = host.current!;
    const frame = (scroller.current = scrollerOf(el));
    const measure = () => {
      const style = getComputedStyle(el);
      const gap = parseFloat(style.getPropertyValue('--papers-gap')) || 0;
      const room = el.clientWidth;
      const cols = room < 2 * NARROWEST ? 2 : Math.max(1, Math.floor((room + gap) / (NARROWEST + gap)));
      const margin = Math.round(el.getBoundingClientRect().top - frame.getBoundingClientRect().top + frame.scrollTop);
      const row = Math.round((room - gap * (cols - 1)) / cols / 1.36) + UNDER;
      setBox((b) => (b.cols === cols && b.margin === margin && b.row === row ? b : { cols, margin, row }));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    // What stands above the cards can grow after them, such as the folders.
    if (el.parentElement) watch.observe(el.parentElement);
    return () => watch.disconnect();
  }, []);

  const rows = cols ? Math.ceil(count / cols) : 0;
  // The first frame has only the rows on screen, so the page opens at once. The next ones follow.
  const ahead = useDeferredValue(2, 0);
  const virtual = useVirtualizer({
    count: rows,
    getScrollElement: () => scroller.current,
    estimateSize: () => row,
    overscan: ahead,
    scrollMargin: margin,
    initialOffset: start,
    enabled: cols > 0,
  });
  useLayoutEffect(() => virtual.measure(), [virtual, row]);

  // Back where the reader was, once the cards have their height.
  const began = useRef(start > 0);
  useLayoutEffect(() => {
    if (!began.current || !rows) return;
    began.current = false;
    scroller.current?.scrollTo({ top: start });
  }, [rows, start]);
  const leave = useRef(onLeave);
  useEffect(() => void (leave.current = onLeave));
  useLayoutEffect(() => () => leave.current(virtual.scrollOffset ?? 0), [virtual]);

  const shown = virtual.getVirtualItems();
  const last = shown.length ? Math.min(count, (shown[shown.length - 1].index + 1) * cols) : 0;
  useEffect(() => {
    if (last > leads.length) onNeed(last - leads.length);
  }, [last, onNeed, leads.length]);

  // A card asked for by key may be drawn only after the list has scrolled to it.
  useEffect(() => {
    if (landing.current === null) return;
    const target = host.current?.querySelector<HTMLElement>(`[data-index="${landing.current}"].paper-link`);
    if (!target) return;
    landing.current = null;
    target.focus({ preventScroll: true });
  });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const link = e.target instanceof Element ? e.target.closest<HTMLElement>('.paper-link') : null;
    if (!link || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
    const at = Number(link.dataset.index);
    const steps: Record<string, number> = {
      ArrowRight: at + 1,
      j: at + 1,
      ArrowLeft: at - 1,
      k: at - 1,
      ArrowDown: at + cols,
      ArrowUp: at - cols,
      Home: 0,
      End: leads.length + items.length - 1,
    };
    const item = items[at - leads.length];
    if ((e.key === 'x' || e.key === 'X' || e.key === ' ') && item) {
      e.preventDefault();
      onPick(item.id, e.shiftKey);
      return;
    }
    const to = steps[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to < 0 || to >= leads.length + items.length || to === at) return;
    landing.current = to;
    setStop(to);
    virtual.scrollToIndex(Math.floor(to / cols));
  };

  // Tab reaches the list even when the card that had the stop has been scrolled away.
  const drawn = shown.length ? shown[0].index * cols : 0;
  const tab = stop >= drawn && stop < last ? stop : drawn;
  return (
    <MenuArea itemsFor={itemsFor} ref={host} role="list" aria-label={label} className="papers" data-selecting={selecting || undefined} onKeyDown={onKeyDown} style={{ '--papers-all': `${virtual.getTotalSize()}px`, '--papers-cols': cols } as CSSProperties}>
      {/* They can be seen without a pointer on the card while things are being picked, and always on a phone. */}
      <Still value={phone || selecting || !virtual.isScrolling}>
        {shown.map((v) => (
          <div key={v.index} role="presentation" ref={virtual.measureElement} data-index={v.index} className="papers-row" style={{ transform: `translateY(${v.start - margin}px)` }}>
            {Array.from({ length: Math.min(cols, count - v.index * cols) }, (_, i) => {
              const at = v.index * cols + i;
              const stop = { 'tabIndex': at === tab ? 0 : -1, 'data-index': at };
              if (at < leads.length) return <LeadPaper key={leads[at].id} lead={leads[at]} {...stop} />;
              const item = items[at - leads.length];
              return item ? <Paper key={item.id} item={item} now={now} onPick={onPick} tapPicks={tapPicks} {...stop} {...children(item)} /> : <PaperWaiting key={at} />;
            })}
          </div>
        ))}
      </Still>
    </MenuArea>
  );
}

/** A card whose contents are on their way. */
function PaperWaiting() {
  return (
    <div className="paper" aria-hidden>
      <span className="paper-pic" />
      <span className="paper-wait" />
    </div>
  );
}

/** The first rows of cards, before anything is known. */
export function PapersWaiting({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="papers papers-waiting">
      {Array.from({ length: 8 }, (_, i) => (
        <PaperWaiting key={i} />
      ))}
    </div>
  );
}
