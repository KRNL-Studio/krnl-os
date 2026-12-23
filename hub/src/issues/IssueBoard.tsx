import { memo, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Plus } from 'lucide-react';
import { PIN_LABEL } from '../../shared/pinTitle';
import type { Id } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { SelectCheck } from '@/components/SelectionBar';
import { Button } from '@/components/ui/button';
import { ContextMenu, MenuSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { FolderChip } from '@/folders/FolderUI';
import type { FolderTree } from '@/folders/model';
import { useIsMobile } from '@/hooks/use-mobile';
import { useCardDrag } from './cardDrag';
import { Dots } from './Dots';
import { checklistProgress } from './checklist';
import { sharedTitles, whoHas, type IssueGroup, type ListIssue } from './IssueList';
import { dueWords, isClosed, priorityOf, PriorityIcon, STATUS, type Status } from './meta';
import { isNew } from './optimistic';

export type Move = (issueId: Id<'issues'>, status: Status, before?: Id<'issues'>, after?: Id<'issues'>) => void;

type BoardProps = {
  /** One group a lane, each in the board's own order. */
  groups: readonly IssueGroup[];
  tree: FolderTree;
  href: (row: ListIssue) => string;
  onOpen: (row: ListIssue) => void;
  openId?: string;
  canEdit: boolean;
  me?: string;
  onMove: Move;
  menuFor: (row: ListIssue) => MenuItemSpec[];
  onAdd?: (status: Status) => void;
  checked: ReadonlySet<string>;
  onCheck?: (index: number, range: boolean) => void;
  busy: boolean;
};

const cardAt = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('[data-card]') : null;

/** Issues by status, side by side. Pick a card up to move it: with a mouse at once, with a finger after a short hold. */
export function IssueBoard({ groups, onMove, menuFor, onOpen, checked, busy, ...p }: BoardProps) {
  const board = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(groups.flatMap((g) => g.rows.map((r) => [r.issue._id as string, r]))), [groups]);
  const shared = useMemo(() => sharedTitles(groups.flatMap((g) => g.rows)), [groups]);
  const [about, setAbout] = useState<string | null>(null);
  // Under a finger a hold picks the card up, so its menu opens when the finger leaves without having moved.
  const [touch, setTouch] = useState(false);
  const [sheet, setSheet] = useState(false);
  const row = about ? byId.get(about) : undefined;
  const items = useMemo(() => (row ? menuFor(row) : []), [row, menuFor]);

  const drag = useCardDrag(board, {
    enabled: p.canEdit,
    onDrop: (id, status, index) => {
      const lane = groups.find((g) => g.status === status)?.rows.filter((r) => r.issue._id !== id) ?? [];
      const from = byId.get(id);
      if (!from) return;
      // Closed lanes list the latest first, highest rank on top, so the card shown above has the higher rank.
      const [above, below] = [lane[index - 1], lane[index]];
      const [before, after] = isClosed(status) ? [below, above] : [above, below];
      onMove(from.issue._id, status, before?.issue._id, after?.issue._id);
    },
    onHeld: () => setSheet(true),
  });

  const onPointerDown = (e: PointerEvent) => {
    const id = cardAt(e.target)?.dataset.card ?? null;
    if (id !== about) setAbout(id);
    if ((e.pointerType === 'touch') !== touch) setTouch(!touch);
    drag(e);
  };
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element && e.target.closest('a');
    const r = link && byId.get(cardAt(link)?.dataset.card ?? '');
    if (!r) return;
    e.preventDefault();
    onOpen(r);
  };
  // Which card is the first of each lane, counted across the board.
  const firsts = groups.map((_, i) => groups.slice(0, i).reduce((n, g) => n + g.rows.length, 0));
  return (
    <>
      <ContextMenu
        items={items}
        disabled={touch}
        render={
          <div
            ref={board}
            className="issue-board"
            role="group"
            aria-label="Issues by status"
            aria-busy={busy}
            data-selecting={checked.size > 0 || undefined}
            onPointerDownCapture={onPointerDown}
            onFocus={(e) => setAbout(cardAt(e.target)?.dataset.card ?? null)}
            onClick={onClick}
          />
        }
      >
        {groups.map((group, i) => (
          <Lane key={group.status} {...p} group={group} first={firsts[i]} shared={shared} checked={checked} />
        ))}
      </ContextMenu>
      <MenuSheet items={items} open={sheet} onOpenChange={setSheet} />
    </>
  );
}

type LaneProps = Pick<BoardProps, 'tree' | 'href' | 'openId' | 'canEdit' | 'me' | 'onAdd' | 'checked' | 'onCheck'> & {
  group: IssueGroup;
  /** How many cards stand in the lanes before this one. */
  first: number;
  shared: ReadonlySet<string>;
};

function Lane({ group, first, shared, tree, href, openId, canEdit, me, onAdd, checked, onCheck }: LaneProps) {
  const { status, rows } = group;
  const scroll = useRef<HTMLOListElement>(null);
  const words = STATUS[status].label;
  // The app does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    getItemKey: (i) => rows[i].issue._id,
    estimateSize: () => 104,
    overscan: 4,
  });
  return (
    <section className="issue-lane" aria-label={`${words}, ${group.count} issues`} data-lane={status}>
      <h2>
        <Dots status={status} decorative />
        {words}
        <span>{group.count}</span>
        {onAdd && (
          <Hint label={`New ${words} issue`}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`New ${words} issue`}
              aria-haspopup="dialog"
              onClick={() => onAdd(status)}
            >
              <Plus />
            </Button>
          </Hint>
        )}
      </h2>
      <ol ref={scroll} tabIndex={-1}>
        <li aria-hidden style={{ '--lane-height': `${virtual.getTotalSize()}px` } as CSSProperties} />
        {virtual.getVirtualItems().map(({ index, key, start }) => {
          const r = rows[index];
          return (
            <li
              key={key}
              ref={virtual.measureElement}
              data-index={index}
              data-card={r.issue._id}
              inert={isNew(r.issue._id)}
              data-select-row=""
              data-open={r.issue._id === openId || undefined}
              data-ticked={checked.has(r.issue._id) || undefined}
              style={{ transform: `translateY(${start}px)` }}
            >
              <Card
                row={r}
                n={first + index}
                href={href(r)}
                shared={shared.has(r.issue.title)}
                tree={tree}
                mine={!!me && r.issue.assigneeId === me}
                ticked={checked.has(r.issue._id)}
                onCheck={canEdit ? onCheck : undefined}
              />
            </li>
          );
        })}
      </ol>
      {group.more && <p>{group.more}</p>}
    </section>
  );
}

/** A card: its title, then its key, what matters about it and who has it. */
const Card = memo(function Card({
  row,
  n,
  href,
  shared,
  tree,
  mine,
  ticked,
  onCheck,
}: {
  row: ListIssue;
  n: number;
  href: string;
  shared: boolean;
  tree: FolderTree;
  mine: boolean;
  ticked: boolean;
  onCheck?: (index: number, range: boolean) => void;
}) {
  const { issue, key } = row;
  const phone = useIsMobile();
  const level = priorityOf(issue.priority);
  const kids = issue.children;
  const list = checklistProgress(issue);
  const due = issue.dueDate && !isClosed(issue.status) ? dueWords(issue.dueDate, false) : undefined;
  const labels = issue.labels.filter((l) => l !== PIN_LABEL).slice(0, 2);
  return (
    <div className="issue-card">
      <a href={href} draggable={false}>
        {issue.title}
        {shared && <span className="sr-only"> {key}</span>}
      </a>
      {(labels.length > 0 || due || !!kids?.total || list || !!issue.review?.blocking || issue.folderId) && (
        <p>
          {due && <span data-overdue={due.overdue || undefined}>{due.text}</span>}
          {!!kids?.total && (
            <span>
              {kids.done}/{kids.total} sub-issues
            </span>
          )}
          {list && (
            <span>
              {list.done}/{list.total} done
            </span>
          )}
          {!!issue.review?.blocking && <span data-overdue="">{issue.review.blocking} blocking</span>}
          {labels.map((l) => (
            <span key={l}>{l}</span>
          ))}
          <FolderChip tree={tree} folderId={issue.folderId} />
        </p>
      )}
      <div>
        {onCheck && !phone && <SelectCheck name={key} checked={ticked} onCheck={(range) => onCheck(n, range)} />}
        <span className="issue-key">{key}</span>
        {(level === 1 || level === 2) && <PriorityIcon priority={level} />}
        {row.assignee && <span>{whoHas(row, mine)}</span>}
      </div>
    </div>
  );
});
