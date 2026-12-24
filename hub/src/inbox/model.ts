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
import type { Doc, Handoff, Id } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { tidyMenu, type MenuItemSpec } from '@/components/ui/context-menu';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';
import type { SnoozeChoice } from '../../shared/inbox';
import { useMarkDone, useMarkRead, useReopen, useSnooze, useUnsnooze, type Item } from './actions';

/*
 * What the Inbox's rows are and what can be done to them, apart from how a row looks (Rows.tsx) and the page
 * (Inbox.tsx).
 */

/** Where a notice comes from, in a word or two: its project, else its channel, else what it is about. */
export function placeOf({ projectId, source, actor, n }: Item, w: Pick<WorkspaceData, 'projects' | 'channels'>): string {
  const project = w.projects.find((p) => p.project._id === projectId)?.project.name;
  const channel = n.channelId && w.channels?.find((c) => c._id === n.channelId);
  return project ?? (channel ? `#${channel.name}` : source.name !== actor?.name && source.name !== n.title ? aiName(source.name) : '');
}

/** Who left a hand-off, and who it is for or who has it. */
export function handoffLine({ writtenBy, takenBy, to }: Handoff): string {
  const by = `${aiName(writtenBy)} left this`;
  return takenBy ? `${by}, and ${aiName(takenBy)} picked it up` : `${by} for ${to === 'person' ? 'you' : to === 'any' ? 'any AI' : aiName(to)}`;
}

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

/** What an item's button says, with where it goes, or why there is nowhere to go. */
export type Place = { label: string; path: string; why?: undefined } | { label: string; path?: undefined; why: string };

/**
 * Where a notice leads. The words and the page are decided together, so a button never names a page that it cannot open.
 * `base` is the workspace's own address.
 */
export function placeToOpen({ n, projectId, threadId }: Item, base: string): Place {
  const project = projectId && `${base}/p/${projectId}`;
  // A page or a channel outside a project lives at the workspace.
  const at = project ?? base;
  const gone = (label: string): Place => ({ label, why: 'It is gone, or it is no longer shared with you.' });
  // An issue has no page without its project. Without the issue there is no telling which that was.
  if (n.issueId) {
    const label = 'Open the issue';
    return project ? { label, path: `${project}/issues/${n.issueId}` } : gone(label);
  }
  // A comment on a card opens the canvas with that card's comments showing (KOB-156).
  if (n.boardId)
    return { label: 'Open the canvas', path: `${at}/boards/${n.boardId}${n.cardId ? `?card=${encodeURIComponent(n.cardId)}` : ''}` };
  // A mention opens the page at its block (KOB-60).
  if (n.docId)
    return { label: 'Open the document', path: `${at}/docs/${n.docId}${n.blockId ? `?block=${encodeURIComponent(n.blockId)}` : ''}` };
  // The thread opens at its root, so a reply's notice shows the whole thread, not the reply alone.
  if (n.channelId) return { label: 'Open the chat', path: `${at}/chat/${n.channelId}${threadId ? `?m=${threadId}` : ''}` };
  if (n.runId) return { label: 'Open the run', path: `${base}/agents?run=${n.runId}` };
  // Several issues given at once (KOB-52) are listed together on My issues, and the rest in their project.
  if (n.kind === 'assigned') return { label: 'Open my issues', path: `${base}/my-issues` };
  if (n.issueIds?.length || n.kind === 'stale') {
    const label = 'Open the issues';
    // The day's stale issues in a project (KOB-129) open its list with the Stale filter on.
    return project ? { label, path: `${project}/issues${n.kind === 'stale' ? '?stale=1' : ''}` } : gone(label);
  }
  if (n.kind === 'run') return { label: 'Open Your AIs', path: `${base}/agents` };
  // A workspace being deleted, or not any more (KOB-17): an owner cancels it with their data.
  if (n.kind === 'workspace') return { label: 'Open settings', path: `${base}/settings/data` };
  // KRNL Studio opened the workspace or its machine: every visit is listed there.
  if (n.visits) return { label: 'See every visit', path: `${base}/settings/people` };
  // Working rules changed (KOB-124): the workspace's are in Settings, which links each project's.
  if (n.kind === 'rules') return { label: 'Open the rules', path: `${base}/settings/rules` };
  return { label: 'Open', why: 'All of it is here. There is no page to open.' };
}

/** Opens what a notice is about. */
export function useOpenItem() {
  const w = useWorkspace();
  const navigate = useNavigate();
  return (item: Item) => {
    const { path } = placeToOpen(item, `/w/${w.workspace._id}`);
    if (path) void navigate(path);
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
    done: (items: Item[]): Promise<boolean> => (mode === 'done' ? reopen(ids(items)) : markDone(ids(items))),
    snooze: (items: Item[], choice: SnoozeChoice) => snooze(ids(items), choice),
    wake: (items: Item[]) => unsnooze(ids(items)),
    /** The same for several at once, by id. Each says whether every item moved. */
    many: { done: markDone, read: markRead, reopen, snooze, wake: unsnooze },
  };
}

export type Actions = ReturnType<typeof useRowActions>;
/** What a row asks of them. */
export type RowActions = Omit<Actions, 'many'>;

/** One menu for a row: right click, the hover "⋯" and the phone sheet all show it. */
export function rowMenu(
  items: Item[],
  mode: Mode,
  act: RowActions,
  /** A group's rest, shown or not: the menu offers to show or hide them (on a phone, its only way). */
  group?: { expanded: boolean; onExpandedChange: (expanded: boolean) => void },
): MenuItemSpec[] {
  const unread = items.some((i) => !i.n.readAt);
  const menu: MenuItemSpec[] = [
    { id: 'open', label: 'Open', icon: ArrowUpRight, shortcut: 'list.open', why: placeToOpen(items[0], '').why, onSelect: () => act.open(items) },
  ];
  if (group && items.length > 1)
    menu.push({
      id: 'expand',
      label: group.expanded ? 'Show less' : `Show ${items.length - 1} more`,
      icon: group.expanded ? ChevronUp : ChevronDown,
      onSelect: () => group.onExpandedChange(!group.expanded),
    });
  menu.push({ separator: true });
  if (mode === 'snoozed') menu.push({ id: 'wake', label: 'Bring back now', icon: Undo2, onSelect: () => void act.wake(items) });
  if (mode === 'done')
    menu.push({ id: 'reopen', label: 'Move back to open', icon: ArchiveRestore, shortcut: 'list.edit', onSelect: () => void act.done(items) });
  else menu.push({ id: 'done', label: 'Mark done', icon: Archive, shortcut: 'list.edit', onSelect: () => void act.done(items) });
  if (mode === 'open') menu.push(snoozeMenu((choice) => void act.snooze(items, choice)));
  if (mode === 'open' && unread) menu.push({ id: 'read', label: 'Mark read', icon: MailOpen, onSelect: () => act.read(items) });
  return tidyMenu(menu);
}
