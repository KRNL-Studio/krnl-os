import type { Level } from './workspace';

export type Perms = { chat: Level; issues: Level; docs: Level; boards: Level; agents: Level };

export const PRESETS: { key: string; label: string; hint: string; perms: Perms }[] = [
  {
    key: 'full',
    label: 'Full access',
    hint: 'Chat, issues, docs, boards and agents',
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
  },
  {
    key: 'collab',
    label: 'Collaborator',
    hint: 'Everything except summoning agents',
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
  },
  {
    key: 'comment',
    label: 'Can comment',
    hint: 'Read everything, chat and comment',
    perms: { chat: 'edit', issues: 'comment', docs: 'comment', boards: 'comment', agents: 'view' },
  },
  {
    key: 'view',
    label: 'View only',
    hint: 'Read, nothing more',
    perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' },
  },
];

/** How many times a room code can be used (0 is no limit) and when it expires (0 is never). */
export const INVITE_USES = [
  { value: '1', label: 'Once' },
  { value: '5', label: '5 times' },
  { value: '25', label: '25 times' },
  { value: '0', label: 'Unlimited' },
];
export const INVITE_EXPIRY = [
  { value: '1', label: 'In a day' },
  { value: '7', label: 'In a week' },
  { value: '30', label: 'In 30 days' },
  { value: '0', label: 'Never' },
];

/** What a new room code starts as. A code can be forwarded or leaked, so it opens as little as it
 *  can: one use, comment access, gone in a day. Wider is a choice someone makes. */
export const INVITE_DEFAULTS = {
  perms: PRESETS.find((p) => p.key === 'comment')!.perms,
  uses: '1',
  days: '1',
};

export const FEATURE_LABELS: Record<keyof Perms, string> = {
  chat: 'Chat',
  issues: 'Issues',
  docs: 'Docs',
  boards: 'Boards',
  agents: 'Agents',
};

export const LEVEL_LABELS: Record<Level, string> = { none: 'No access', view: 'View', comment: 'Comment', edit: 'Edit' };

export function presetOf(p: Perms) {
  return PRESETS.find((x) => (Object.keys(p) as (keyof Perms)[]).every((k) => x.perms[k] === p[k]))?.key ?? 'custom';
}
