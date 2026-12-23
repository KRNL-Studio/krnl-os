import { ArchiveRestore, Check, Plus, Minus } from 'lucide-react';
import { noticeKind } from '../../shared/inbox';
import type { Request } from '@/agents/RunRequests';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { ListRow } from '@/components/ui/list-row';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiName } from '@/lib/aiName';
import { cameIn, when } from '@/lib/dates';
import { useMinute } from '@/lib/useMinute';
import { cn } from '@/lib/utils';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { WorkspaceTile } from '@/shell/WorkspaceTile';
import type { OtherSpace } from '@/spaces/context';
import { stateLine } from '@/spaces/words';
import type { Handoff } from '../../shared/api';
import { isWaiting, type Item } from './actions';
import { handoffLine, KIND, placeOf, rowMenu, type Mode, type RowActions, type Tick } from './model';
import { Placed, PlainRow, type OneRow } from './PlainRow';
import type { Review } from './reviews';
import { headline, ready, titleOf, toRun } from './words';

export function RequestLine({ q, ...p }: OneRow & { q: Request }) {
  const now = useMinute();
  const asks = `${q.asker} asks for ${aiName(q.agent)}`;
  return (
    <PlainRow
      {...p}
      waiting
      title={headline(toRun(q).text).head}
      small={<Placed place={asks} time={cameIn(q._creationTime, now)} />}
      face={<Avatar key="face" name={q.asker} size="md" />}
    />
  );
}

export function HandoffRow({ note, ...p }: OneRow & { note: Handoff }) {
  return <PlainRow {...p} title={aiName(note.doing)} small={<Placed place={handoffLine(note)} />} face={<Avatar key="face" name={note.writtenBy} agent size="md" />} />;
}

export type InboxRowProps = OneRow & {
  /** One item, or a group from one source with the newest first. */
  items: Item[];
  mode: Mode;
  act: RowActions;
  /** It is work that waits for this person to look at it. */
  review?: Review;
  /** Its place in the list, for its controls' names, when another row has the same title. */
  position?: number;
  tick?: Tick;
  /** One of the rest of a group, shown under its first. */
  nested?: boolean;
  /** For a group: whether the rest show. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
};

export function InboxRow({ items, mode, act, review, active, current, onOpen, position, tick, nested, expanded, onExpandedChange }: InboxRowProps) {
  const w = useWorkspace();
  const mobile = useIsMobile();
  // The shared minute clock draws the row again, so "16:52" becomes "Yesterday" while the page stays open.
  const now = useMinute();
  const [head, ...rest] = items;
  const { n, source, actor } = head;
  const kind = KIND[noticeKind(n)];
  const waiting = mode === 'open' && (!!review || isWaiting(head));
  // Every control on a row says which row it is on, since a list of them is read control by control.
  const from = aiName(source.name);
  const name = rest.length ? `${from} (${items.length} items)` : aiName(n.title);
  const label = position ? `${name}, item ${position}` : name;
  const time = mode === 'snoozed' && n.snoozedUntil ? `back ${when(n.snoozedUntil, now)}` : cameIn(n._creationTime, now);
  const title = review ? ready(review.title) : titleOf(head, w.me.name);
  const place = placeOf(head, w);
  const back = mode === 'done';
  return (
    <ListRow
      className={cn('inbox-row', waiting ? 'inbox-waiting' : 'inbox-update', nested && 'inbox-nested')}
      title={
        position ? (
          <>
            {title}
            <span className="sr-only">, item {position}</span>
          </>
        ) : (
          title
        )
      }
      lead={[
        actor ? (
          <Avatar key="face" name={actor.name} agent={actor.kind === 'agent' || !!n.mcpClient} size="md" />
        ) : (
          <kind.icon key="face" aria-hidden />
        ),
      ]}
      secondary={<Placed place={place} time={time} />}
      count={
        rest.length ? (
          <Hint label={expanded ? 'Show less' : `Show ${rest.length} more`}>
            <Button
              variant="ghost"
              size="xs"
              className="inbox-group-toggle"
              aria-expanded={!!expanded}
              aria-label={`${expanded ? 'Show less' : `+${rest.length} more`} from ${from}`}
              onClick={() => onExpandedChange?.(!expanded)}
            >
              {expanded ? <Minus aria-hidden /> : <Plus aria-hidden />}
              {rest.length}
            </Button>
          </Hint>
        ) : undefined
      }
      read={!waiting && items.every((i) => i.n.readAt)}
      waiting={waiting}
      active={active}
      current={current}
      selected={tick?.checked}
      onSelectedChange={tick ? (_v, range) => tick.onCheck(range) : undefined}
      checkLabel={position ? `Select ${label}` : undefined}
      attention={
        mobile ? undefined : (
          <Hint label={back ? 'Put it back' : 'Done with this'} shortcut="list.edit">
            <Button
              requiresServer
              variant="ghost"
              size="icon-sm"
              aria-label={`${back ? 'Put back' : 'Done with'}: ${label}`}
              onClick={() => void act.done(items)}
            >
              {back ? <ArchiveRestore aria-hidden /> : <Check aria-hidden />}
            </Button>
          </Hint>
        )
      }
      onOpen={onOpen}
      menu={rowMenu(items, mode, act, onExpandedChange && { expanded: !!expanded, onExpandedChange })}
      menuLabel={`Actions for ${label}`}
    />
  );
}

/** A space that cannot be asked now: why, and what it last had. Opening it goes there, which wakes one that sleeps. */
export function SpaceRow({ space, state, onOpen }: { space: OtherSpace; state: Exclude<OtherSpace['state'], 'ready'>; onOpen: () => void }) {
  return (
    <PlainRow
      title={space.name}
      small={stateLine(state, space.count)}
      waiting={state === 'asleep' && !!space.count?.waiting}
      face={<WorkspaceTile key="face" name={space.name} />}
      onOpen={onOpen}
    />
  );
}
