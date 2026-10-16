import { useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import { Archive, ArchiveRestore, ArrowRight, AtSign, CheckCheck, ChevronDown, CircleDot, CircleHelp, FolderPlus, Hash, MessageSquare, MoreHorizontal, Play, Reply, UserPlus } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { isAdmin, useShellActions, useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { toastError } from '@/lib/errors';

type Item = FunctionReturnType<typeof api.inbox.list>[number];

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const KIND = {
  mention: { icon: AtSign, label: 'Mentioned you' },
  reply: { icon: Reply, label: 'Replied' },
  question: { icon: CircleHelp, label: 'Needs your answer' },
  assigned: { icon: CircleDot, label: 'Assigned to you' },
  comment: { icon: MessageSquare, label: 'Commented' },
  run: { icon: Play, label: 'Agent run' },
} as const;

/** Where a notice came from, for grouping: the thread for a reply, else the channel. A question
 *  stays on its own, since each one needs its own answer. */
function sourceOf(i: Item): string {
  const { n } = i;
  if (n.kind === 'question') return n._id;
  if (i.threadId && n.messageId && i.threadId !== n.messageId) return `thread:${i.threadId}`;
  if (n.channelId) return `channel:${n.channelId}`;
  return n._id;
}

/** Open items from one source, newest first. The list arrives newest first, so the first item of
 *  each source is its latest. */
function groupBySource(items: Item[]): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const i of items) {
    const key = sourceOf(i);
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  return [...groups.values()];
}

/** Move items back to open after a bulk move to Done. Each stamp is one call's worth of items. */
function useUndoDone() {
  const w = useWorkspace();
  const restore = useMutation(api.inbox.restoreDone);
  return (stamps: number[], count: number) => {
    const undo = async () => {
      try {
        for (const at of new Set(stamps)) {
          for (let more = true, rounds = 0; more && rounds < 100; rounds++) more = await restore({ workspaceId: w.workspace._id, at });
        }
      } catch (e) {
        toastError(e);
      }
    };
    toast(`Moved ${count} ${count === 1 ? 'item' : 'items'} to Done`, { duration: 6000, action: { label: 'Undo', onClick: () => void undo() } });
  };
}

export function Inbox() {
  const w = useWorkspace();
  const [tab, setTab] = useState<'open' | 'done'>('open');
  const items = useQuery(api.inbox.list, { workspaceId: w.workspace._id, done: tab === 'done' });
  const markAll = useMutation(api.inbox.markAllRead);
  const markAllDone = useMutation(api.inbox.markAllDone);
  const offerUndo = useUndoDone();
  const [clearing, setClearing] = useState(false);
  const unread = items?.filter((i) => !i.n.readAt).length ?? 0;
  // The badge counts every unread item, not only the ones listed here.
  const badge = useQuery(api.inbox.unreadCount, { workspaceId: w.workspace._id });
  // Done items are listed one by one, so each can be moved back on its own.
  const groups = useMemo(() => (items ? (tab === 'open' ? groupBySource(items) : items.map((i) => [i])) : []), [items, tab]);
  // Each call marks a bounded batch; keep going until none are left.
  const markEverything = async () => {
    try {
      for (let more = true, rounds = 0; more && rounds < 100; rounds++) more = await markAll({ workspaceId: w.workspace._id });
    } catch (e) {
      toastError(e);
    }
  };
  // No confirmation: the toast offers Undo, and the Done tab holds the items to move back.
  const doneEverything = async () => {
    setClearing(true);
    const stamps: number[] = [];
    let count = 0;
    try {
      for (let more = true, rounds = 0; more && rounds < 100; rounds++) {
        const r = await markAllDone({ workspaceId: w.workspace._id });
        stamps.push(r.at);
        count += r.moved;
        more = r.more;
      }
    } catch (e) {
      toastError(e);
    } finally {
      setClearing(false);
    }
    if (count) offerUndo(stamps, count);
  };

  return (
    <>
      <PageHeader title="Inbox" />
      <div className="mx-auto w-full max-w-3xl px-3 py-4">
        <div className="animate-rise px-1 pt-3 pb-5 sm:pt-5">
          <p className="text-md font-medium">
            {greeting()}, <span className="font-serif font-normal tracking-normal italic">{w.me.name.split(' ')[0]}</span>
          </p>
          <p className="mt-1 text-base text-muted-foreground">
            {items === undefined ? '\u00a0' : unread ? `${unread} unread ${unread === 1 ? 'item is' : 'items are'} waiting for you.` : 'You are all caught up.'}
          </p>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Tabs value={tab} onValueChange={(v) => setTab(v as 'open' | 'done')}>
            <TabsList>
              <TabsTrigger value="open">Open</TabsTrigger>
              <TabsTrigger value="done">Done</TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === 'open' && !!items?.length && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button variant="ghost" size="sm" className="shrink-0 whitespace-nowrap text-muted-foreground" disabled={clearing} />}
              >
                Mark all <ChevronDown aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                <DropdownMenuItem disabled={!unread && !badge} onClick={() => void markEverything()}>
                  <CheckCheck />
                  <span>
                    <span className="block">Mark all read</span>
                    <span className="block text-xs text-muted-foreground">Clears the unread dots. Items stay open.</span>
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void doneEverything()}>
                  <Archive />
                  <span>
                    <span className="block">Mark all done</span>
                    <span className="block text-xs text-muted-foreground">Moves everything to Done. You can undo.</span>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {groups.length > 0 && (
          <ul className="animate-rise mt-3 divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised" aria-label={tab === 'open' ? 'Open inbox items' : 'Done inbox items'}>
            {groups.map((g) => (g.length > 1 ? <Group key={g[0].n._id} items={g} /> : <Row key={g[0].n._id} item={g[0]} />))}
          </ul>
        )}
        {items && !items.length && tab === 'open' && !w.projects.length && <GetStarted />}
        {items && !items.length && !(tab === 'open' && !w.projects.length) && (
          <Empty title={tab === 'open' ? 'Nothing needs you' : 'Nothing done yet'}>
            {tab === 'open'
              ? 'Mentions, questions from agents, assignments and finished runs land here.'
              : 'Items you mark done move here.'}
          </Empty>
        )}
      </div>
    </>
  );
}

/** The first five minutes: a new workspace has a #general and nothing else, so say what to do next. */
function GetStarted() {
  const w = useWorkspace();
  const { newProject, invite } = useShellActions();
  const general = w.channels.find((c) => !c.projectId);
  const step = 'group flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition-colors hover:bg-muted/50';
  const icon = 'flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary';
  return (
    <section className="animate-rise mt-6 rounded-2xl bg-card p-2 shadow-raised" aria-label="Get started">
      <h3 className="px-3 pt-2 pb-1 font-display text-lg font-bold tracking-[-0.02em]">Get started</h3>
      <p className="px-3 pb-2 text-base text-muted-foreground">A project holds a team's issues, docs, boards and chat. Start with one.</p>
      {w.me.role !== 'guest' && (
        <button type="button" className={step} onClick={newProject}>
          <span className={icon}><FolderPlus className="size-4" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Make your first project</span>
            <span className="block text-xs text-muted-foreground">Then add an issue, a doc and a board to it</span>
          </span>
          <ArrowRight className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100" aria-hidden />
        </button>
      )}
      {isAdmin(w) && (
        <button type="button" className={step} onClick={invite}>
          <span className={icon}><UserPlus className="size-4" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Invite someone</span>
            <span className="block text-xs text-muted-foreground">Make a room code for a teammate or an agent</span>
          </span>
          <ArrowRight className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100" aria-hidden />
        </button>
      )}
      {general && (
        <Link to={`/w/${w.workspace._id}/chat/${general._id}`} className={step}>
          <span className={icon}><Hash className="size-4" aria-hidden /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Say hello in #{general.name}</span>
            <span className="block text-xs text-muted-foreground">Everyone in the workspace is here</span>
          </span>
          <ArrowRight className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100" aria-hidden />
        </Link>
      )}
    </section>
  );
}

/** Where a notice leads. */
function useOpenItem() {
  const w = useWorkspace();
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}`;
  return (item: Item) => {
    const { n, projectId } = item;
    if (n.issueId && projectId) navigate(`${base}/p/${projectId}/issues/${n.issueId}`);
    else if (n.docId && projectId) navigate(`${base}/p/${projectId}/docs/${n.docId}`);
    else if (n.channelId) {
      // The thread opens at its root, so a reply's notice shows the whole thread, not the reply alone.
      const thread = item.threadId ? `?m=${item.threadId}` : '';
      navigate(projectId ? `${base}/p/${projectId}/chat/${n.channelId}${thread}` : `${base}/chat/${n.channelId}${thread}`);
    } else if (n.runId) navigate(`${base}/agents?run=${n.runId}`);
    else if (n.kind === 'run') navigate(`${base}/agents`);
  };
}

function Row({ item, nested }: { item: Item; nested?: boolean }) {
  const markRead = useMutation(api.inbox.markRead);
  const setDone = useMutation(api.inbox.setDone);
  const openItem = useOpenItem();
  const { n } = item;
  const body = (
    <RowBody
      item={item}
      unread={!n.readAt}
      done={!!n.doneAt}
      nested={nested}
      onOpen={() => {
        void markRead({ id: n._id });
        openItem(item);
      }}
      onDone={() => void setDone({ id: n._id, done: !n.doneAt })}
    />
  );
  return nested ? body : <li>{body}</li>;
}

/** Several open notices from one thread or channel: the latest, with the rest a click away.
 *  Opening it marks them all read, and marking it done moves them all to Done. */
function Group({ items }: { items: Item[] }) {
  const w = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const markManyRead = useMutation(api.inbox.markManyRead);
  const markManyDone = useMutation(api.inbox.markManyDone);
  const offerUndo = useUndoDone();
  const openItem = useOpenItem();
  const [head, ...rest] = items;
  const ids = items.map((i) => i.n._id);
  const unreadIds = items.filter((i) => !i.n.readAt).map((i) => i.n._id);
  const restId = `inbox-group-${head.n._id}`;
  const unread = unreadIds.length > 0;
  return (
    // The tint goes on the whole group, so the row and its toggle read as one.
    <li className={cn(unread && 'bg-primary/[0.035]')}>
      <RowBody
        item={head}
        unread={unread}
        tinted={false}
        done={false}
        count={items.length}
        onOpen={() => {
          if (unreadIds.length) void markManyRead({ workspaceId: w.workspace._id, ids: unreadIds }).catch(toastError);
          openItem(head);
        }}
        onDone={() =>
          void markManyDone({ workspaceId: w.workspace._id, ids })
            .then((at) => offerUndo([at], ids.length))
            .catch(toastError)
        }
      />
      <button
        type="button"
        className="inbox-more flex items-center gap-1 pb-3 pl-14 text-xs font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        aria-controls={restId}
        onClick={() => setExpanded((e) => !e)}
      >
        {expanded ? 'Show less' : `+${rest.length} more`}
        <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} aria-hidden />
      </button>
      {expanded && (
        <ul id={restId} className="inbox-nested divide-y divide-border/50 border-t border-border/50 bg-muted/20" aria-label={`${rest.length} more like this`}>
          {rest.map((i) => (
            <li key={i.n._id}>
              <Row item={i} nested />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function RowBody({
  item,
  unread,
  tinted = unread,
  done,
  count,
  nested,
  onOpen,
  onDone,
}: {
  item: Item;
  unread: boolean;
  /** Whether the row carries the unread tint itself. */
  tinted?: boolean;
  done: boolean;
  /** How many items a group's row stands for. */
  count?: number;
  nested?: boolean;
  onOpen: () => void;
  onDone: () => void;
}) {
  const { n, actor } = item;
  const k = KIND[n.kind];
  const doneLabel = done ? 'Move back to open' : count ? `Mark all ${count} done` : 'Mark done';
  return (
    <div className={cn('inbox-row group flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-muted/40', nested && 'pl-14', tinted && 'bg-primary/[0.035]')}>
      {actor ? <Avatar name={actor.name} agent={actor.kind === 'agent'} size={nested ? 22 : 28} /> : <k.icon className={cn('p-1 text-muted-foreground', nested ? 'size-5.5' : 'size-7')} aria-hidden />}
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2 text-base">
          {unread && <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="Unread" />}
          <span className={cn('inbox-title truncate', nested ? 'font-normal' : 'font-medium')}>{n.title}</span>
        </span>
        <span className="inbox-meta mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <k.icon className="size-3.5" aria-hidden />
          {actor ? `${actor.name} · ` : ''}
          {k.label} · {formatDistanceToNowStrict(n._creationTime, { addSuffix: true })}
        </span>
        {n.preview && <span className="inbox-preview mt-1 line-clamp-2 block text-base text-muted-foreground">{n.preview}</span>}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button data-mobile-only className="hidden" variant="ghost" size="icon-sm" aria-label={`Actions for ${n.title}`} />}><MoreHorizontal /></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={onDone}>
            {done ? <ArchiveRestore /> : <Archive />}{doneLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        data-mobile-hide
        variant="ghost"
        size="icon-sm"
        aria-label={doneLabel}
        className="opacity-60 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        title={doneLabel}
        onClick={onDone}
      >
        {done ? <ArchiveRestore /> : <Archive />}
      </Button>
    </div>
  );
}
