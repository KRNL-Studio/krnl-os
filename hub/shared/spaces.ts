/* What KRNL Cloud answers at /api/spaces on every workspace's address (krnl-cloud ais/app.rs, docs/spaces.md).
   On one core with several workspaces the same comes from `spaces:list`. */
import type { SpaceKind } from './api';

/** Whether a space can be asked now, and if not, why. */
export type SpaceState = 'ready' | 'asleep' | 'slow' | 'suspended' | 'update' | 'off' | 'gone';

/** What was in someone's Inbox as the space went to sleep. */
export type SpaceCount = { unread: number; waiting: number; /** Seconds since the epoch. */ at: number };

export type CloudSpace = {
  id: string;
  name: string;
  kind: SpaceKind;
  role: 'owner' | 'admin' | 'member' | 'guest';
  address: string;
  state: SpaceState;
  /** The one whose address was asked. */
  here: boolean;
  /** Only for one that sleeps. */
  count: SpaceCount | null;
};

/** How many calls `POST /api/spaces/<id>/rpc` takes at once. */
export const CALLS_AT_ONCE = 8;
/** Stands for the other space's own workspace id in an argument, which only its core knows. */
export const THAT_SPACE = '$space';
/** Stands for its row of the AI named in `about`. */
export const THAT_AI = '$ai';

export type SpaceAnswer =
  | { state: 'ready'; results: unknown[]; /** Why the person's own AIs stay out, if they do. */ closed: string | null }
  /** `sent`: it may have been asked, so a change may have been made. */
  | { state: Exclude<SpaceState, 'ready'>; sent: boolean };

/** One of the person's AIs that works in all their spaces. The times are seconds since the epoch. */
export type CloudAi = {
  id: string;
  name: string;
  clientId: string;
  verifiedAs: string | null;
  host: string | null;
  scope: 'read' | 'write';
  createdAt: number;
  usedAt: number | null;
  /** The spaces the person keeps it out of. */
  off: string[];
  ended: boolean;
};
export type CloudAis = {
  /** Where an app connects. */
  address: string;
  /** The account's own page, where "Use it in all my spaces" is agreed to for a connection of the open space. */
  widen: string;
  /** The space whose address was asked. */
  here: string;
  /** Those that work, then those that have ended, each newest first. */
  ais: CloudAi[];
};
export type CloudAiChange =
  | { action: 'switch'; ai: string; space: string; on: boolean }
  | { action: 'end'; ai: string };
