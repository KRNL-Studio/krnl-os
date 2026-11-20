import { useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import {
  Archive,
  ArchiveRestore,
  AtSign,
  ChevronDown,
  CircleDot,
  CircleHelp,
  ClipboardList,
  Clock,
  MessageSquare,
  MoreHorizontal,
  Play,
  Reply,
  ScrollText,
  Trash2,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar } from '@/shell/Avatar';
import { rowAction } from '@/lib/labels';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { noticeKind, type SnoozeChoice } from '../../shared/inbox';
import { useMarkDone, useMarkRead, useSnooze, useUnsnooze, when, type Item } from './actions';
import { SnoozeItems } from './SnoozeItems';

const KIND: Record<Doc<'notifications'>['kind'], { icon: typeof AtSign; label: string }> = {
  mention: { icon: AtSign, label: 'Mentioned you' },
  reply: { icon: Reply, label: 'Replied' },
  question: { icon: CircleHelp, label: 'Needs your answer' },
  assigned: { icon: CircleDot, label: 'Assigned to you' },
  comment: { icon: MessageSquare, label: 'Commented' },
  run: { icon: Play, label: 'Agent run' },
  form_response: { icon: ClipboardList, label: 'New response' },
  errors: { icon: TriangleAlert, label: 'App errors' },
  workspace: { icon: Trash2, label: 'Workspace deletion' },
  rules: { icon: ScrollText, label: 'Working rules' },
  stale: { icon: Clock, label: 'Gone quiet' },
};

/** Which list a row is in: it decides what its buttons do. */
export type Mode = 'open' | 'snoozed' | 'done';

/** A row's tick box, for acting on several rows at once (KOB-52). A group is one row. */
export type Tick = { checked: boolean; onCheck: (range: boolean) => void };

/** Where a notice leads. */
function useOpenItem() {
  const w = useWorkspace();
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}`;
  return (item: Item) => {
    const { n, projectId } = item;
    if (n.issueId && projectId) navigate(`${base}/p/${projectId}/issues/${n.issueId}`);
    // A comment on a card opens the board with that card's comments showing (KOB-156).
    else if (n.boardId) {
      const card = n.cardId ? `?card=${encodeURIComponent(n.cardId)}` : '';
      navigate(`${base}${projectId ? `/p/${projectId}` : ''}/boards/${n.boardId}${card}`);
    } else if (n.docId) {
      // A mention opens the page at its block (KOB-60). A page outside a project lives at the workspace.
      const block = n.blockId ? `?block=${encodeURIComponent(n.blockId)}` : '';
      navigate(`${base}${projectId ? `/p/${projectId}` : ''}/docs/${n.docId}${block}`);
    }
    else if (n.channelId) {
      // The thread opens at its root, so a reply's notice shows the whole thread, not the reply alone.
      const thread = item.threadId ? `?m=${item.threadId}` : '';
      navigate(
        projectId ? `${base}/p/${projectId}/chat/${n.channelId}${thread}` : `${base}/chat/${n.channelId}${thread}`,
      );
    } else if (n.runId) navigate(`${base}/agents?run=${n.runId}`);
    // A run's notice about several issues it left (KOB-52) opens their project's issues, as a done notice does.
    else if (n.kind === 'run' && !n.issueIds?.length) navigate(`${base}/agents`);
    // Several issues given at once (KOB-52) are listed together on My issues, and several done in their project.
    else if (n.kind === 'assigned') navigate(`${base}/my-issues`);
    // The day's stale issues in a project (KOB-129) open its list with the Stale filter on.
    else if (n.kind === 'stale' && projectId) navigate(`${base}/p/${projectId}/issues?stale=1`);
    else if (n.issueIds?.length && projectId) navigate(`${base}/p/${projectId}/issues`);
    // A workspace being deleted, or not any more (KOB-17): Settings is where an owner cancels.
    else if (n.kind === 'workspace') navigate(`${base}/settings`);
    // Working rules changed (KOB-124): the workspace's are in Settings, which links each project's.
    else if (n.kind === 'rules') navigate(`${base}/settings/rules`);
  };
}

/** One item. `nested` is one of the rest of a group, shown under its first. */
export function Row({ item, mode, nested, tick }: { item: Item; mode: Mode; nested?: boolean; tick?: Tick }) {
  const markRead = useMutation(api.inbox.markRead);
  const setDone = useMutation(api.inbox.setDone);
  const markDone = useMarkDone();
  const snooze = useSnooze();
  const unsnooze = useUnsnooze();
  const openItem = useOpenItem();
  const { n } = item;
  const body = (
    <RowBody
      item={item}
      mode={mode}
      unread={!n.readAt}
      nested={nested}
      onOpen={() => {
        void markRead({ id: n._id });
        openItem(item);
      }}
      onDone={() => (mode === 'done' ? void setDone({ id: n._id, done: false }) : void markDone([n._id]))}
      onSnooze={(choice) => void snooze([n._id], choice)}
      onWake={() => void unsnooze([n._id])}
      tick={tick}
    />
  );
  return nested ? body : <li data-select-row={tick ? '' : undefined}>{body}</li>;
}

/** Several open items from one source: the newest, with the rest a click away. Opening it marks them
 *  all read, and the buttons on it act on the whole group and on nothing outside it. */
export function Group({ items, tick }: { items: Item[]; tick?: Tick }) {
  const [expanded, setExpanded] = useState(false);
  const markRead = useMarkRead();
  const markDone = useMarkDone();
  const snooze = useSnooze();
  const openItem = useOpenItem();
  const [head, ...rest] = items;
  const ids = items.map((i) => i.n._id);
  const unreadIds = items.filter((i) => !i.n.readAt).map((i) => i.n._id);
  const restId = `inbox-group-${head.n._id}`;
  const unread = unreadIds.length > 0;
  return (
    // The tint goes on the whole group, so the row and its toggle read as one.
    <li className={cn(unread && 'bg-brand/[0.035]')} data-select-row={tick ? '' : undefined}>
      <RowBody
        item={head}
        mode="open"
        unread={unread}
        tinted={false}
        count={items.length}
        onOpen={() => {
          if (unreadIds.length) void markRead(unreadIds);
          openItem(head);
        }}
        onDone={() => void markDone(ids)}
        onSnooze={(choice) => void snooze(ids, choice)}
        tick={tick}
      />
      <button
        type="button"
        className="inbox-more flex items-center gap-1 pb-3 pl-21 text-xs font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        aria-controls={restId}
        onClick={() => setExpanded((e) => !e)}
      >
        {expanded ? 'Show less' : `+${rest.length} more`}
        <span className="sr-only"> from {head.source.name}</span>
        <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} aria-hidden />
      </button>
      {expanded && (
        <ul
          id={restId}
          className="inbox-nested divide-y divide-border/50 border-t border-border/50 bg-muted/20"
          aria-label={`${rest.length} more from ${head.source.name}`}
        >
          {rest.map((i) => (
            <li key={i.n._id}>
              <Row item={i} mode="open" nested />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function RowBody({
  item,
  mode,
  unread,
  tinted = unread,
  count,
  nested,
  onOpen,
  onDone,
  onSnooze,
  onWake,
  tick,
}: {
  item: Item;
  mode: Mode;
  unread: boolean;
  /** Whether the row carries the unread tint itself. */
  tinted?: boolean;
  /** How many items a group's row stands for. */
  count?: number;
  nested?: boolean;
  onOpen: () => void;
  onDone: () => void;
  onSnooze: (choice: SnoozeChoice) => void;
  onWake?: () => void;
  tick?: Tick;
}) {
  const { n, actor, source } = item;
  const k = KIND[noticeKind(n)];
  // Every button on a row says which row it is on, since a list of them is read button by button.
  const row = count ? `${source.name} (${count} items)` : n.title;
  const doneLabel = mode === 'done' ? `Move back to open: ${n.title}` : `Mark done: ${row}`;
  const snoozeLabel = `Snooze: ${row}`;
  const wakeLabel = `Bring back now: ${row}`;
  const DoneIcon = mode === 'done' ? ArchiveRestore : Archive;
  const meta =
    mode === 'snoozed' && n.snoozedUntil
      ? `Back ${when(n.snoozedUntil)}`
      : formatDistanceToNowStrict(n._creationTime, { addSuffix: true });
  return (
    <div
      className={cn(
        'inbox-row group flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-muted/40',
        // Under the first row's title, past its tick box and avatar.
        nested && 'pl-21',
        tinted && 'bg-brand/[0.035]',
      )}
    >
      {tick && (
        <input
          type="checkbox"
          className="select-check mt-1.5"
          aria-label={rowAction('Select', row)}
          checked={tick.checked}
          onChange={() => undefined}
          onClick={(e) => tick.onCheck(e.shiftKey)}
        />
      )}
      {actor ? (
        <Avatar name={actor.name} agent={actor.kind === 'agent'} size={nested ? 22 : 28} />
      ) : (
        <k.icon className={cn('p-1 text-muted-foreground', nested ? 'size-5.5' : 'size-7')} aria-hidden />
      )}
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2 text-base">
          {unread && <span className="size-2 shrink-0 rounded-full bg-brand" role="img" aria-label="Unread" />}
          <span className={cn('inbox-title truncate', nested ? 'font-normal' : 'font-medium')}>{n.title}</span>
          {!!count && count > 1 && (
            <>
              <span
                className="shrink-0 rounded-full bg-muted px-1.5 text-xs font-medium text-muted-foreground tabular-nums"
                aria-hidden
              >
                {count}
              </span>
              <span className="sr-only">{count} items</span>
            </>
          )}
        </span>
        <span className="inbox-meta mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <k.icon className="size-3.5" aria-hidden />
          {actor ? `${actor.name} · ` : ''}
          {k.label} · {meta}
        </span>
        {n.preview && (
          <span className="inbox-preview mt-1 line-clamp-2 block text-base text-muted-foreground">{n.preview}</span>
        )}
      </button>
      {/* On a phone the actions fold into one menu. */}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              data-mobile-only
              className="hidden"
              variant="ghost"
              size="icon-sm"
              aria-label={`Actions for ${row}`}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          {mode === 'snoozed' && onWake && (
            <DropdownMenuItem onClick={onWake}>
              <Undo2 />
              Bring back now
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={onDone}>
            <DoneIcon />
            {mode === 'done' ? 'Move back to open' : 'Mark done'}
          </DropdownMenuItem>
          {mode === 'open' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>Snooze</DropdownMenuLabel>
                <SnoozeItems onSnooze={onSnooze} />
              </DropdownMenuGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <div
        data-mobile-hide
        className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
      >
        {mode === 'open' && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={snoozeLabel} title="Snooze" />}
            >
              <Clock />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <SnoozeItems onSnooze={onSnooze} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {mode === 'snoozed' && onWake && (
          <Button variant="ghost" size="icon-sm" aria-label={wakeLabel} title="Bring back now" onClick={onWake}>
            <Undo2 />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={doneLabel}
          title={mode === 'done' ? 'Move back to open' : 'Mark done'}
          onClick={onDone}
        >
          <DoneIcon />
        </Button>
      </div>
    </div>
  );
}
