import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import type { StatusKind } from '@/components/StatusGlyph';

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
const STATUS_GLYPH: Record<string, StatusKind> = {
  open: 'todo',
  in_progress: 'in_progress',
  in_review: 'in_review',
};

/** A word what's true? sends, such as `in_progress`, as a person reads it. */
const plain = (word: string) => {
  const spaced = word.replace(/[_-]+/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : word;
};
export const tierLabel = (tier: string) => TIER_LABEL[tier] ?? plain(tier);
export const statusLabel = (status: string) => STATUS_LABEL[status] ?? plain(status);
/** The status glyph for a stale record's state. Anything else reads as to do. */
export const statusGlyph = (status: string): StatusKind => STATUS_GLYPH[status] ?? 'todo';

const PROTECTION = {
  on: { word: 'Protected', text: 'Branch protection requires the docs check, so a merge waits until the docs agree' },
  off: { word: 'Not protected', text: 'Branch protection does not require the docs check yet. Merges can go in while a doc disagrees' },
  unknown: { word: 'Protection not checked', text: 'Not checked yet whether branch protection requires the docs check' },
} as const;

/** Whether merges wait for the docs check: a short word for the facts line and a sentence for its hint. */
export function protection(enforced: boolean | null) {
  const key = enforced === true ? 'on' : enforced === false ? 'off' : 'unknown';
  return { key, ...PROTECTION[key] } as const;
}

/** Who can set product docs up, for someone who cannot: up to three names, then how many more. */
export function managersLine(names: string[]) {
  if (!names.length) return 'An owner or admin can set them up';
  const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
  return `An owner or admin can set them up: ${names.slice(0, 3).join(', ')}${more}`;
}

/** An address what's true? takes for a new product: 2 to 60 lowercase letters, numbers and hyphens, starting with a
 *  letter or number (`SLUG` in convex/lib/provision.ts, and the length `whatsTrue.enable` allows). */
export const validAddress = (value: string) => /^[a-z0-9][a-z0-9-]{1,59}$/.test(value);

/** A `YYYY-MM-DD` day as a local date, so it never shows as the day before. */
export const dayOf = (day: string) => new Date(`${day}T00:00:00`);
/** Today as `YYYY-MM-DD`, as what's true? writes due dates. */
export const today = () => new Date().toISOString().slice(0, 10);
