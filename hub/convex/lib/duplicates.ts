// Likely duplicates of an issue an agent files (KOB-126): open issues of the same project whose titles share most of
// their words. A boards audit filed twenty issues, some of them twice over, with nothing to stop it.
import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import type { Access } from './access';

/** Words too common to say two titles are about the same thing. */
const COMMON = new Set(
  'the and for with from that this into when not are its was has have but all can does any one should would could add make use'.split(
    ' ',
  ),
);

/** A title's telling words: lower case, without punctuation, common words or a plural "s". Numbers count, however
 *  short: "Step 3" and "Step 4" are different issues. */
export function wordsOf(title: string) {
  const words = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => (w.length > 2 || /^\p{N}+$/u.test(w)) && !COMMON.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
  return new Set(words);
}

/** How alike two titles are, from 0 to 1: the words they share, of all the words either has. */
export function likeness(a: Set<string>, b: Set<string>) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const all = a.size + b.size - shared;
  // One shared word is not enough to call two issues the same, unless it is all either title says.
  if (!all || (shared < 2 && !(shared === 1 && all === 1))) return 0;
  return shared / all;
}

/** Titles this alike are reported as likely duplicates. */
export const LIKELY = 0.6;
const OPEN = ['triage', 'backlog', 'todo', 'in_progress', 'in_review'] as const;
/** The most open issues of a project read for the check. */
const READ_MAX = 2000;

export type Candidate = { id: Id<'issues'>; key: string; title: string; words: Set<string> };

/** A project's open issues the agent can see, ready to compare titles with. */
export async function openTitles(ctx: QueryCtx, ac: Access, project: Doc<'projects'>): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let read = 0;
  for (const status of OPEN) {
    for await (const issue of ctx.db
      .query('issues')
      .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', project._id).eq('status', status))) {
      if (++read > READ_MAX) return out;
      if (await ac.can(issue, 'issues', 'view'))
        out.push({
          id: issue._id,
          key: `${project.key}-${issue.number}`,
          title: issue.title,
          words: wordsOf(issue.title),
        });
    }
  }
  return out;
}

/** The likeliest duplicates of `title` among `candidates`, most alike first, at most three. */
export function duplicatesOf(title: string, candidates: Candidate[], skip?: Id<'issues'>) {
  const words = wordsOf(title);
  return candidates
    .filter((c) => c.id !== skip)
    .map((c) => ({ c, score: likeness(words, c.words) }))
    .filter((x) => x.score >= LIKELY)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((x) => x.c);
}
