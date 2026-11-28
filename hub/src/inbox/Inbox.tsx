import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { Archive, ArchiveRestore, ArrowRight, ChevronDown, Clock, FolderPlus, Hash, ListChecks, MailOpen, Undo2, UserPlus } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SelectionDock } from '@/components/SelectionBar';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { isAdmin, useShellActions, useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { OPEN_LIMIT } from '../../shared/inbox';
import { groupBySource, useMarkDone, useMarkRead, useReopen, useSnooze, useUnsnooze, type Item } from './actions';
import { Group, Row, type Mode, type Tick } from './Rows';
import { SnoozeItems } from './SnoozeItems';
import { Card } from '@/components/ui/card';

type Tab = 'open' | 'snoozed' | 'done';

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

type Ids = Id<'notifications'>[];

/** A row a person can tick: one item, or a group of items from one source, which go together. */
export type Entry = { key: string; ids: Ids; unread: boolean };
const entryOf = (g: Item[]): Entry => ({
  key: g.length > 1 ? `group:${g[0].source.key}` : g[0].n._id,
  ids: g.map((i) => i.n._id),
  unread: g.some((i) => !i.n.readAt),
});

export function Inbox() {
  const w = useWorkspace();
  const [tab, setTabState] = useState<Tab>('open');
  const [olderShown, setOlderShown] = useState(false);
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
  const flat = useMemo(() => (tab === 'open' ? [] : (items ?? [])), [tab, items]);
  const nothing = tab === 'open' ? listed && !current.length : items && !items.length;

  // Ticking rows to act on several (KOB-52): a group is one row, and its items go together.
  const entries = useMemo(
    () => (tab === 'open' ? [...groups, ...(olderShown ? olderGroups : [])] : flat.map((i) => [i])).map(entryOf),
    [tab, groups, olderGroups, olderShown, flat],
  );
  const keys = useMemo(() => entries.map((e) => e.key), [entries]);
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const setTab = (t: Tab) => {
    clear();
    setTabState(t);
  };
  const tickFor = (g: Item[]): Tick => {
    const key = entryOf(g).key;
    return { checked: checked.has(key), onCheck: (range) => toggle(keys, keys.indexOf(key), range) };
  };
  const picked = entries.filter((e) => checked.has(e.key));

  const doneEverything = async () => {
    setConfirming(false);
    await markDone(current.map((i) => i.n._id));
  };

  return (
    <>
      <PageHeader title="Inbox" />
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
        <div className="animate-rise px-1 pb-5">
          <p className="text-md font-medium">
            {greeting()}, {w.me.name.split(' ')[0]}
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
          <Card
            render={<ul />}
            variant="list"
            className="animate-rise mt-3"
            aria-label="Open inbox items"
            data-selecting={checked.size ? '' : undefined}
          >
            {groups.map((g) =>
              g.length > 1 ? (
                <Group key={g[0].source.key} items={g} tick={tickFor(g)} />
              ) : (
                <Row key={g[0].n._id} item={g[0]} mode="open" tick={tickFor(g)} />
              ),
            )}
          </Card>
        )}
        {tab !== 'open' && flat.length > 0 && (
          <Card
            render={<ul />}
            variant="list"
            className="animate-rise mt-3"
            aria-label={tab === 'snoozed' ? 'Snoozed inbox items' : 'Done inbox items'}
            data-selecting={checked.size ? '' : undefined}
          >
            {flat.map((i) => (
              <Row key={i.n._id} item={i} mode={mode} tick={tickFor([i])} />
            ))}
          </Card>
        )}
        {tab === 'open' && !!olderGroups.length && (
          <Older groups={olderGroups} count={older.length} shown={olderShown} onShown={setOlderShown} tickFor={tickFor} />
        )}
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
        {picked.length > 0 && (
          <InboxBar mode={mode} picked={picked} shown={entries.length} onSelectAll={() => all(keys)} onClear={clear} />
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Mark all as done?"
        description={`This moves ${plural(current.length)} to Done${
          current.length >= OPEN_LIMIT ? ` (the newest ${OPEN_LIMIT}; more are waiting behind them)` : ''
        }. Snoozed items and older questions stay where they are. You can undo it straight after, or move items back from Done.`}
        confirmLabel={`Mark ${plural(current.length)} as done`}
        onConfirm={doneEverything}
      />
    </>
  );
}

/** Questions nobody has touched for a week. Closed to begin with: they no longer count in the badge, and
 *  nothing here is deleted. */
function Older({
  groups,
  count,
  shown,
  onShown,
  tickFor,
}: {
  groups: Item[][];
  count: number;
  shown: boolean;
  onShown: (shown: boolean) => void;
  tickFor: (g: Item[]) => Tick;
}) {
  return (
    <section className="mt-6" aria-label="Older questions">
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-md px-1 py-2 text-left text-base font-medium"
        aria-expanded={shown}
        aria-controls="inbox-older"
        onClick={() => onShown(!shown)}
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
        <Card render={<ul />} id="inbox-older" variant="list" aria-label="Older inbox items">
          {groups.map((g) =>
            g.length > 1 ? (
              <Group key={g[0].source.key} items={g} tick={tickFor(g)} />
            ) : (
              <Row key={g[0].n._id} item={g[0]} mode="open" tick={tickFor(g)} />
            ),
          )}
        </Card>
      )}
    </section>
  );
}

/** What can be done to the ticked rows together (KOB-52): on Open, mark them done or read, or snooze them; on
 *  Snoozed, bring them back or mark them done; on Done, move them back to open. A group's items go together. */
export function InboxBar({
  mode,
  picked,
  shown,
  onSelectAll,
  onClear,
}: {
  mode: Mode;
  picked: Entry[];
  shown: number;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const markDone = useMarkDone();
  const markRead = useMarkRead();
  const snooze = useSnooze();
  const unsnooze = useUnsnooze();
  const reopen = useReopen();
  const [busy, setBusy] = useState(false);
  // A failed action keeps the selection, so trying again is one click. It acts on the items it tried the
  // first time, by row, of those still listed: an item that joined a ticked group since was never chosen.
  const tried = useRef(new Map<string, Ids>());
  const pickedKeys = picked.map((e) => e.key).join('\n');
  useEffect(() => {
    // A row unticked and ticked again is chosen afresh, with what it holds now.
    const still = new Set(pickedKeys.split('\n'));
    for (const key of tried.current.keys()) if (!still.has(key)) tried.current.delete(key);
  }, [pickedKeys]);
  const run = async (act: (ids: Ids) => Promise<boolean>) => {
    const sent = picked.map((e) => {
      const before = tried.current.get(e.key);
      return [e.key, before ? e.ids.filter((id) => before.includes(id)) : e.ids] as const;
    });
    setBusy(true);
    try {
      if (await act(sent.flatMap(([, ids]) => ids))) onClear();
      else tried.current = new Map(sent);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SelectionDock count={picked.length} label="Selected inbox items" onClear={onClear}>
      {mode !== 'done' && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(markDone)}>
          <Archive /> Mark done
        </Button>
      )}
      {mode === 'open' && picked.some((e) => e.unread) && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(markRead)}>
          <MailOpen /> Mark read
        </Button>
      )}
      {mode === 'open' && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
            <Clock /> Snooze
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <SnoozeItems onSnooze={(choice) => void run((ids) => snooze(ids, choice))} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {mode === 'snoozed' && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(unsnooze)}>
          <Undo2 /> Bring back now
        </Button>
      )}
      {mode === 'done' && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(reopen)}>
          <ArchiveRestore /> Move back to open
        </Button>
      )}
      {picked.length < shown && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={onSelectAll}>
          <ListChecks /> Select all {shown}
        </Button>
      )}
    </SelectionDock>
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
    <Card render={<section />} className="animate-rise mt-6 p-2" aria-label="Get started">
      <h2 className="px-3 pt-2 pb-1 text-md font-semibold">Get started</h2>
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
    </Card>
  );
}
