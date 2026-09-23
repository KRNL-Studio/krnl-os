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
