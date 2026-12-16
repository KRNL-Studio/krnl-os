import { defaultFilter } from 'cmdk';
import type { LucideIcon } from 'lucide-react';

/** Records of one kind shown while typing, and a project's pages (docs/design/kernel-ui-spec.md 4.5). */
export const PER_GROUP = 6;

const KEYED = /^(proj|chan):/;

/** A page of a project in the menu. `tool` marks a set-up tool (spec 4.2), listed before anyone types only where it is
 *  set up. */
export type Listed = { key: string; label: string; icon: LucideIcon; to: string; tool?: boolean };

/** A project's row, its pages and a channel have a value that is only a key (`proj:<id>`, `proj:<id>:<page>`,
 *  `chan:<id>`), so two with one name stay apart (cmdk picks a row by its value), and their words are in `keywords`.
 *  This scores those rows on their words alone: an id's letters never match a query. Every other row is scored as
 *  cmdk does by default. */
export function menuFilter(value: string, search: string, keywords?: string[]): number {
  if (KEYED.test(value)) return keywords?.length ? defaultFilter(keywords.join(' '), search) : 0;
  return defaultFilter(value, search, keywords);
}

/** The pages of one project that match `q` best, at most PER_GROUP (spec 4.5), in their own order when they tie. */
export function bestPages(name: string, pages: Listed[], q: string): Listed[] {
  return pages
    .map((t, i) => ({ t, i, score: menuFilter('proj:', q, [name, t.label]) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, PER_GROUP)
    .map((r) => r.t);
}
