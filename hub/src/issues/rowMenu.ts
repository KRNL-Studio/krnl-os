import { CircleDashed, GitBranch, Link2, ListChecks, SignalHigh, Trash2, UserRound, UserRoundX } from 'lucide-react';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import type { ShortcutId } from '@/lib/shortcuts';
import { PRIORITIES, STATUS, STATUSES, priorityOf, type Status } from './meta';

/** What a row's menu can do to its issue. Leave one out and its items go. */
export type IssueMenuActions = {
  setStatus?: (s: Status) => void;
  setPriority?: (p: number) => void;
  /** Assign it to me; absent when it is already mine or I may not edit it. */
  assignMe?: () => void;
  unassign?: () => void;
  copyLink: () => void;
  copyBranch: () => void;
  /** Tick it, or let go of it, where there is no pointer to bring its tick box out. */
  select?: { selected: boolean; toggle: () => void };
  /** Delete it for good, after the confirm (issues have no archive to restore from). */
  remove?: () => void;
  /** Show the keys that do the same on the keyboard's row (S, P, I). A phone's sheet leaves them out. */
  keys?: boolean;
};

/**
 * One issue's menu, written once (spec 3.1, 3.10): the right click on its row, the hover "⋯" and the phone sheet all
 * show this. Status and priority are submenus with the current one checked.
 */
export function issueMenu(issue: { status: Status; priority: number }, a: IssueMenuActions): MenuItemSpec[] {
  const items: MenuItemSpec[] = [];
  const key = (id: ShortcutId) => (a.keys ? { shortcut: id } : {});
  if (a.setStatus) {
    const set = a.setStatus;
    items.push({
      id: 'status',
      label: 'Status',
      icon: CircleDashed,
      ...key('issue.status'),
      items: STATUSES.map((s) => ({
        id: `status-${s}`,
        label: STATUS[s].label,
        checked: issue.status === s,
        onSelect: () => set(s),
      })),
    });
  }
  if (a.setPriority) {
    const set = a.setPriority;
    const level = priorityOf(issue.priority);
    items.push({
      id: 'priority',
      label: 'Priority',
      icon: SignalHigh,
      ...key('issue.priority'),
      items: PRIORITIES.map((p) => ({
        id: `priority-${p.value}`,
        label: p.label,
        checked: level === p.value,
        onSelect: () => set(p.value),
      })),
    });
  }
  if (a.assignMe)
    items.push({
      id: 'assign-me',
      label: 'Assign to me',
      icon: UserRound,
      ...key('issue.assignMe'),
      onSelect: a.assignMe,
    });
  if (a.unassign) items.push({ id: 'unassign', label: 'Unassign', icon: UserRoundX, onSelect: a.unassign });
  if (items.length) items.push({ separator: true });
  items.push(
    { id: 'copy-link', label: 'Copy link', icon: Link2, onSelect: a.copyLink },
    { id: 'copy-branch', label: 'Copy branch name', icon: GitBranch, onSelect: a.copyBranch },
  );
  if (a.select)
    items.push({ id: 'select', label: a.select.selected ? 'Deselect' : 'Select', icon: ListChecks, onSelect: a.select.toggle });
  if (a.remove)
    items.push({ separator: true }, { id: 'delete', label: 'Delete…', icon: Trash2, danger: true, onSelect: a.remove });
  return items;
}

export { shortAgo as shortAge } from '@/lib/dates';
