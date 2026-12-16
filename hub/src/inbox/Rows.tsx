import { Archive, ArchiveRestore, ChevronDown, Clock, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ListRow } from '@/components/ui/list-row';
import { Hint } from '@/components/Hint';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { useMinute } from '@/lib/useMinute';
import { noticeKind } from '../../shared/inbox';
import { isWaiting, shortAgo, when, type Item } from './actions';
import { KIND, rowMenu, type Actions, type Mode, type Tick } from './model';
import { SnoozeItems } from './SnoozeItems';

/** The person or agent it came from, else the kind's icon, in the same 24 px box. */
function Lead({ item }: { item: Item }) {
  const { actor, n } = item;
  if (actor) return <Avatar name={actor.name} agent={actor.kind === 'agent'} size="md" />;
  const k = KIND[noticeKind(n)];
  return (
    <span className="flex size-6 items-center justify-center text-faint-foreground">
      <k.icon className="size-4" aria-hidden />
    </span>
  );
}

/** The hover actions: Snooze and Mark done (or their opposites), each with its key. Not on a phone, where "⋯" has them. */
function Quick({ items, mode, label, act }: { items: Item[]; mode: Mode; label: string; act: Actions }) {
  return (
    // A click in the snooze menu bubbles up the React tree from its portal; it must not also open the row.
    <span className="inbox-quick flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
      {mode === 'open' && (
        <DropdownMenu>
          <Hint label="Snooze" shortcut="list.hide">
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={`Snooze: ${label}`} />}>
              <Clock aria-hidden />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" width="md">
            <SnoozeItems onSnooze={(choice) => act.snooze(items, choice)} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {mode === 'snoozed' && (
        <Hint label="Bring back now">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Bring back now: ${label}`}
            onClick={() => act.wake(items)}
          >
            <Undo2 aria-hidden />
          </Button>
        </Hint>
      )}
      <Hint label={mode === 'done' ? 'Move back to open' : 'Mark done'} shortcut="list.edit">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`${mode === 'done' ? 'Move back to open' : 'Mark done'}: ${label}`}
          onClick={() => act.done(items)}
        >
          {mode === 'done' ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
        </Button>
      </Hint>
    </span>
  );
}

export type InboxRowProps = {
  /** One item, or a group from one source with the newest first. */
  items: Item[];
  mode: Mode;
  act: Actions;
  current?: boolean;
  tick?: Tick;
  /** One of the rest of a group, shown under its first. */
  nested?: boolean;
  /** For a group: whether the rest show. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
};

/**
 * One inbox row (docs/design/kernel-ui-spec.md 7, Inbox): a two-line ListRow with the sender's avatar, the title
 * (500 while unread, text-2 once read), what was said on the second line and the time on the right. A question
 * waiting on the viewer has the orange dot in the gutter and, on the hovered or current row, an Answer button.
 */
export function InboxRow({ items, mode, act, current, tick, nested, expanded, onExpandedChange }: InboxRowProps) {
  const w = useWorkspace();
  const mobile = useIsMobile();
  const [head, ...rest] = items;
  const { n, source } = head;
  const k = KIND[noticeKind(n)];
  const group = items.length > 1;
  const unread = items.some((i) => !i.n.readAt);
  const waiting = mode === 'open' && items.some(isWaiting);
  // Every control on a row says which row it is on, since a list of them is read control by control.
  const label = group ? `${source.name} (${items.length} items)` : n.title;
  const project = head.projectId ? w.projects.find((p) => p.project._id === head.projectId)?.project.name : undefined;
  // The shared minute clock re-renders the row, so "5m" keeps ageing while the inbox stays open.
  const now = useMinute();
  const time =
    mode === 'snoozed' && n.snoozedUntil ? `Back ${when(n.snoozedUntil, now)}` : shortAgo(n._creationTime, now);
  const toggle = group && (
    <Hint label={expanded ? 'Show less' : `Show ${rest.length} more`}>
      <Button
        variant="ghost"
        size="xs"
        aria-expanded={!!expanded}
        aria-label={`${expanded ? 'Show less' : `+${rest.length} more`} from ${source.name}`}
        onClick={() => onExpandedChange?.(!expanded)}
        className="inbox-group-toggle h-4 gap-0.5 rounded-full bg-fill-selected px-1.5 text-2xs font-medium text-muted-foreground tabular-nums hover:bg-fill-pressed"
      >
        {items.length}
        <ChevronDown
          aria-hidden
          className={cn('size-3 transition-transform duration-(--dur-fast)', expanded && 'rotate-180')}
        />
      </Button>
    </Hint>
  );
  const answer = waiting ? (
    <Button variant="attention" size="xs" onClick={() => act.open(items)}>
      Answer
    </Button>
  ) : undefined;
  return (
    <ListRow
      title={n.title}
      titleWeight={unread ? 500 : 400}
      meta={
        toggle || project ? (
          <span className="inline-flex items-center gap-2">
            {toggle}
            {project}
          </span>
        ) : undefined
      }
      secondary={n.preview || (n.title.toLowerCase().startsWith(k.label.toLowerCase()) ? undefined : k.label)}
      lead={[<Lead key="lead" item={head} />]}
      trailing={[
        <span key="time" className="whitespace-nowrap">
          {time}
        </span>,
      ]}
      current={current}
      selected={tick?.checked}
      onSelectedChange={tick ? (_v, range) => tick.onCheck(range) : undefined}
      waiting={waiting}
      attention={
        // On a phone the attention slot takes the time's place on the current row, so it holds Answer alone and
        // only on a waiting row; Snooze and Mark done are in the row's "⋯" there.
        mobile ? (
          answer
        ) : (
          <span className="flex items-center gap-1">
            {answer}
            <Quick items={items} mode={mode} label={label} act={act} />
          </span>
        )
      }
      onOpen={() => act.open(items)}
      menu={rowMenu(items, mode, act, onExpandedChange && { expanded: !!expanded, onExpandedChange })}
      menuLabel={`Actions for ${label}`}
      className={cn('inbox-row', !unread && 'inbox-read', nested && 'inbox-nested')}
    />
  );
}
