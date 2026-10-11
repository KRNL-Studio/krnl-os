import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Archive, ArchiveRestore, ArrowRight, AtSign, CircleDot, CircleHelp, FolderPlus, Hash, MessageSquare, MoreHorizontal, Play, Reply, UserPlus } from 'lucide-react';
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

export function Inbox() {
  const w = useWorkspace();
  const [tab, setTab] = useState<'open' | 'done'>('open');
  const items = useQuery(api.inbox.list, { workspaceId: w.workspace._id, done: tab === 'done' });
  const markAll = useMutation(api.inbox.markAllRead);
  const markAllDone = useMutation(api.inbox.markAllDone);
  const [clearing, setClearing] = useState(false);
  const unread = items?.filter((i) => !i.n.readAt).length ?? 0;
  // The badge counts every unread item, not only the ones listed here.
  const badge = useQuery(api.inbox.unreadCount, { workspaceId: w.workspace._id });
  // Each call marks a bounded batch; keep going until none are left.
  const markEverything = async () => {
    for (let more = true, rounds = 0; more && rounds < 100; rounds++) more = await markAll({ workspaceId: w.workspace._id });
  };
  // Same as marking one item done: no confirmation, and the Done tab holds the items to move back.
  const doneEverything = async () => {
    setClearing(true);
    try {
      for (let more = true, rounds = 0; more && rounds < 100; rounds++) more = await markAllDone({ workspaceId: w.workspace._id });
    } catch (e) {
      toastError(e);
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <PageHeader title="Inbox">
        {tab === 'open' && (unread > 0 || (badge ?? 0) > 0) && (
          <Button variant="ghost" size="sm" onClick={() => void markEverything()}>
            Mark all read
          </Button>
        )}
      </PageHeader>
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
            <Button variant="ghost" size="sm" className="shrink-0 whitespace-nowrap text-muted-foreground" disabled={clearing} onClick={() => void doneEverything()}>
              Mark all done
            </Button>
          )}
        </div>
        <ul className="animate-rise mt-3 divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised" aria-label={tab === 'open' ? 'Open inbox items' : 'Done inbox items'}>
          {items?.map((i) => <Row key={i.n._id} item={i} />)}
        </ul>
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

function Row({ item }: { item: Item }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const markRead = useMutation(api.inbox.markRead);
  const setDone = useMutation(api.inbox.setDone);
  const { n, actor, projectId } = item;
  const k = KIND[n.kind];
  const base = `/w/${w.workspace._id}`;

  const open = () => {
    void markRead({ id: n._id });
    if (n.issueId && projectId) navigate(`${base}/p/${projectId}/issues/${n.issueId}`);
    else if (n.docId && projectId) navigate(`${base}/p/${projectId}/docs/${n.docId}`);
    else if (n.channelId) {
      // The thread opens at its root, so a reply's notice shows the whole thread, not the reply alone.
      const thread = item.threadId ? `?m=${item.threadId}` : '';
      navigate(projectId ? `${base}/p/${projectId}/chat/${n.channelId}${thread}` : `${base}/chat/${n.channelId}${thread}`);
    } else if (n.runId) navigate(`${base}/agents?run=${n.runId}`);
    else if (n.kind === 'run') navigate(`${base}/agents`);
  };

  return (
    <li className={cn('inbox-row group flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-muted/40', !n.readAt && 'bg-primary/[0.035]')}>
      {actor ? <Avatar name={actor.name} agent={actor.kind === 'agent'} size={28} /> : <k.icon className="size-7 p-1 text-muted-foreground" aria-hidden />}
      <button type="button" onClick={open} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2 text-base">
          {!n.readAt && <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="Unread" />}
          <span className="inbox-title truncate font-medium">{n.title}</span>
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
          <DropdownMenuItem onClick={() => void setDone({ id: n._id, done: !n.doneAt })}>
            {n.doneAt ? <ArchiveRestore /> : <Archive />}{n.doneAt ? 'Move back to open' : 'Mark done'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        data-mobile-hide
        variant="ghost"
        size="icon-sm"
        aria-label={n.doneAt ? 'Move back to open' : 'Mark done'}
        className="opacity-60 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        title={n.doneAt ? 'Move back to open' : 'Mark done'}
        onClick={() => void setDone({ id: n._id, done: !n.doneAt })}
      >
        {n.doneAt ? <ArchiveRestore /> : <Archive />}
      </Button>
    </li>
  );
}
