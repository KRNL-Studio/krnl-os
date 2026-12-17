import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { useQuery } from 'convex/react';
import { useLocation, useSearchParams } from 'react-router';
import { Archive, ArchiveRestore, CheckCheck, Clock, FolderPlus, Hash, ListChecks, Mail, MailOpen, Undo2, UserPlus } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { Empty } from '@/components/ui/empty';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { SegmentedControl } from '@/components/ui/segmented';
import { ListSkeleton } from '@/components/ui/skeleton';
import { SelectionBar } from '@/components/SelectionBar';
import { Hint } from '@/components/Hint';
import { TextureField } from '@/components/texture/TextureField';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageBody, PageHeader, PageSection } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useLocality } from '@/shell/locality';
import { useCommandSuggestions, type CommandSuggestion } from '@/shell/commandSuggestions';
import { isAdmin, useShellActions, useWorkspace } from '@/shell/workspace';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { useListKeys } from '@/lib/useKeys';
import { WelcomeJoiner } from '@/pages/WelcomeJoiner';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { weekdayDay } from '@/lib/dates';
import { OPEN_LIMIT } from '../../shared/inbox';
import { greeting, groupBySource, useMarkDone, useMarkRead, useReopen, useSnooze, useUnsnooze } from './actions';
import { QUICK_SNOOZE, rowsOf, stepCursor, useRowActions, type Entry, type Mode, type RowSpec, type Tick } from './model';
import { InboxRow } from './Rows';
import { SnoozeItems } from './SnoozeItems';
import './inbox-page.css';

type Tab = Mode;

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

type Ids = Id<'notifications'>[];

export function Inbox() {
  const w = useWorkspace();
  const { key } = useLocation();
  // Back to ?older starts a fresh visit. A manual collapse and the first scroll belong to this visit only.
  return <InboxVisit key={`${w.workspace._id}:${key}`} w={w} />;
}

function InboxVisit({ w }: { w: ReturnType<typeof useWorkspace> }) {
  const mobile = useIsMobile();
  const [tab, setTabState] = useState<Tab>('open');
  // `?older` (the Agents page's line about older questions) opens the Older group and brings it into view.
  const [params] = useSearchParams();
  const askedForOlder = params.has('older');
  const [olderShown, setOlderShown] = useState(askedForOlder);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState(-1);
  const listed = useQuery(api.inbox.list, { workspaceId: w.workspace._id, done: tab === 'done' });
  const asleep = useQuery(api.inbox.snoozed, { workspaceId: w.workspace._id });
  const markDone = useMarkDone();
  const [confirming, setConfirming] = useState(false);
  const act = useRowActions(tab);

  const items = tab === 'snoozed' ? asleep : listed;
  const loading = items === undefined;
  const late = useSkeletonDelay(loading);
  // Questions nobody has touched for a week are listed apart, and left out of what Mark all done moves.
  const current = useMemo(() => (tab === 'open' ? (listed ?? []).filter((i) => !i.older) : []), [listed, tab]);
  const older = useMemo(() => (tab === 'open' ? (listed ?? []).filter((i) => i.older) : []), [listed, tab]);
  const main = useMemo(
    // Snoozed and done items are listed one by one, so each can be brought back on its own.
    () => (tab === 'open' ? rowsOf(groupBySource(current), openGroups) : (items ?? []).map((i) => rowsOf([[i]], openGroups)[0])),
    [tab, current, items, openGroups],
  );
  const olderRows = useMemo(() => rowsOf(groupBySource(older), openGroups), [older, openGroups]);
  const rows = useMemo(() => [...main, ...(olderShown ? olderRows : [])], [main, olderRows, olderShown]);
  const openEmpty = tab === 'open' && !!listed && !current.length;
  const nothing = !loading && !rows.length && !olderRows.length;
  const hasOlder = olderRows.length > 0;

  // Ticking rows to act on several (KOB-52): a group is one row, and its items go together.
  const entries = useMemo(() => rows.flatMap((r) => (r.entry ? [r.entry] : [])), [rows]);
  const keys = useMemo(() => entries.map((e) => e.key), [entries]);
  const { checked, toggle, clear, all } = useChecked();
  // A tick goes with its row: a row marked done, snoozed or hidden leaves the list unticked, so Undo brings it back
  // as it was before it was ticked, and Escape and the bar are not held by rows nobody can see.
  const [ticksFor, setTicksFor] = useState(keys);
  if (ticksFor !== keys) {
    setTicksFor(keys);
    const kept = keys.filter((k) => checked.has(k));
    if (kept.length !== checked.size) all(kept);
  }
  useEscapeClears(checked.size > 0, clear);
  // The same function every render (clear and the setters are), so the menu's suggestions below can hold it.
  const setTab = useCallback(
    (t: Tab) => {
      clear();
      setCursor(-1);
      setTabState(t);
    },
    [clear],
  );

  // What the Inbox offers the command menu's Suggestions (spec 4.5): Mark all done when it can run, and the other
  // views. The list changes only when what it offers does.
  const canMarkAll = tab === 'open' && current.length > 0;
  const hasSnoozed = !!asleep?.length;
  const suggestions = useMemo((): CommandSuggestion[] => {
    const show = (to: Tab, label: string, icon: CommandSuggestion['icon']): CommandSuggestion[] =>
      tab === to ? [] : [{ id: `inbox:${to}`, label, icon, onSelect: () => setTab(to) }];
    return [
      ...(canMarkAll ? [{ id: 'inbox:mark-all', label: 'Mark all done', icon: CheckCheck, onSelect: () => setConfirming(true) }] : []),
      ...show('open', 'Show open items', Mail),
      ...(hasSnoozed ? show('snoozed', 'Show snoozed items', Clock) : []),
      ...show('done', 'Show done items', Archive),
    ];
  }, [tab, canMarkAll, hasSnoozed, setTab]);
  useCommandSuggestions(suggestions);
  const tickFor = (entry: Entry): Tick => ({
    checked: checked.has(entry.key),
    onCheck: (range) => toggle(keys, keys.indexOf(entry.key), range),
  });
  const picked = entries.filter((e) => checked.has(e.key));

  // The keyboard (spec 7): J and K move, Enter opens, X ticks, E marks done, H snoozes until tomorrow morning.
  const at = Math.min(cursor, rows.length - 1);
  const row = at >= 0 ? rows[at] : undefined;
  const step = (by: number) => setCursor((c) => stepCursor(c, by, rows.length));
  useListKeys(
    {
      down: () => step(1),
      up: () => step(-1),
      open: () => row && act.open(row.items),
      select: () => row?.entry && tickFor(row.entry).onCheck(false),
      edit: () => row && act.done(row.items),
      hide: () => row && tab === 'open' && act.snooze(row.items, QUICK_SNOOZE),
    },
    rows.length > 0,
  );
  // A row that takes focus (a click, Tab, the list's own arrows) becomes the current row, so E and H act on it.
  const listRef = useRef<HTMLDivElement>(null);
  // The person asked to go to the older questions: the group is the list's only one. Once, on arrival.
  const broughtOlder = useRef(false);
  useEffect(() => {
    if (!askedForOlder || !hasOlder || broughtOlder.current) return;
    broughtOlder.current = true;
    listRef.current?.querySelector('[data-slot=list-group]')?.scrollIntoView?.({ block: 'center' });
  }, [askedForOlder, hasOlder]);
  const onFocus = (e: FocusEvent) => {
    const el = e.target instanceof Element ? e.target.closest('[data-slot=list-row]') : null;
    const list = listRef.current;
    if (!el || !list) return;
    const index = [...list.querySelectorAll('[data-slot=list-row]')].indexOf(el);
    if (index >= 0) setCursor(index);
  };
  const setGroupOpen = (key: string, open: boolean) =>
    setOpenGroups((s) => {
      const next = new Set(s);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });

  const draw = (r: RowSpec, index: number) => (
    <InboxRow
      key={r.key}
      items={r.items}
      mode={tab}
      act={act}
      nested={r.nested}
      current={index === at}
      tick={r.entry && tickFor(r.entry)}
      expanded={r.entry ? openGroups.has(r.entry.key) : undefined}
      onExpandedChange={r.entry ? (open) => setGroupOpen(r.entry!.key, open) : undefined}
    />
  );

  const segments = [
    { value: 'open' as const, label: 'Open' },
    ...(asleep?.length || tab === 'snoozed' ? [{ value: 'snoozed' as const, label: 'Snoozed' }] : []),
    { value: 'done' as const, label: 'Done' },
  ];
  const markAll = tab === 'open' && current.length > 0 && (
    <Hint label={mobile ? 'Mark all done' : undefined}>
      <Button
        variant="ghost"
        size={mobile ? 'icon-sm' : 'sm'}
        aria-label={mobile ? 'Mark all done' : undefined}
        onClick={() => setConfirming(true)}
      >
        <CheckCheck aria-hidden />
        {!mobile && 'Mark all done'}
      </Button>
    </Hint>
  );

  return (
    <>
      <PageHeader
        trail={[{ label: 'Inbox' }]}
        actions={
          <>
            <SegmentedControl aria-label="Show" value={tab} onValueChange={setTab} items={segments} />
            {markAll}
          </>
        }
      />
      {tab === 'open' && <Greeting name={w.me.name.split(' ')[0]} empty={openEmpty} />}
      <PageBody width="list" className={cn(tab === 'open' && 'pt-0')}>
        {loading ? (
          // The rows' tick box keeps its room at rest, and their "⋯" too, so the skeleton's avatars and times sit
          // where the rows' will.
          late && <ListSkeleton density="two-line" rows={6} trailingColumns={['40px']} className="pr-8 pl-7" />
        ) : nothing && tab !== 'open' ? (
          <Empty line={tab === 'snoozed' ? 'Nothing snoozed' : 'Nothing done yet'} />
        ) : (
          (rows.length > 0 || olderRows.length > 0) && (
            <div onFocus={onFocus}>
              <List
                ref={listRef}
                aria-label={tab === 'open' ? 'Open inbox items' : tab === 'snoozed' ? 'Snoozed inbox items' : 'Done inbox items'}
                density="two-line"
                columns={['24px']}
                trailingColumns={[tab === 'snoozed' ? '160px' : '40px']}
              >
                {main.map(draw)}
                {olderRows.length > 0 && (
                  <ListGroup
                    label="Older than a week"
                    count={older.length}
                    collapsible
                    collapsed={!olderShown}
                    onCollapsedChange={(c) => setOlderShown(!c)}
                  />
                )}
                {olderShown && olderRows.map((r, i) => draw(r, main.length + i))}
              </List>
            </div>
          )
        )}
        {openEmpty && !w.projects.length && !older.length && <GetStarted />}
        {/* Mounted on every view, so switching to Done and back keeps the welcome for the visit. */}
        <WelcomeJoiner hidden={tab !== 'open' || loading} />
      </PageBody>
      {picked.length > 0 && (
        // Straight in the panel, after the body: the dock is sticky at the foot of a long list and, on a short one,
        // drops to the panel's foot (inbox-page.css), so the bar floats 16 px above the panel edge (spec 3.2).
        <div className="selection-dock inbox-dock">
          <InboxBar mode={tab} picked={picked} shown={entries.length} onSelectAll={() => all(keys)} onClear={clear} />
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Mark all done?"
        description={`This moves ${current.length >= OPEN_LIMIT ? 'the newest ' : ''}${plural(current.length)} to Done; snoozed and older items stay.`}
        confirmLabel={`Mark ${plural(current.length)} done`}
        onConfirm={async () => {
          setConfirming(false);
          await markDone(current.map((i) => i.n._id));
        }}
      />
    </>
  );
}

/**
 * The greeting band (spec 7, 5.2 and 10.12), the one place the amber print sits on a working screen. 144 px over the
 * list while items are open: the day in mono, then the greeting as a 20/600 title, 16 px above
 * the first row. 200 px when nothing is open, where it is the empty state. It spans the panel, so its field composes
 * with every other one; its text lines up with the list's column.
 */
export function Greeting({ name, empty, now = new Date() }: { name: string; empty: boolean; now?: Date }) {
  return (
    <div data-slot="inbox-greeting" data-empty={empty ? '' : undefined} className={cn('relative w-full shrink-0', empty ? 'h-50' : 'h-36')}>
      <TextureField surface="band" className="absolute inset-0" />
      <PageBody width="list" className="relative z-1 flex h-full flex-col justify-end pt-0 pb-4">
        {/* The day in the mono label face, as written: no capitals or tracking (spec 2.8, 10.12). Grey: it is not a
            wait. */}
        <p data-slot="inbox-date" className="font-mono text-2xs font-medium text-subtle-foreground tabular-nums">
          {weekdayDay(now, now)}
        </p>
        <p className="mt-1 type-title text-foreground">
          {greeting()}, {name}
        </p>
        {empty && <p className="mt-1 text-sm text-muted-foreground">Nothing needs you</p>}
      </PageBody>
    </div>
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
  const actions: MenuItemSpec[] = [
    ...(mode !== 'done'
      ? [{ id: 'done', label: 'Mark done', icon: Archive, disabled: busy, onSelect: () => void run(markDone) }]
      : []),
    ...(mode === 'open' && picked.some((e) => e.unread)
      ? [{ id: 'read', label: 'Mark read', icon: MailOpen, disabled: busy, onSelect: () => void run(markRead) }]
      : []),
    ...(mode === 'snoozed'
      ? [{ id: 'wake', label: 'Bring back now', icon: Undo2, disabled: busy, onSelect: () => void run(unsnooze) }]
      : []),
    ...(mode === 'done'
      ? [{ id: 'reopen', label: 'Move back to open', icon: ArchiveRestore, disabled: busy, onSelect: () => void run(reopen) }]
      : []),
    ...(picked.length < shown
      ? [{ id: 'all', label: `Select all ${shown}`, icon: ListChecks, disabled: busy, onSelect: onSelectAll }]
      : []),
  ];
  return (
    <SelectionBar count={picked.length} label="Selected inbox items" actions={actions} onClear={onClear}>
      {mode === 'open' && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
            <Clock aria-hidden /> Snooze
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" width="md">
            <SnoozeItems onSnooze={(choice) => void run((ids) => snooze(ids, choice))} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </SelectionBar>
  );
}

/** The first five minutes: a new workspace has a #general and nothing else, so say what to do next. Three 32 px rows
 *  in one card, no orange (spec 7). A local workspace has no one to invite, and its channel row does not say who is there. */
export function GetStarted() {
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const { newProject, invite } = useShellActions();
  const general = w.channels.find((c) => !c.projectId);
  const icon = (Icon: typeof Hash) => <Icon className="size-4 text-faint-foreground" aria-hidden />;
  return (
    <PageSection title="Get started" className="mt-8">
      <Card className="p-1">
        <List aria-label="Get started" density="compact" layout="flush" columns={['16px']}>
          {w.me.role !== 'guest' && (
            <ListRow lead={[icon(FolderPlus)]} title="Make your first project" meta="Then add issues, docs and boards to it" onOpen={newProject} />
          )}
          {isAdmin(w) && !local && (
            <ListRow lead={[icon(UserPlus)]} title="Invite people" meta="An invite code for a teammate or an agent" onOpen={invite} />
          )}
          {general && (
            <ListRow
              lead={[icon(Hash)]}
              title={`Say hello in #${general.name}`}
              meta={local ? undefined : 'Everyone in the workspace is here'}
              href={`/w/${w.workspace._id}/chat/${general._id}`}
            />
          )}
        </List>
      </Card>
    </PageSection>
  );
}
