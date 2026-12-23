import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, ChevronRight, Ellipsis, Plus } from 'lucide-react';
import type { FunctionReturnType } from 'convex/server';
import { api, type Id } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { SelectCheck } from '@/components/SelectionBar';
import { Button } from '@/components/ui/button';
import { ContextMenu, MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { dragProps } from '@/folders/model';
import { useIsMobile } from '@/hooks/use-mobile';
import { useSwipeLeft } from '@/hooks/use-swipe-left';
import { aiName } from '@/lib/aiName';
import { plainKey } from '@/lib/keys';
import { useListKeys } from '@/lib/useKeys';
import { Dots } from './Dots';
import { dueWords, isClosed, priorityOf, PriorityIcon, STATUS, type Status } from './meta';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import { shortAge } from './rowMenu';
import { isNew, type useUpdateIssue } from './optimistic';
import './issues.css';

type Loaded = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
/** An issue as a list knows it: enough to open it on its title at once. My issues adds the project it is in. */
export type ListIssue = Omit<Loaded, 'assignee'> & {
  assignee?: Loaded['assignee'];
  project?: { _id: Id<'projects'>; name: string };
};
/** One status's issues in the order they are drawn. `more` is a line under them. */
export type IssueGroup = {
  status: Status;
  rows: readonly ListIssue[];
  count: string;
  folded: boolean;
  more?: ReactNode;
};
export type Act = (
  issueId: Id<'issues'>,
  patch: Omit<Parameters<ReturnType<typeof useUpdateIssue>>[0], 'issueId'>,
) => void;

/** An AI is at work on it now: a queued attempt running, or a run that claimed it while it is in progress. */
export function isLive(row: Pick<ListIssue, 'issue' | 'assignee'>): boolean {
  const { issue } = row;
  if (issue.workQueue?.state === 'working') return true;
  return !!issue.claim?.runId && issue.status === 'in_progress' && row.assignee?.kind === 'agent';
}

/** Who has it, as a row and a card say it. */
export const whoHas = (row: Pick<ListIssue, 'issue' | 'assignee'>, mine: boolean) =>
  row.assignee && (isLive(row) ? `${aiName(row.assignee.name)} is on it` : mine ? 'You' : aiName(row.assignee.name));

/** The titles more than one issue has: their links say the key too, so no two of them read the same. */
export function sharedTitles(rows: readonly ListIssue[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { issue } of rows) (seen.has(issue.title) ? shared : seen).add(issue.title);
  return shared;
}

export type IssueListHandle = {
  /** Bring an issue's row into view without moving more than it has to, and put the keyboard on it. */
  show: (id: string, focus: boolean) => void;
};

type ListProps = {
  label: string;
  groups: readonly IssueGroup[];
  /** The rows of `groups` that are not folded away, as one run. */
  order: readonly ListIssue[];
  href: (row: ListIssue) => string;
  onOpen: (row: ListIssue) => void;
  openId?: string;
  /** For the whole list, or for each issue where they come from several projects. */
  canEdit: boolean | ((row: ListIssue) => boolean);
  act: Act;
  me?: Id<'members'>;
  menuFor: (row: ListIssue) => MenuItemSpec[];
  onToggle: (status: Status) => void;
  onAdd?: (status: Status) => void;
  checked?: ReadonlySet<string>;
  onCheck?: (index: number, range: boolean) => void;
  /** A phone is choosing rows: a tap ticks one, and does not open it. */
  choosing?: boolean;
  waiting?: ReadonlySet<string>;
  /** The list is ordered by this date, so each row says how long ago it was. */
  dated?: 'updatedAt' | 'createdAt';
  /** The page's clock, for a list that says how long ago. */
  now?: number;
  /** A newer answer is on its way. */
  busy?: boolean;
  before?: ReactNode;
  after?: ReactNode;
  ref?: Ref<IssueListHandle>;
};

/** The rows drawn change once a scroll has gone this far, about two rows, so no single frame has many to make. */
const BAND = 120;
/** Rows kept ready past both edges of the list. */
const SPARE = 540;

/** Which row's status or priority menu is open. */
type Picking = { id: string; kind: 'status' | 'priority' };

type Place = { group: IssueGroup; top: number; rows: number; first: number; foot: number };

/** Where each group stands: its heading, its rows and its last line. All rows are one height, so no row is measured. */
function layout(groups: readonly IssueGroup[], row: number, head: number) {
  let top = 0;
  let first = 0;
  const places = groups.map((group): Place => {
    const n = group.folded ? 0 : group.rows.length;
    const place = { group, top, rows: top + head, first, foot: top + head + n * row };
    top = place.foot + (group.more && !group.folded ? row : 0);
    first += n;
    return place;
  });
  return { places, height: top, count: first };
}

/** The heights the stylesheet gives a row and a heading, so density, text size and the phone need no copy here. */
function useSizes() {
  const probe = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState({ row: 54, head: 60 });
  useLayoutEffect(() => {
    const el = probe.current;
    if (!el) return;
    const read = () => {
      const { height: row, width: head } = el.getBoundingClientRect();
      if (row && head) setSizes((s) => (s.row === row && s.head === head ? s : { row, head }));
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return { probe, ...sizes };
}

/** The last one that fits. */
function last<T>(all: readonly T[], fits: (one: T) => boolean): T | undefined {
  for (let i = all.length - 1; i >= 0; i--) if (fits(all[i])) return all[i];
}
const rowAt = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('[data-issue]') : null;

/**
 * Issues in their groups. Only the rows on screen are in the page, each at its own height, so 5,000 scroll as 50 do.
 * The controls of a row (its status, priority, person, tick box and menu) stand in it only while it is pointed at or has
 * the keyboard. Keys: J K or the arrows move, Enter opens, X ticks, S P I change.
 */
export function IssueList(props: ListProps) {
  const { groups, order, openId, act, me, menuFor, checked, onCheck, choosing, busy, ref } = props;
  const canEdit = (r: ListIssue) => (typeof props.canEdit === 'function' ? props.canEdit(r) : props.canEdit);
  const phone = useIsMobile();
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { probe, row: rowHeight, head } = useSizes();
  const { places, height, count } = useMemo(() => layout(groups, rowHeight, head), [groups, rowHeight, head]);
  const index = useMemo(() => new Map<string, number>(order.map((r, i) => [r.issue._id, i])), [order]);
  const shared = useMemo(() => sharedTitles(order), [order]);
  // The keyboard's row. None until J, K or a row takes focus, so nothing looks chosen on arrival.
  const [cursor, setCursor] = useState<string | null>(null);
  // The row under the pointer, or under a finger: the one the menu is about.
  const [hot, setHot] = useState<string | null>(null);
  const [picking, setPicking] = useState<Picking | null>(null);
  const at = cursor === null ? undefined : index.get(cursor);
  const lastAt = useRef(0);
  const scrolled = useRef(0);
  const focusNext = useRef(false);

  const topOf = useCallback(
    (i: number) => {
      const place = last(places, (p) => p.first <= i && !p.group.folded && !!p.group.rows.length);
      return place ? place.rows + (i - place.first) * rowHeight : 0;
    },
    [places, rowHeight],
  );
  const reveal = useCallback(
    (i: number) => {
      const el = scroller.current;
      if (!el || !list.current) return;
      const top = list.current.offsetTop + topOf(i);
      // The heading over a first row comes into view with it.
      const over = places.some((p) => p.first === i) ? head : 8;
      if (top - over < el.scrollTop) el.scrollTop = top - over;
      else if (top + rowHeight + 8 > el.scrollTop + el.clientHeight)
        el.scrollTop = top + rowHeight + 8 - el.clientHeight;
    },
    [topOf, places, head, rowHeight],
  );
  const focusRow = (id: string) =>
    list.current?.querySelector<HTMLElement>(`[data-issue="${id}"] a`)?.focus({ preventScroll: true });

  // The row the keyboard asked for is in the page by now, wherever the list is scrolled.
  useLayoutEffect(() => {
    if (!focusNext.current || !cursor) return;
    focusNext.current = false;
    if (at !== undefined) reveal(at);
    focusRow(cursor);
  }, [cursor, at, reveal]);
  useEffect(() => {
    if (at !== undefined) lastAt.current = at;
  }, [at]);
  // A row whose status changed is drawn again in its new group. The focus goes with it.
  const focused = useRef(false);
  useLayoutEffect(() => {
    if (focused.current && cursor && document.activeElement === document.body) focusRow(cursor);
  }, [groups, cursor]);

  useImperativeHandle(ref, () => ({
    show: (id, focus) => {
      const i = index.get(id);
      if (i === undefined) return;
      if (focus && cursor === id) focusRow(id);
      else focusNext.current = focus;
      setCursor(id);
      reveal(i);
    },
  }));

  const step = (to: number) => {
    const next = order[Math.max(0, Math.min(count - 1, to))];
    if (!next) return;
    focusNext.current = true;
    if (cursor === next.issue._id) {
      reveal(index.get(cursor)!);
      focusRow(cursor);
    } else setCursor(next.issue._id);
  };
  /** Where the first key goes: the last place the keyboard was, or else the first row in view. */
  const firstStop = () => {
    if (cursor !== null) return lastAt.current;
    const el = scroller.current;
    const y = (el?.scrollTop ?? 0) - (list.current?.offsetTop ?? 0);
    if (y <= head) return 0;
    const place = last(places, (p) => p.top <= y && !p.group.folded) ?? places[0];
    return place ? Math.min(count - 1, place.first + Math.max(0, Math.ceil((y - place.rows) / rowHeight))) : 0;
  };
  const row = at === undefined ? undefined : order[at];
  const keys = !openId && count > 0;
  useListKeys(
    {
      down: () => step(at === undefined ? firstStop() : at + 1),
      up: () => step(at === undefined ? firstStop() : at - 1),
      open: () => row && props.onOpen(row),
      select: () => at !== undefined && onCheck?.(at, false),
    },
    keys,
  );
  // S and P open the row's status and priority menus, I gives it to me. A phone's rows have no such menus.
  const editable = keys && row && canEdit(row) ? row : undefined;
  useEffect(() => {
    if (!editable) return;
    const onKey = (e: KeyboardEvent) => {
      // A held key repeats: one press is one change.
      if (!plainKey(e) || e.shiftKey || e.repeat) return;
      const key = e.key.toLowerCase();
      if ((key === 's' || key === 'p') && !phone) {
        e.preventDefault();
        setPicking({ id: editable.issue._id, kind: key === 's' ? 'status' : 'priority' });
      } else if (key === 'i' && me && editable.issue.assigneeId !== me) {
        e.preventDefault();
        act(editable.issue._id, { assigneeId: me });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editable, phone, me, act]);
  // On a link the arrows are the browser's, unless the link is a row's.
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.defaultPrevented || !(e.target instanceof HTMLAnchorElement) || !rowAt(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || at === undefined) return;
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: count - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    step(to);
  };

  const inside = (e: { target: EventTarget }) => list.current?.contains(e.target as Node);
  const point = (e: PointerEvent) => {
    // A menu lies outside the list in the page and inside it in React. While one is open the row keeps its controls.
    if (!inside(e) || list.current?.querySelector('[data-issue] [aria-expanded="true"]')) return;
    if (e.type !== 'pointerdown' && (e.pointerType === 'touch' || performance.now() - scrolled.current < 120)) return;
    const id = rowAt(e.target)?.dataset.issue ?? null;
    if (id !== hot) setHot(id);
  };
  const onFocus = (e: FocusEvent) => {
    if (!inside(e)) return;
    focused.current = true;
    const id = rowAt(e.target)?.dataset.issue;
    if (id && id !== cursor) setCursor(id);
  };
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !inside(e)) return;
    const link = e.target instanceof Element && e.target.closest('a');
    const id = link && rowAt(link)?.dataset.issue;
    const i = id ? index.get(id) : undefined;
    if (i === undefined) return;
    e.preventDefault();
    if (choosing) onCheck?.(i, false);
    else props.onOpen(order[i]);
  };

  // The controls come a moment after the row is marked, so a held J never waits for them.
  const here = useDeferredValue(cursor);
  const under = useDeferredValue(hot);
  const about = order[index.get(hot ?? cursor ?? '') ?? -1];
  const items = useMemo(() => (about ? menuFor(about) : []), [about, menuFor]);
  // The menu is always for the row it was asked on: a finger, or the keyboard, may have been on another one since.
  const onContextMenu = (e: MouseEvent) => {
    const id = rowAt(e.target)?.dataset.issue;
    if (!id) e.stopPropagation();
    else if (id !== about?.issue._id) flushSync(() => setHot(id));
  };
  const swipe = useSwipeLeft((e) => {
    const { clientX, clientY } = e.changedTouches[0];
    if (phone) rowAt(e.target)?.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }));
  });
  const keyWidth = useMemo(() => order.reduce((n, r) => Math.max(n, r.key.length), 6), [order]);
  const ticking = !!checked?.size || !!choosing;
  const today = new Date().toDateString();

  const draw = (place: Place, i: number) => {
    const r = place.group.rows[i];
    const id = r.issue._id;
    const n = place.first + i;
    const near = !phone && (id === here || id === under || id === picking?.id);
    return (
      <Row
        key={id}
        row={r}
        n={n}
        count={count}
        y={place.rows + i * rowHeight}
        href={props.href(r)}
        shared={shared.has(r.issue.title)}
        stop={cursor && at !== undefined ? id === cursor : n === 0}
        here={id === cursor}
        open={id === openId}
        phone={phone}
        ticked={onCheck ? !!checked?.has(id) : undefined}
        ticking={ticking}
        waiting={props.waiting?.has(id)}
        mine={!!me && r.issue.assigneeId === me}
        age={props.dated && shortAge(r.issue[props.dated] ?? r.issue._creationTime, props.now)}
        day={r.issue.dueDate && today}
        onCheck={near || ticking ? onCheck : undefined}
        tools={
          near
            ? { act: canEdit(r) ? act : undefined, menu: menuFor(r), picking: picking?.id === id ? picking.kind : null, onPicking: setPicking }
            : undefined
        }
      />
    );
  };

  return (
    <div className="issue-scroll" ref={scroller}>
      {props.before}
      <ContextMenu
        items={items}
        render={
          <div
            ref={list}
            className="issue-list"
            role="group"
            aria-label={props.label}
            aria-busy={busy}
            data-selecting={ticking || undefined}
            style={{ '--list-height': `${height}px`, '--key-width': `${Math.min(keyWidth, 12)}ch` } as CSSProperties}
            onPointerOver={point}
            onPointerMove={point}
            onPointerDownCapture={point}
            onPointerLeave={point}
            onFocus={onFocus}
            onBlur={(e) => (focused.current = !e.relatedTarget || !!list.current?.contains(e.relatedTarget))}
            onKeyDown={onKeyDown}
            onClick={onClick}
            onContextMenuCapture={onContextMenu}
            {...swipe}
          />
        }
      >
        <Drawn
          scroller={scroller}
          list={list}
          scrolled={scrolled}
          places={places}
          rowHeight={rowHeight}
          at={at}
          draw={draw}
          onToggle={props.onToggle}
          onAdd={phone ? undefined : props.onAdd}
        />
      </ContextMenu>
      {props.after}
      <div ref={probe} aria-hidden className="issue-probe" />
    </div>
  );
}

/** The headings and the rows near the part in view. The scroll is kept here, so scrolling draws nothing else again. */
function Drawn({
  scroller,
  list,
  scrolled,
  places,
  rowHeight,
  at,
  draw,
  onToggle,
  onAdd,
}: Pick<ListProps, 'onToggle' | 'onAdd'> & {
  scroller: RefObject<HTMLDivElement | null>;
  list: RefObject<HTMLDivElement | null>;
  scrolled: RefObject<number>;
  places: readonly Place[];
  rowHeight: number;
  /** The keyboard's row, which stays in the page wherever the list is scrolled. */
  at?: number;
  draw: (place: Place, i: number) => ReactNode;
}) {
  const [view, setView] = useState({ band: 0, height: 900 });
  // After the page is in place: the list round these rows is not there yet when they first are.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const read = () => {
      const above = list.current?.offsetTop ?? 0;
      const next = { band: Math.max(0, Math.floor((el.scrollTop - above) / BAND)), height: el.clientHeight || 900 };
      setView((v) => (v.band === next.band && v.height === next.height ? v : next));
    };
    const onScroll = () => {
      scrolled.current = performance.now();
      read();
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      watch.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, [scroller, list, scrolled]);
  const from = view.band * BAND - SPARE;
  const to = view.band * BAND + BAND + view.height + SPARE;
  return places.map((place) => {
    const { group, rows, first } = place;
    const rowsIn = group.folded ? 0 : group.rows.length;
    const a = Math.max(0, Math.min(rowsIn, Math.floor((from - rows) / rowHeight)));
    const b = Math.max(a, Math.min(rowsIn, Math.ceil((to - rows) / rowHeight)));
    const own = at !== undefined && at >= first && at < first + rowsIn ? at - first : -1;
    // One run of rows, so the keyboard's row keeps its place in the page, and the focus, as it scrolls out of sight.
    const drawn = [
      ...(own >= 0 && own < a ? [own] : []),
      ...Array.from({ length: b - a }, (_, i) => a + i),
      ...(own >= b ? [own] : []),
    ];
    return (
      <section key={group.status} aria-label={STATUS[group.status].label}>
        <Head
          status={group.status}
          count={group.count}
          folded={group.folded}
          top={place.top}
          onToggle={onToggle}
          onAdd={onAdd}
        />
        {drawn.length > 0 && <ul>{drawn.map((i) => draw(place, i))}</ul>}
        {group.more && !group.folded && (
          <div className="issue-more" style={{ top: place.foot }}>
            {group.more}
          </div>
        )}
      </section>
    );
  });
}

/** A group's heading, which folds it. It is not drawn again as the rows under it come and go. */
const Head = memo(function Head({
  status,
  count,
  folded,
  top,
  onToggle,
  onAdd,
}: Pick<IssueGroup, 'status' | 'count' | 'folded'> & Pick<ListProps, 'onToggle' | 'onAdd'> & { top: number }) {
  const words = STATUS[status].label;
  const Fold = folded ? ChevronRight : ChevronDown;
  return (
    <div className="issue-group" style={{ top }} data-folded={folded || undefined}>
      <h2>
        <Button variant="ghost" aria-expanded={!folded} onClick={() => onToggle(status)}>
          {words}
          <span>{count}</span>
          <Fold aria-hidden />
        </Button>
      </h2>
      {onAdd && (
        <Hint label={`New ${words} issue`}>
          <Button variant="ghost" size="icon-sm" aria-label={`New ${words} issue`} aria-haspopup="dialog" onClick={() => onAdd(status)}>
            <Plus aria-hidden />
          </Button>
        </Hint>
      )}
    </div>
  );
});

type RowProps = {
  row: ListIssue;
  n: number;
  count: number;
  y: number;
  href: string;
  shared: boolean;
  stop: boolean;
  here: boolean;
  open: boolean;
  phone: boolean;
  ticked?: boolean;
  ticking: boolean;
  waiting?: boolean;
  mine: boolean;
  age?: string;
  /** The day it is, so a row's "Today" is drawn again after midnight and not each minute. */
  day?: string;
  onCheck?: (index: number, range: boolean) => void;
  /** What a row can do, while it is pointed at or has the keyboard. */
  tools?: {
    act?: Act;
    menu: MenuItemSpec[];
    picking: Picking['kind'] | null;
    onPicking: (next: (now: Picking | null) => Picking | null) => void;
  };
};

const Row = memo(function Row({ row, tools, phone, ...p }: RowProps) {
  const { issue, key, assignee, project } = row;
  const id = issue._id;
  const name = `${key} ${issue.title}`;
  const act = tools?.act;
  const level = priorityOf(issue.priority);
  const picks = (kind: Picking['kind']) => ({
    open: tools?.picking === kind,
    // Its closing never closes another's that opened meanwhile.
    onOpenChange: (open: boolean) =>
      tools?.onPicking((now) => (open ? { id, kind } : now?.id === id && now.kind === kind ? null : now)),
  });
  const due = issue.dueDate && !isClosed(issue.status) ? dueWords(issue.dueDate, false) : undefined;
  const who = p.waiting
    ? 'Waiting on you'
    : project
      ? project.name
      : whoHas(row, p.mine);
  const tick = p.ticked !== undefined && p.onCheck && (
    <SelectCheck name={key} checked={p.ticked} onCheck={(range) => p.onCheck!(p.n, range)} />
  );
  return (
    <li
      className="issue-row"
      data-issue={id}
      data-select-row=""
      data-here={p.here || undefined}
      data-open={p.open || undefined}
      data-ticked={p.ticked || undefined}
      aria-setsize={p.count}
      aria-posinset={p.n + 1}
      // One this moment made is on its way to the server.
      inert={isNew(id)}
      style={{ top: p.y }}
      // Dropped on its project in the sidebar, it leaves its folder.
      {...dragProps({ kind: 'issue', id, projectId: issue.projectId }, !!act && !phone)}
    >
      {!phone && tick && <span className="issue-tick">{tick}</span>}
      {phone && p.ticking && tick ? (
        tick
      ) : act ? (
        <StatusPicker
          value={issue.status}
          row={name}
          face={{ className: 'issue-state', children: <Dots status={issue.status} decorative /> }}
          onChange={(status) => act(id, { status })}
          {...picks('status')}
        />
      ) : (
        <Dots status={issue.status} />
      )}
      <span className="issue-key" data-slot="issue-key">
        {key}
      </span>
      <a href={p.href} tabIndex={p.stop ? 0 : -1} aria-current={p.open || undefined} draggable={false}>
        {issue.title}
        {p.shared && <span className="sr-only"> {key}</span>}
      </a>
      {act ? (
        <PriorityPicker
          value={issue.priority}
          row={name}
          face={{ className: 'issue-flag', children: <PriorityIcon priority={level} /> }}
          onChange={(priority) => act(id, { priority })}
          {...picks('priority')}
        />
      ) : level === 1 || level === 2 ? (
        <span className="issue-flag">
          <PriorityIcon priority={level} />
        </span>
      ) : (
        !phone && <span className="issue-flag" />
      )}
      <span className="issue-who" data-waiting={p.waiting || undefined} data-empty={!who || undefined}>
        {act && !project && !p.waiting ? (
          <AssigneePicker
            projectId={issue.projectId}
            folderId={issue.folderId}
            value={assignee}
            row={name}
            face={{ className: 'issue-name', children: who ?? 'Assign' }}
            onChange={(assigneeId) => act(id, { assigneeId })}
          />
        ) : (
          who && <span className="issue-name">{who}</span>
        )}
        {p.age ? <time>{p.age}</time> : due && <time data-overdue={due.overdue || undefined}>{due.text}</time>}
      </span>
      {tools && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon-sm" className="issue-dots-menu" aria-label={`More actions for ${key}`} />}
          >
            <Ellipsis aria-hidden />
          </DropdownMenuTrigger>
          <MenuPopup items={tools.menu} />
        </DropdownMenu>
      )}
    </li>
  );
});
