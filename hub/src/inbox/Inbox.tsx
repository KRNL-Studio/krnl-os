import { useMemo, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { ArrowRight, ChevronDown, FolderPlus, Hash, UserPlus } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { isAdmin, useShellActions, useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { OPEN_LIMIT } from '../../shared/inbox';
import { groupBySource, useMarkDone, type Item } from './actions';
import { Group, Row, type Mode } from './Rows';

type Tab = 'open' | 'snoozed' | 'done';

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

export function Inbox() {
  const w = useWorkspace();
  const [tab, setTab] = useState<Tab>('open');
  const listed = useQuery(api.inbox.list, { workspaceId: w.workspace._id, done: tab === 'done' });
  const asleep = useQuery(api.inbox.snoozed, { workspaceId: w.workspace._id });
  // The number on the sidebar: rows with something unread, counted by the same rules as the rows below.
  const badge = useQuery(api.inbox.unreadCount, { workspaceId: w.workspace._id });
  const markDone = useMarkDone();
  const [confirming, setConfirming] = useState(false);

  const items = tab === 'snoozed' ? asleep : listed;
  // Questions nobody has touched for a week are listed apart, and left out of what Mark all as done moves.
  const current = useMemo(() => (tab === 'open' ? (listed ?? []).filter((i) => !i.older) : []), [listed, tab]);
  const older = useMemo(() => (tab === 'open' ? (listed ?? []).filter((i) => i.older) : []), [listed, tab]);
  const groups = useMemo(() => groupBySource(current), [current]);
  const olderGroups = useMemo(() => groupBySource(older), [older]);
  const mode: Mode = tab;
  // Snoozed and done items are listed one by one, so each can be brought back on its own.
  const flat = tab === 'open' ? [] : (items ?? []);
  const nothing = tab === 'open' ? listed && !current.length : items && !items.length;

  const doneEverything = async () => {
    setConfirming(false);
    await markDone(current.map((i) => i.n._id));
  };

  return (
    <>
      <PageHeader title="Inbox" />
      <div className="mx-auto w-full max-w-3xl px-3 py-4">
        <div className="animate-rise px-1 pt-3 pb-5 sm:pt-5">
          <p className="text-md font-medium">
            {greeting()},{' '}
            <span className="font-serif font-normal tracking-normal italic">{w.me.name.split(' ')[0]}</span>
          </p>
          <p className="mt-1 text-base text-muted-foreground">
            {badge === undefined
              ? '\u00a0'
              : badge
                ? `${badge} ${badge === 1 ? 'thing is' : 'things are'} waiting for you.`
                : 'You are all caught up.'}
          </p>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
            <TabsList>
              <TabsTrigger value="open">Open</TabsTrigger>
              {(!!asleep?.length || tab === 'snoozed') && (
                <TabsTrigger value="snoozed">Snoozed{asleep?.length ? ` (${asleep.length})` : ''}</TabsTrigger>
              )}
              <TabsTrigger value="done">Done</TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === 'open' && current.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 whitespace-nowrap text-muted-foreground"
              onClick={() => setConfirming(true)}
            >
              Mark all as done
            </Button>
          )}
        </div>
        {tab === 'open' && groups.length > 0 && (
          <ul
            className="animate-rise mt-3 divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised"
            aria-label="Open inbox items"
          >
            {groups.map((g) =>
              g.length > 1 ? (
                <Group key={g[0].source.key} items={g} />
              ) : (
                <Row key={g[0].n._id} item={g[0]} mode="open" />
              ),
            )}
          </ul>
        )}
        {tab !== 'open' && flat.length > 0 && (
          <ul
            className="animate-rise mt-3 divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised"
            aria-label={tab === 'snoozed' ? 'Snoozed inbox items' : 'Done inbox items'}
          >
            {flat.map((i) => (
              <Row key={i.n._id} item={i} mode={mode} />
            ))}
          </ul>
        )}
        {tab === 'open' && !!olderGroups.length && <Older groups={olderGroups} count={older.length} />}
        {tab === 'open' && nothing && !w.projects.length && !older.length && <GetStarted />}
        {nothing && !(tab === 'open' && !w.projects.length && !older.length) && (
          <Empty
            title={tab === 'open' ? 'Nothing needs you' : tab === 'snoozed' ? 'Nothing snoozed' : 'Nothing done yet'}
          >
            {tab === 'open'
              ? 'Mentions, questions from agents, assignments and finished runs land here.'
              : tab === 'snoozed'
                ? 'Items you snooze wait here, and come back when their time is up.'
                : 'Items you mark done move here.'}
          </Empty>
        )}
      </div>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mark all as done?</DialogTitle>
            <DialogDescription>
              This moves {plural(current.length)} to Done
              {current.length >= OPEN_LIMIT ? ` (the newest ${OPEN_LIMIT}; more are waiting behind them)` : ''}. Snoozed
              items and older questions stay where they are. You can undo it straight after, or move items back
              from Done.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button type="button" onClick={() => void doneEverything()}>
              Mark {plural(current.length)} as done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Questions nobody has touched for a week. Closed to begin with: they no longer count in the badge, and
 *  nothing here is deleted. */
function Older({ groups, count }: { groups: Item[][]; count: number }) {
  const [shown, setShown] = useState(false);
  return (
    <section className="mt-6" aria-label="Older questions">
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-md px-1 py-2 text-left text-base font-medium"
        aria-expanded={shown}
        aria-controls="inbox-older"
        onClick={() => setShown((s) => !s)}
      >
        <ChevronDown
          className={cn('size-4 text-muted-foreground transition-transform', !shown && '-rotate-90')}
          aria-hidden
        />
        Older <span className="font-normal text-muted-foreground">({count})</span>
      </button>
      <p className="px-1 pb-2 text-xs text-muted-foreground">
        Questions nobody has touched for a week. They stay here and no longer count in the badge.
      </p>
      {shown && (
        <ul
          id="inbox-older"
          className="divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised"
          aria-label="Older inbox items"
        >
          {groups.map((g) =>
            g.length > 1 ? <Group key={g[0].source.key} items={g} /> : <Row key={g[0].n._id} item={g[0]} mode="open" />,
          )}
        </ul>
      )}
    </section>
  );
}

/** The first five minutes: a new workspace has a #general and nothing else, so say what to do next. */
function GetStarted() {
  const w = useWorkspace();
  const { newProject, invite } = useShellActions();
  const general = w.channels.find((c) => !c.projectId);
  const step =
    'group flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition-colors hover:bg-muted/50';
  const icon = 'flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary';
  return (
    <section className="animate-rise mt-6 rounded-2xl bg-card p-2 shadow-raised" aria-label="Get started">
      <h3 className="px-3 pt-2 pb-1 font-display text-lg font-bold tracking-[-0.02em]">Get started</h3>
      <p className="px-3 pb-2 text-base text-muted-foreground">
        A project holds a team's issues, docs, boards and chat. Start with one.
      </p>
      {w.me.role !== 'guest' && (
        <button type="button" className={step} onClick={newProject}>
          <span className={icon}>
            <FolderPlus className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Make your first project</span>
            <span className="block text-xs text-muted-foreground">Then add an issue, a doc and a board to it</span>
          </span>
          <ArrowRight
            className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100"
            aria-hidden
          />
        </button>
      )}
      {isAdmin(w) && (
        <button type="button" className={step} onClick={invite}>
          <span className={icon}>
            <UserPlus className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Invite someone</span>
            <span className="block text-xs text-muted-foreground">Make a room code for a teammate or an agent</span>
          </span>
          <ArrowRight
            className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100"
            aria-hidden
          />
        </button>
      )}
      {general && (
        <Link to={`/w/${w.workspace._id}/chat/${general._id}`} className={step}>
          <span className={icon}>
            <Hash className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-base font-medium">Say hello in #{general.name}</span>
            <span className="block text-xs text-muted-foreground">Everyone in the workspace is here</span>
          </span>
          <ArrowRight
            className="size-4 text-muted-foreground opacity-50 transition-opacity group-hover:opacity-100"
            aria-hidden
          />
        </Link>
      )}
    </section>
  );
}
