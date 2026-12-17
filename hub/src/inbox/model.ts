import { useNavigate } from 'react-router';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  AtSign,
  ChevronDown,
  ChevronUp,
  CircleDot,
  CircleHelp,
  ClipboardList,
  Clock,
  MailOpen,
  MessageSquare,
  Play,
  Reply,
  ScrollText,
  Trash2,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { tidyMenu, type MenuItemSpec } from '@/components/ui/context-menu';
import { useWorkspace } from '@/shell/workspace';
import type { SnoozeChoice } from '../../shared/inbox';
import { useMarkDone, useMarkRead, useReopen, useSnooze, useUnsnooze, type Item } from './actions';

/*
 * What the Inbox's rows are and what can be done to them, apart from how a row looks (Rows.tsx) and the page
 * (Inbox.tsx).
 */

export const KIND: Record<Doc<'notifications'>['kind'], { icon: typeof AtSign; label: string }> = {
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

/** Which list a row is in: it decides what its actions do. */
export type Mode = 'open' | 'snoozed' | 'done';

/** A row's tick box, for acting on several rows at once (KOB-52). A group is one row. */
export type Tick = { checked: boolean; onCheck: (range: boolean) => void };

export const SNOOZE_CHOICES: { choice: SnoozeChoice; label: string }[] = [
  { choice: 'hour', label: 'In 1 hour' },
  { choice: 'tomorrow', label: 'Tomorrow morning' },
  { choice: 'week', label: 'In a week' },
];

/** H snoozes the current row until this. */
export const QUICK_SNOOZE: SnoozeChoice = 'tomorrow';

/** The snooze choices as a submenu of a row's menu (right click, the hover "⋯" and the phone sheet). */
export function snoozeMenu(onSnooze: (choice: SnoozeChoice) => void): MenuItemSpec {
  return {
    id: 'snooze',
    label: 'Snooze',
    icon: Clock,
    items: SNOOZE_CHOICES.map(({ choice, label }) => ({
      id: `snooze-${choice}`,
      label,
      shortcut: choice === QUICK_SNOOZE ? 'list.hide' : undefined,
      onSelect: () => onSnooze(choice),
    })),
  };
}

type Ids = Id<'notifications'>[];

/** A row a person can tick: one item, or a group of items from one source, which go together. */
export type Entry = { key: string; ids: Ids; unread: boolean };

export const entryOf = (g: Item[]): Entry => ({
  // One source can have a group in each section. Expanding or ticking one must leave the other alone.
  key: g.length > 1 ? `${g[0].older ? 'older' : 'group'}:${g[0].source.key}` : g[0].n._id,
  ids: g.map((i) => i.n._id),
  unread: g.some((i) => !i.n.readAt),
});

/**
 * A row of the list as it is drawn, in order: an entry (one item, or the first of a group, standing for the group)
 * or one of the rest of an open group under it. The keyboard's current row is an index into these.
 */
export type RowSpec = { key: string; items: Item[]; entry?: Entry; nested?: boolean };

/** The rows for these groups, each open group followed by the rest of its items. */
export function rowsOf(groups: Item[][], open: ReadonlySet<string>): RowSpec[] {
  const out: RowSpec[] = [];
  for (const g of groups) {
    const entry = entryOf(g);
    out.push({ key: entry.key, items: g, entry });
    if (g.length > 1 && open.has(entry.key))
      for (const i of g.slice(1)) out.push({ key: `${entry.key}/${i.n._id}`, items: [i], nested: true });
  }
  return out;
}

/** Where the keyboard's current row goes after a step of `by`, in a list of `length` rows. Nothing is current at
 *  first (-1), and the first step lands on the first row. A cursor past the end (rows marked done left) is pulled
 *  back first, so the row that took a done row's place is where the next step starts. */
export function stepCursor(cursor: number, by: number, length: number): number {
  if (!length) return -1;
  if (cursor < 0) return 0;
  return Math.max(0, Math.min(length - 1, Math.min(cursor, length - 1) + by));
}

/** Where a notice leads. */
export function useOpenItem() {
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
    } else if (n.channelId) {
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

/** What can be done to one row's items: a single item, or every item of a group, which go together. */
export function useRowActions(mode: Mode) {
  const markRead = useMarkRead();
  const markDone = useMarkDone();
  const reopen = useReopen();
  const snooze = useSnooze();
  const unsnooze = useUnsnooze();
  const openItem = useOpenItem();
  const ids = (items: Item[]) => items.map((i) => i.n._id);
  const unread = (items: Item[]) => items.filter((i) => !i.n.readAt).map((i) => i.n._id);
  return {
    /** Opening marks what it stands for read. */
    open: (items: Item[]) => {
      if (unread(items).length) void markRead(unread(items));
      openItem(items[0]);
    },
    read: (items: Item[]) => void markRead(unread(items)),
    /** Done on Open and Snoozed; on Done, back to open. */
    done: (items: Item[]) => void (mode === 'done' ? reopen(ids(items)) : markDone(ids(items))),
    snooze: (items: Item[], choice: SnoozeChoice) => void snooze(ids(items), choice),
    wake: (items: Item[]) => void unsnooze(ids(items)),
  };
}

export type Actions = ReturnType<typeof useRowActions>;

/** One menu for a row: right click, the hover "⋯" and the phone sheet all show it. */
export function rowMenu(
  items: Item[],
  mode: Mode,
  act: Actions,
  /** A group's rest, shown or not: the menu offers to show or hide them (on a phone, its only way). */
  group?: { expanded: boolean; onExpandedChange: (expanded: boolean) => void },
): MenuItemSpec[] {
  const unread = items.some((i) => !i.n.readAt);
  const menu: MenuItemSpec[] = [
    { id: 'open', label: 'Open', icon: ArrowUpRight, shortcut: 'list.open', onSelect: () => act.open(items) },
  ];
  if (group && items.length > 1)
    menu.push({
      id: 'expand',
      label: group.expanded ? 'Show less' : `Show ${items.length - 1} more`,
      icon: group.expanded ? ChevronUp : ChevronDown,
      onSelect: () => group.onExpandedChange(!group.expanded),
    });
  menu.push({ separator: true });
  if (mode === 'snoozed') menu.push({ id: 'wake', label: 'Bring back now', icon: Undo2, onSelect: () => act.wake(items) });
  if (mode === 'done')
    menu.push({ id: 'reopen', label: 'Move back to open', icon: ArchiveRestore, shortcut: 'list.edit', onSelect: () => act.done(items) });
  else menu.push({ id: 'done', label: 'Mark done', icon: Archive, shortcut: 'list.edit', onSelect: () => act.done(items) });
  if (mode === 'open') menu.push(snoozeMenu((choice) => act.snooze(items, choice)));
  if (mode === 'open' && unread) menu.push({ id: 'read', label: 'Mark read', icon: MailOpen, onSelect: () => act.read(items) });
  return tidyMenu(menu);
}
