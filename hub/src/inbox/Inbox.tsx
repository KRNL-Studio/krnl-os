import { memo, startTransition, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, CheckCheck, ChevronDown, Clock, FolderPlus, Hash, ListChecks, Mail, MailOpen, Undo2, UserPlus } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { useConvex } from 'convex/react';
import type { Id } from '../../shared/api';
import { OPEN_LIMIT } from '../../shared/inbox';
import type { ComposerHandle } from '@/chat/Composer';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Empty } from '@/components/ui/empty';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { toastError } from '@/lib/errors';
import { plainKey } from '@/lib/keys';
import { SelectionBar } from '@/lib/lazyPages';
import { story } from '@/lib/opens';
import { useOverSleep } from '@/lib/overSleep';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { useArrived } from '@/lib/useArrived';
import { useListKeys } from '@/lib/useKeys';
import { useCommandSuggestions, type CommandSuggestion } from '@/shell/commandSuggestions';
import { useLocality } from '@/shell/locality';
import { PageSection } from '@/shell/PageBody';
import { useSkeletonDelay } from '@/shell/QueryState';
import { ShellView } from '@/shell/Regions';
import { Regions } from '@/shell/useIndexBesidePage';
import { isAdmin, isCloudGuest, useShellActions, useWorkspace } from '@/shell/workspace';
import { linkTo, useSpaces, type OtherSpace } from '@/spaces/context';
import { useGoTo } from '@/spaces/go';
import { InSpace } from '@/spaces/InSpace';
import { beside } from '@/world/places';
import { useScene } from '@/world/useScene';
import { Lines, type Left, type Line } from './Lines';
import { Approvals } from './Approvals';
import { isWaiting, type Item } from './actions';
import { joined, partsOf, useFeed, type Feed, type View } from './feed';
import { QUICK_SNOOZE, type Actions, type Entry, type Mode, type RowActions } from './model';
import { One, type Thing } from './One';
import { HandoffRow, InboxRow, RequestLine, SpaceRow } from './Rows';
import { SnoozeItems } from './SnoozeItems';
import { titleOf } from './words';
import './inbox-page.css';

const VIEWS: Record<View, { label: string; none: string }> = {
  all: { label: 'Everything', none: 'Nothing needs you' },
  waiting: { label: 'Waiting on you', none: 'Nothing needs you' },
  updates: { label: 'Updates', none: 'No updates' },
  snoozed: { label: 'Snoozed', none: 'Nothing snoozed' },
  done: { label: 'Done', none: 'Nothing done yet' },
};
const LIST: Record<Mode, string> = {
  open: 'Open inbox items',
  snoozed: 'Snoozed inbox items',
  done: 'Done inbox items',
};

/** Where the print stands when nothing is asked of anyone. */
const LIT = beside();

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;
const waits = (t: Thing) => t.is === 'approval' || t.is === 'request' || (t.is === 'notice' && (!!t.review || isWaiting(t.row.items[0])));
const unread = (t: Thing) => t.is === 'notice' && t.row.items.some((i) => !i.n.readAt);

/** What comes when `done` has gone: the next of its kind, so questions follow questions and updates follow updates. */
function after(things: Thing[], done: Thing): Thing | undefined {
  const at = things.findIndex((t) => t.key === done.key);
  // The rest of a group goes with the group.
  const alike = (t: Thing) =>
    (t.is === 'handoff') === (done.is === 'handoff') && waits(t) === waits(done) && !t.key.startsWith(`${done.key}/`);
  return things.slice(at + 1).find(alike) ?? things.slice(0, at).reverse().find(alike);
}

type Ids = Id<'notifications'>[];
/** A ticked row, and what acts on it where it is. */
type Picked = Entry & { act: Actions };

/** What a row, or the thing that is open, asks of the page. It is the same one for as long as the page is open. */
type Asks = {
  show: (t: Thing) => void;
  leave: (t: Thing, work: () => Promise<unknown>) => void;
  act: (t: Thing) => RowActions;
  tick: (entry: Entry, range: boolean) => void;
  expand: (entry: Entry, expanded: boolean) => void;
};
type ThingRowProps = {
  thing: Thing;
  mode: Mode;
  ask: Asks;
  /** It is open beside the list. */
  active: boolean;
  current: boolean;
  checked: boolean;
  expanded: boolean;
  /** Its place in the list, when another row has the same title. */
  position?: number;
};

/** The same thing with the same words. The list is worked out afresh whenever anything in it changes. */
function same(a: Thing, b: Thing) {
  if (a === b) return true;
  if (a.space !== b.space) return false;
  if (a.is === 'handoff') return b.is === 'handoff' && a.note === b.note;
  if (a.is !== 'notice') return b.is === a.is && a.q === b.q;
  return (
    b.is === 'notice' &&
    a.key === b.key &&
    a.review === b.review &&
    !a.row.nested === !b.row.nested &&
    a.row.items.length === b.row.items.length &&
    a.row.items.every((item, i) => item === b.row.items[i])
  );
}

function OwnRow({ thing: t, mode, ask, active, current, checked, expanded, position }: ThingRowProps) {
  const open = { active, current, onOpen: () => ask.show(t) };
  if (t.is === 'approval') return <Approvals requests={[t.q]} {...open} />;
  if (t.is === 'request') return <RequestLine q={t.q} {...open} />;
  if (t.is === 'handoff') return <HandoffRow note={t.note} {...open} />;
  const { entry, nested, items } = t.row;
  return (
    <InboxRow
      {...open}
      items={items}
      mode={mode}
      act={ask.act(t)}
      review={t.review}
      nested={nested}
      position={position}
      tick={entry && { checked, onCheck: (range) => ask.tick(entry, range) }}
      expanded={entry && expanded}
      onExpandedChange={entry && ((on) => ask.expand(entry, on))}
    />
  );
}

/** A thing's row, in the space it came from. It is drawn again when what it shows has changed, not each time the page is. */
const ThingRow = memo(
  function ThingRow(p: ThingRowProps) {
    const { space } = p.thing;
    return space ? (
      <InSpace space={space}>
        <OwnRow {...p} />
      </InSpace>
    ) : (
      <OwnRow {...p} />
    );
  },
  (a, b) =>
    same(a.thing, b.thing) &&
    a.mode === b.mode &&
    a.active === b.active &&
    a.current === b.current &&
    a.checked === b.checked &&
    a.expanded === b.expanded &&
    a.position === b.position,
);

export function Inbox() {
  const w = useWorkspace();
  const { key } = useLocation();
  // Back to ?older starts a fresh visit. A manual collapse and the first scroll belong to this visit only.
  return <InboxVisit key={`${w.workspace._id}:${key}`} w={w} />;
}

function InboxVisit({ w }: { w: ReturnType<typeof useWorkspace> }) {
  const inline = useContext(Regions)?.inline ?? false;
  const [view, setView] = useOverSleep<View>('inbox.view', 'all');
  const mode: Mode = view === 'snoozed' || view === 'done' ? view : 'open';
  // `?older` (the Agents page's line about older questions) opens the Older group and brings it into view.
  const [params] = useSearchParams();
  const askedForOlder = params.has('older');
  const [olderShown, setOlderShown] = useOverSleep('inbox.older', askedForOlder);
  const [opened, setOpened] = useOverSleep<readonly string[]>('inbox.groups', []);
  const openGroups = useMemo<ReadonlySet<string>>(() => new Set(opened), [opened]);

  const workspaceId = w.workspace._id;
  const here = useFeed(mode);
  const { others, closely } = useSpaces();
  useEffect(() => closely(), [closely]);
  const [there, hear] = useThere();
  const goTo = useGoTo();
  const [confirming, setConfirming] = useState(false);

  // What was answered here goes at once. It comes back if the answer did not get through.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());

  /* The open space comes first and holds nothing up. Each other space joins as it answers, and one that cannot says so in a row of
     its own. */
  const feeds = useMemo(
    () => [
      { space: undefined, feed: here },
      ...others.flatMap((space) => {
        const feed = there.get(space.id);
        return feed && feed.mode === mode && feed.answered ? [{ space, feed }] : [];
      }),
    ],
    [here, others, there, mode],
  );
  const missing = others.filter((o) => !feeds.some(({ space }) => space === o));
  const coming = missing.some((o) => o.state === 'ready' && there.get(o.id) !== null);
  const resting = missing.flatMap((space) => {
    const state = space.state === 'ready' && there.get(space.id) === null ? 'slow' : space.state;
    return mode === 'open' && state !== 'ready' ? [{ space, state }] : [];
  });
  const { waiting, notes, updates, olderRows } = useMemo(() => {
    const parts = feeds.map(({ space, feed }) => partsOf(feed, view, openGroups, gone, space));
    const all = (part: 'waiting' | 'notes' | 'updates' | 'older') => joined(parts.map((p) => p[part]), mode);
    return { waiting: all('waiting'), notes: all('notes'), updates: all('updates'), olderRows: all('older') };
  }, [feeds, view, mode, openGroups, gone]);
  const older = useMemo(() => (olderShown ? olderRows : []), [olderRows, olderShown]);
  const things = useMemo(() => [...waiting, ...notes, ...updates, ...older], [waiting, notes, updates, older]);
  const actOf = (t: Thing) => feeds.find(({ space }) => space?.id === t.space?.id)?.feed.act ?? here.act;

  const arrived = useArrived(here.answered || undefined);
  // Nothing is said to need them while a space that is awake has yet to answer, whatever is listed so far.
  const loading = !arrived || (coming && !things.length && !olderRows.length);
  const late = useSkeletonDelay(loading);
  // The lines on screen come first, then what is open and the lines past the edge, so a slow machine never draws it all in one go.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!loading) startTransition(() => setSettled(true));
  }, [loading]);

  /* One thing at a time. A wide window always has one open while something waits. What is open stays open when something new
     comes in above it, so an answer never lands on a question that took its place. */
  const [selected, setSelected] = useOverSleep<string | undefined>('inbox.selected', params.get('request') ?? undefined);
  const [shown, setShown] = useState<string>();
  const [fresh, setFresh] = useState<string>();
  const [flying, setFlying] = useState<Thing>();
  // A hand-off left for a person needs them too, after what they were asked.
  const mine = notes.find((t) => t.is === 'handoff' && t.note.to === 'person' && !t.note.takenBy);
  const first = view === 'all' || view === 'waiting' ? (waiting[0] ?? mine) : things[0];
  const kept = things.find((t) => t.key === shown);
  const thing = loading ? undefined : (things.find((t) => t.key === selected) ?? things.find((t) => t.is === 'notice' && t.row.items.some((i) => i.n._id === selected)) ?? (inline ? undefined : (kept ?? first)));
  if (thing && thing.key !== shown) {
    setShown(thing.key);
    // It took the place of one that went without being answered here.
    if (shown && thing.key !== selected) setFresh(thing.key);
  }
  // What comes after it is asked for while this one is read, so an answer goes straight on to the next.
  const client = useConvex();
  const next = thing && after(things, thing);
  useEffect(() => {
    if (next?.is === 'notice' && !next.space) story(next.row.items[0], (ref, args) => client.prefetch(ref, args));
  }, [client, next]);
  const leaving = flying && flying.key !== thing?.key ? flying : undefined;
  const quiet = !loading && view === 'all' && !things.length && !olderRows.length;
  // A space that sleeps with nothing new in it has nothing to say.
  const told = resting.some(({ space, state }) => state !== 'asleep' || space.count?.waiting || space.count?.unread);
  const alone = quiet && !leaving && !told;
  useScene({ art: quiet, place: quiet ? LIT : undefined });

  const show = (t: Thing) => {
    setSelected(t.key);
    setFresh(undefined);
    if (t.is === 'notice' && unread(t)) actOf(t).read(t.row.items);
  };
  const leave = (done: Thing, work: () => Promise<unknown>) => {
    if (thing?.key === done.key) {
      const next = after(things, done);
      setFlying(done);
      setShown(next?.key);
      if (next) show(next);
      else setSelected(undefined);
      setFresh(next?.key);
    }
    const put = (away: boolean) =>
      setGone((s) => {
        const all = new Set(s);
        if (away) all.add(done.key);
        else all.delete(done.key);
        return all;
      });
    put(true);
    work().then(
      // A notice has moved to another list by now, and can come back from there.
      () => done.is === 'notice' && put(false),
      (e) => {
        put(false);
        toastError(e);
      },
    );
  };

  // The rows a person can tick, to act on several (KOB-52): a group is one row, and its items go together.
  const entries = useMemo(() => things.flatMap((t) => (t.is === 'notice' && t.row.entry ? [{ entry: t.row.entry, thing: t }] : [])), [things]);
  const keys = useMemo(() => entries.map(({ entry }) => entry.key), [entries]);
  const { checked, toggle, clear, all } = useChecked();
  // A tick goes with its row: a row marked done, snoozed or hidden leaves the list unticked, so Undo brings it back
  // as it was before it was ticked, and Escape and the bar are not held by rows nobody can see.
  if (checked.size) {
    const still = keys.filter((k) => checked.has(k));
    if (still.length !== checked.size) all(still);
  }
  useEscapeClears(checked.size > 0, clear);
  const picked = entries.filter(({ entry }) => checked.has(entry.key)).map(({ entry, thing }): Picked => ({ ...entry, act: actOf(thing) }));
  const tick = (entry: Entry, range: boolean) => toggle(keys, keys.indexOf(entry.key), range);

  // The same function every render (clear and the setters are), so the menu's suggestions below can hold it.
  const go = useCallback(
    (to: View) => {
      clear();
      setSelected(undefined);
      setShown(undefined);
      setFlying(undefined);
      setView(to);
    },
    [clear, setSelected, setView],
  );

  // What the Inbox offers the command menu's Suggestions (spec 4.5): Mark all done when it can run, and the other
  // views. The list changes only when what it offers does.
  const current = feeds.filter(({ feed }) => feed.current.length);
  const total = current.reduce((n, { feed }) => n + feed.current.length, 0);
  const canMarkAll = total > 0;
  const hasSnoozed = feeds.some(({ feed }) => feed.asleep?.length);
  const suggestions = useMemo((): CommandSuggestion[] => {
    const show = (to: Mode, label: string, icon: CommandSuggestion['icon']): CommandSuggestion[] =>
      mode === to ? [] : [{ id: `inbox:${to}`, label, icon, onSelect: () => go(to === 'open' ? 'all' : to) }];
    return [
      ...(canMarkAll ? [{ id: 'inbox:mark-all', label: 'Mark all done', icon: CheckCheck, onSelect: () => setConfirming(true) }] : []),
      ...show('open', 'Show open items', Mail),
      ...(hasSnoozed ? show('snoozed', 'Show snoozed items', Clock) : []),
      ...show('done', 'Show done items', Archive),
    ];
  }, [mode, canMarkAll, hasSnoozed, go]);
  useCommandSuggestions(suggestions);

  // The keyboard: J and K step through the things, and E, H and X act on the one that is open, or on the row that has the focus.
  const box = useRef<ComposerHandle>(null);
  const focused = () => {
    const row = document.activeElement?.closest<HTMLElement>('[data-thing]')?.dataset.thing;
    return things.find((t) => t.key === row) ?? thing;
  };
  const step = (by: number) => {
    const at = focused();
    const next = things[at ? things.indexOf(at) + by : 0];
    if (next) show(next);
  };
  /** The same actions for the row whose thing is open: its sheet goes with it. */
  const away = (t: Thing): RowActions => {
    const act = actOf(t);
    const go = async (run: () => Promise<boolean>) => (leave(t, run), true);
    return { ...act, done: (i) => go(() => act.done(i)), snooze: (i, choice) => go(() => act.snooze(i, choice)), wake: (i) => go(() => act.wake(i)) };
  };
  const actOn = (run: (act: Actions, items: Item[]) => Promise<unknown>) => {
    const t = focused();
    if (t?.is !== 'notice') return;
    const act = actOf(t);
    if (t === thing) leave(t, () => run(act, t.row.items));
    else void run(act, t.row.items);
  };
  useListKeys(
    {
      down: () => step(1),
      up: () => step(-1),
      open: () => box.current?.focus(),
      select: () => {
        const t = focused();
        if (t?.is === 'notice' && t.row.entry) tick(t.row.entry, false);
      },
      edit: () => actOn((act, items) => act.done(items)),
      hide: () => mode === 'open' && actOn((act, items) => act.snooze(items, QUICK_SNOOZE)),
    },
    things.length > 0,
  );

  // A phone puts the thing over the whole list. Coming back, the list is where it was.
  const left = useRef<Left>(undefined);
  const over = inline && !!selected;
  useEffect(() => {
    if (!over) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.shiftKey || !plainKey(e)) return;
      e.preventDefault();
      setSelected(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [over, setSelected]);

  /** What shares its title with another one, as it came or as its row says it: two issues of one name differ only in their keys. */
  const alike = useMemo(() => {
    const first = new Map<string, Thing>();
    const alike = new Set<Thing>();
    for (const t of things) {
      if (t.is !== 'notice') continue;
      const [head] = t.row.items;
      for (const title of new Set([head.n.title, titleOf(head, w.me.name)])) {
        const other = first.get(title);
        if (other) alike.add(other).add(t);
        else first.set(title, t);
      }
    }
    return alike;
  }, [things, w.me.name]);
  // The page answers as it is when it is asked. So no row is drawn again for a new answer, and what is open by the time a slow
  // answer has been sent stays open.
  const asked = useRef<Asks>(undefined);
  useLayoutEffect(() => {
    asked.current = {
      show,
      leave,
      tick,
      act: (t) => (t.key === thing?.key ? away(t) : actOf(t)),
      expand: (entry, expanded) =>
        setOpened((was) => {
          const rest = was.filter((key) => key !== entry.key);
          return expanded ? [...rest, entry.key] : rest;
        }),
    };
  });
  const [ask] = useState<Asks>(() => {
    const page = () => asked.current!;
    return {
      show: (t) => page().show(t),
      leave: (t, work) => page().leave(t, work),
      tick: (entry, range) => page().tick(entry, range),
      expand: (entry, expanded) => page().expand(entry, expanded),
      act: (t) => ({
        open: (i) => page().act(t).open(i),
        read: (i) => page().act(t).read(i),
        done: (i) => page().act(t).done(i),
        snooze: (i, choice) => page().act(t).snooze(i, choice),
        wake: (i) => page().act(t).wake(i),
      }),
    };
  });
  const draw = (t: Thing) => {
    const entry = t.is === 'notice' ? t.row.entry : undefined;
    return (
      <ThingRow
        thing={t}
        mode={mode}
        ask={ask}
        active={!inline && t === thing}
        current={t.key === shown}
        checked={!!entry && checked.has(entry.key)}
        expanded={!!entry && openGroups.has(entry.key)}
        position={alike.has(t) ? things.indexOf(t) + 1 : undefined}
      />
    );
  };

  const hasOlder = olderRows.length > 0;
  const rows = (all: Thing[]) => all.map((t): Line => ({ key: t.key, draw: () => draw(t) }));
  const lines: Line[] = [
    ...(waiting.length ? [{ key: '#waiting', draw: () => <ListGroup label="Waiting on you" count={waiting.length} /> }] : []),
    ...rows(waiting),
    ...(notes.length ? [{ key: '#notes', draw: () => <ListGroup label="Hand-offs" count={notes.length} /> }] : []),
    ...rows(notes),
    ...(mode === 'open' && updates.length
      ? [{ key: '#updates', draw: () => <ListGroup label="Updates" count={updates.filter((t) => t.is === 'notice' && t.row.entry).length} /> }]
      : []),
    ...rows(updates),
    ...(hasOlder
      ? [
          {
            key: '#older',
            draw: () => (
              <ListGroup
                label="Older than a week"
                count={olderRows.filter((t) => t.is === 'notice' && t.row.entry).length}
                collapsible
                collapsed={!olderShown}
                onCollapsedChange={(c) => setOlderShown(!c)}
              />
            ),
          },
        ]
      : []),
    ...rows(older),
    ...(resting.length ? [{ key: '#spaces', draw: () => <ListGroup label="Other spaces" count={resting.length} /> }] : []),
    ...resting.map(({ space, state }): Line => ({ key: space.id, draw: () => <SpaceRow space={space} state={state} onOpen={() => goTo(linkTo(space, 'inbox'))} /> })),
  ];

  const empty = !loading && !things.length && !olderRows.length && !told;
  const nothing = (as: 'h1' | 'h2') => (
    <Nothing as={as} line={VIEWS[view].none}>
      {quiet && (
        <p>
          <Button variant="secondary" render={<Link to={`/w/${workspaceId}/today`} />}>
            Back to today
          </Button>
          {hasSnoozed && (
            <Button variant="ghost" onClick={() => go('snoozed')}>
              Snoozed
            </Button>
          )}
          <Button variant="ghost" onClick={() => go('done')}>
            Done
          </Button>
        </p>
      )}
      {quiet && !w.projects.length && <GetStarted />}
    </Nothing>
  );
  const one = (t: Thing, goes?: boolean) => (
    <One
      thing={t}
      mode={mode}
      act={actOf(t)}
      box={goes ? null : box}
      hold={fresh === t.key}
      leave={(work) => ask.leave(t, work)}
      onBack={inline ? () => setSelected(undefined) : undefined}
    />
  );
  const sheet = (t: Thing, goes?: boolean) => (
    <section
      key={t.key}
      className="inbox-sheet"
      data-surface="page"
      data-flying={goes || undefined}
      inert={goes}
      onAnimationEnd={(e) => {
        if (goes && e.target === e.currentTarget) setFlying(undefined);
      }}
    >
      {t.space ? (
        <InSpace space={t.space} failed={<NotHere space={t.space} onOpen={() => goTo(linkTo(t.space!, 'inbox'))} />}>
          {one(t, goes)}
        </InSpace>
      ) : (
        one(t, goes)
      )}
    </section>
  );

  return (
    <>
      {others.map((space) => (
        <InSpace key={space.id} space={space} failed={<Failed id={space.id} hear={hear} />}>
          <ThereFeed id={space.id} mode={mode} hear={hear} />
        </InSpace>
      ))}
      {!alone && (
        <ShellView
          title="Inbox"
          checkboxes={entries.length ? { count: picked.length, clear } : undefined}
          selection={thing?.key === selected ? selected : undefined}
          defaultSelection={thing?.key}
          onBack={() => setSelected(undefined)}
          localKeys
          scope={
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button variant="ghost" className="inbox-view" aria-label={`Show: ${VIEWS[view].label}`} />}
              >
                {view !== 'all' && VIEWS[view].label}
                <ChevronDown aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent width="sm">
                {(Object.keys(VIEWS) as View[]).map((v) => [
                  v === 'snoozed' && <DropdownMenuSeparator key="line" />,
                  <DropdownMenuItem key={v} aria-current={view === v || undefined} onClick={() => go(v)}>
                    {VIEWS[v].label}
                  </DropdownMenuItem>,
                ])}
              </DropdownMenuContent>
            </DropdownMenu>
          }
          actions={
            canMarkAll && (
              <Hint label="Mark all done">
                <Button variant="ghost" size="icon-sm" aria-label="Mark all done" onClick={() => setConfirming(true)}>
                  <CheckCheck aria-hidden />
                </Button>
              </Hint>
            )
          }
          index={
            <div className="inbox-list" aria-busy={loading || undefined}>
              {loading ? (
                late && <ListSkeleton density="two-line" rows={6} />
              ) : empty ? (
                inline && nothing('h2')
              ) : (
                <Lines label={LIST[mode]} lines={lines} at={shown} bring={askedForOlder ? '#older' : undefined} left={left} ahead={settled} picking={picked.length > 0} />
              )}
            </div>
          }
        >
          {null}
        </ShellView>
      )}
      <div className="inbox" data-surface="frame">
        {(alone || !inline) && (
          <div className="inbox-rest" hidden={!!thing || loading || coming}>
            {nothing(alone ? 'h1' : 'h2')}
          </div>
        )}
        {thing && settled && <div data-surface="page" aria-hidden className="sheet-paper" />}
        {thing && settled && sheet(thing)}
        {leaving && sheet(leaving, true)}
      </div>
      {picked.length > 0 && (
        <div className="selection-dock inbox-dock">
          <InboxBar mode={mode} picked={picked} shown={entries.length} onSelectAll={() => all(keys)} onClear={clear} />
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Mark all done?"
        description={`This moves ${current.some(({ feed }) => feed.current.length >= OPEN_LIMIT) ? 'the newest ' : ''}${plural(total)}${current.length > 1 ? ` in ${current.length} spaces` : ''} to Done; snoozed and older items stay.`}
        confirmLabel={`Mark ${plural(total)} done`}
        onConfirm={async () => {
          setConfirming(false);
          await Promise.all(current.map(({ feed }) => feed.act.many.done(feed.current.map((i) => i.n._id))));
        }}
      />
    </>
  );
}

/** What the other spaces' Inboxes hold, by space. Null for one that failed. */
type There = ReadonlyMap<string, Feed | null>;
type Hear = (id: string, feed: Feed | null | undefined) => void;

function useThere() {
  const [there, setThere] = useState<There>(new Map());
  const hear = useCallback<Hear>(
    (id, feed) =>
      setThere((before) => {
        const all = new Map(before);
        if (feed === undefined) all.delete(id);
        else all.set(id, feed);
        return all;
      }),
    [],
  );
  return [there, hear] as const;
}

/** Reads another space's Inbox for the page. It draws nothing, and is drawn again only by what it reads. */
const ThereFeed = memo(function ThereFeed({ id, mode, hear }: { id: string; mode: Mode; hear: Hear }) {
  const feed = useFeed(mode);
  useEffect(() => hear(id, feed), [id, feed, hear]);
  useEffect(() => () => hear(id, undefined), [id, hear]);
  return null;
});

function Failed({ id, hear }: { id: string; hear: Hear }) {
  useEffect(() => {
    hear(id, null);
    return () => hear(id, undefined);
  }, [id, hear]);
  return null;
}

/** Something of another space that did not come: it may have gone, or the space does not answer. */
function NotHere({ space, onOpen }: { space: OtherSpace; onOpen: () => void }) {
  return (
    <Empty alert line="This could not be shown here">
      <Button variant="secondary" onClick={onOpen}>
        Open {space.name}
      </Button>
    </Empty>
  );
}

/** Nothing here, said as large as a question would be. */
function Nothing({ as: Line, line, children }: { as: 'h1' | 'h2'; line: string; children?: ReactNode }) {
  return (
    <div className="inbox-nothing">
      <Line>
        {line}
        <i>.</i>
      </Line>
      {children}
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
  picked: Picked[];
  shown: number;
  onSelectAll: () => void;
  onClear: () => void;
}) {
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
  const run = async (act: (many: Actions['many'], ids: Ids) => Promise<boolean>) => {
    const sent = picked.map((e) => {
      const before = tried.current.get(e.key);
      return [e.key, before ? e.ids.filter((id) => before.includes(id)) : e.ids] as const;
    });
    // Each space is told of its own.
    const of = new Map<Actions, Ids>();
    picked.forEach((e, i) => of.set(e.act, [...(of.get(e.act) ?? []), ...sent[i][1]]));
    setBusy(true);
    try {
      const moved = await Promise.all([...of].map(([{ many }, ids]) => act(many, ids)));
      if (moved.every(Boolean)) onClear();
      else tried.current = new Map(sent);
    } finally {
      setBusy(false);
    }
  };
  const actions: MenuItemSpec[] = [
    ...(mode !== 'done'
      ? [{ id: 'done', label: 'Mark done', icon: Archive, disabled: busy, onSelect: () => void run((many, ids) => many.done(ids)) }]
      : []),
    ...(mode === 'open' && picked.some((e) => e.unread)
      ? [{ id: 'read', label: 'Mark read', icon: MailOpen, disabled: busy, onSelect: () => void run((many, ids) => many.read(ids)) }]
      : []),
    ...(mode === 'snoozed'
      ? [{ id: 'wake', label: 'Bring back now', icon: Undo2, disabled: busy, onSelect: () => void run((many, ids) => many.wake(ids)) }]
      : []),
    ...(mode === 'done'
      ? [
          {
            id: 'reopen',
            label: 'Move back to open',
            icon: ArchiveRestore,
            disabled: busy,
            onSelect: () => void run((many, ids) => many.reopen(ids)),
          },
        ]
      : []),
    ...(picked.length < shown
      ? [{ id: 'all', label: `Select all ${shown}`, icon: ListChecks, disabled: busy, onSelect: onSelectAll }]
      : []),
  ];
  return (
    <Suspense fallback={null}>
      <SelectionBar count={picked.length} label="Selected inbox items" actions={actions} onClear={onClear}>
        {mode === 'open' && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
              <Clock aria-hidden /> Snooze
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" width="md">
              <SnoozeItems onSnooze={(choice) => void run((many, ids) => many.snooze(ids, choice))} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </SelectionBar>
    </Suspense>
  );
}

/** The first five minutes: a new workspace has a #general and nothing else, so say what to do next. A local workspace has no one to invite, and its channel row does not say who is there. */
export function GetStarted() {
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const { newProject, invite } = useShellActions();
  const general = w.channels.find((c) => !c.projectId);
  if (isCloudGuest(w)) {
    return (
      <p className="mt-8 text-sm text-muted-foreground">
        No projects are shared with you. Ask an owner or admin for access.
      </p>
    );
  }
  const icon = (Icon: typeof Hash) => <Icon className="size-4 text-faint-foreground" aria-hidden />;
  return (
    <PageSection title="Get started" className="mt-8">
      <Card className="p-1">
        <List aria-label="Get started" density="compact" layout="flush" columns={['16px']}>
          {w.me.role !== 'guest' && (
            <ListRow lead={[icon(FolderPlus)]} title="Make your first project" onOpen={newProject} />
          )}
          {isAdmin(w) && !local && (
            <ListRow lead={[icon(UserPlus)]} title="Invite people" onOpen={invite} />
          )}
          {general && (
            <ListRow
              lead={[icon(Hash)]}
              title={`Say hello in #${general.name}`}
              href={`/w/${w.workspace._id}/chat/${general._id}`}
            />
          )}
        </List>
      </Card>
    </PageSection>
  );
}
