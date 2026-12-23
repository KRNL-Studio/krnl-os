/**
 * Every keyboard shortcut KRNL OS shows, in one list (docs/design/kernel-ui-spec.md 3.12 and 4.5). The shortcut
 * sheet, the command menu, menus and Hint read it, so a key is written once and shown the same everywhere.
 *
 * A key here is `keys`: each inner array is one chord, pressed together; two chords are a sequence, pressed one
 * after the other. `Mod` is ⌘ on a Mac and Ctrl elsewhere. lib/useKeys.ts binds them, on lib/keys.ts's rules:
 * `useKeySequences` for "G then I" (the command menu binds the Go to keys), `useListKeys` for J, K, Enter, X, E and H
 * on a list.
 */
import { isMac } from './keys';

export type ShortcutGroup = 'General' | 'Navigation' | 'Lists' | 'Issue' | 'Editor' | 'Board';

export type ShortcutId =
  | 'palette.open'
  | 'shortcuts.open'
  | 'sidebar.toggle'
  | 'issue.new'
  | 'doc.new'
  | 'filter.open'
  | 'go.inbox'
  | 'go.myIssues'
  | 'go.chat'
  | 'go.knowledge'
  | 'go.agents'
  | 'go.history'
  | 'go.settings'
  | 'list.down'
  | 'list.up'
  | 'list.open'
  | 'list.select'
  | 'list.edit'
  | 'list.hide'
  | 'issue.assignMe'
  | 'issue.status'
  | 'issue.priority'
  | 'editor.bold'
  | 'editor.italic'
  | 'editor.link'
  | 'editor.openLink'
  | 'board.present';

export type Shortcut = { id: ShortcutId; label: string; group: ShortcutGroup; keys: string[][] };

export const SHORTCUTS: readonly Shortcut[] = [
  { id: 'palette.open', label: 'Search or run a command', group: 'General', keys: [['Mod', 'K']] },
  { id: 'shortcuts.open', label: 'Keyboard shortcuts', group: 'General', keys: [['?']] },
  { id: 'sidebar.toggle', label: 'Toggle sidebar', group: 'General', keys: [['Mod', '\\']] },
  { id: 'issue.new', label: 'New issue', group: 'General', keys: [['C']] },
  { id: 'doc.new', label: 'New doc', group: 'General', keys: [['N']] },
  { id: 'filter.open', label: 'Filter', group: 'General', keys: [['/']] },
  { id: 'go.inbox', label: 'Go to Inbox', group: 'Navigation', keys: [['G'], ['I']] },
  { id: 'go.myIssues', label: 'Go to Issues', group: 'Navigation', keys: [['G'], ['M']] },
  { id: 'go.chat', label: 'Go to Chat', group: 'Navigation', keys: [['G'], ['C']] },
  { id: 'go.knowledge', label: 'Go to Docs', group: 'Navigation', keys: [['G'], ['K']] },
  { id: 'go.agents', label: 'Go to Your AIs', group: 'Navigation', keys: [['G'], ['A']] },
  { id: 'go.history', label: 'Go to History', group: 'Navigation', keys: [['G'], ['H']] },
  { id: 'go.settings', label: 'Go to Settings', group: 'Navigation', keys: [['G'], ['S']] },
  { id: 'list.down', label: 'Next row', group: 'Lists', keys: [['J']] },
  { id: 'list.up', label: 'Previous row', group: 'Lists', keys: [['K']] },
  { id: 'list.open', label: 'Open row', group: 'Lists', keys: [['Enter']] },
  { id: 'list.select', label: 'Select row', group: 'Lists', keys: [['X']] },
  // What the Inbox does with them (src/inbox/model.ts): the sheet said "Edit row" and "Hide row", which neither does.
  { id: 'list.edit', label: 'Mark done', group: 'Lists', keys: [['E']] },
  { id: 'list.hide', label: 'Snooze', group: 'Lists', keys: [['H']] },
  { id: 'issue.assignMe', label: 'Assign to me', group: 'Issue', keys: [['I']] },
  { id: 'issue.status', label: 'Change status', group: 'Issue', keys: [['S']] },
  { id: 'issue.priority', label: 'Change priority', group: 'Issue', keys: [['P']] },
  { id: 'editor.bold', label: 'Bold', group: 'Editor', keys: [['Mod', 'B']] },
  { id: 'editor.italic', label: 'Italic', group: 'Editor', keys: [['Mod', 'I']] },
  { id: 'editor.link', label: 'Add a link', group: 'Editor', keys: [['Mod', 'K']] },
  // docs/issueKeyLinks.ts binds it: the page link or issue key at the cursor.
  { id: 'editor.openLink', label: 'Open the link at the cursor', group: 'Editor', keys: [['Mod', 'Enter']] },
  // The canvas binds it (public/canvas/app.js, the `present` command).
  { id: 'board.present', label: 'Present', group: 'Board', keys: [['Mod', 'Shift', 'P']] },
];

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['General', 'Navigation', 'Lists', 'Issue', 'Editor', 'Board'];

export const shortcutGroupLabel = (group: ShortcutGroup) => (group === 'Board' ? 'Canvas' : group);

const byId = new Map(SHORTCUTS.map((s) => [s.id, s]));

export function shortcut(id: ShortcutId): Shortcut {
  const s = byId.get(id);
  if (!s) throw new Error(`Unknown shortcut ${id}`);
  return s;
}

/** The shortcuts of one group, in the order the list gives them: what the shortcut sheet shows under a heading. */
export function shortcutsIn(group: ShortcutGroup): Shortcut[] {
  return SHORTCUTS.filter((s) => s.group === group);
}

/** A shortcut's two keys when it is a sequence ("G then I"), for `useKeySequences` in lib/keys.ts. */
export function sequenceOf(id: ShortcutId): readonly [string, string] | null {
  const { keys } = shortcut(id);
  return keys.length === 2 && keys[0].length === 1 && keys[1].length === 1 ? [keys[0][0], keys[1][0]] : null;
}

/** The keys in words, for an accessible name or a test: "G then I", "⌘ K". */
export function keysText(id: ShortcutId, mac = isMac): string {
  return shortcut(id)
    .keys.map((chord) => chord.map((k) => keyLabel(k, mac)).join(mac ? '' : ' '))
    .join(' then ');
}

const MAC: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Enter: '↵' };
const OTHER: Record<string, string> = { Mod: 'Ctrl', Enter: 'Enter' };

/** One key as a cap shows it: ⌘ ⇧ ⌥ ⌃ ↵ on a Mac, Ctrl, Shift and Alt elsewhere. */
export function keyLabel(key: string, mac = isMac): string {
  return (mac ? MAC[key] : OTHER[key]) ?? key;
}
