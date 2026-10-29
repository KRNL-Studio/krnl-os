import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';

/** What `whatsTrue.overview` returns: the linked product, its health by tier, open stale records and docs due. */
export type Overview = FunctionReturnType<typeof api.whatsTrue.overview>;
export type StaleRecord = Overview['stale'][number];
export type DueDoc = Overview['due'][number];
/** A what's true? workspace the person owns, as `whatsTrue.products` lists it for Enable docs. */
export type Workspace = FunctionReturnType<typeof api.whatsTrue.products>['workspaces'][number];

const TIER_LABEL: Record<string, string> = {
  legal: 'Legal',
  support: 'Support',
  changelog: 'Changelog',
  internal: 'Internal',
};
const STATUS_LABEL: Record<string, string> = { open: 'Open', in_progress: 'Being fixed', in_review: 'Fix in review' };
const STATUS_TONE: Record<string, 'todo' | 'progress' | 'review'> = {
  open: 'todo',
  in_progress: 'progress',
  in_review: 'review',
};

/** A word what's true? sends, such as `in_progress`, as a person reads it. */
const plain = (word: string) => {
  const spaced = word.replace(/[_-]+/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : word;
};
export const tierLabel = (tier: string) => TIER_LABEL[tier] ?? plain(tier);
export const statusLabel = (status: string) => STATUS_LABEL[status] ?? plain(status);
export const statusTone = (status: string) => STATUS_TONE[status] ?? 'neutral';

/** An address what's true? takes for a new product: 2 to 60 lowercase letters, numbers and hyphens, starting with a
 *  letter or number (`SLUG` in convex/lib/provision.ts, and the length `whatsTrue.enable` allows). */
export const validAddress = (value: string) => /^[a-z0-9][a-z0-9-]{1,59}$/.test(value);

/** A `YYYY-MM-DD` day as a local date, so it never shows as the day before. */
export const dayOf = (day: string) => new Date(`${day}T00:00:00`);
/** Today as `YYYY-MM-DD`, as what's true? writes due dates. */
export const today = () => new Date().toISOString().slice(0, 10);
