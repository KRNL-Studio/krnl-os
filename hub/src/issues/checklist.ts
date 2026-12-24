import type { Doc } from '../../shared/api';
import { checklistOf } from '../../shared/checklist';

type Progress = { done: number; total: number };

/**
 * How far a "Done when" list is: ticked of all its items. Undefined when there is none. A row of a list comes with it
 * worked out. A core from before that sends the description instead.
 */
export function checklistProgress(
  issue: Pick<Doc<'issues'>, 'description' | 'ticks'> & { checklist?: Progress },
): Progress | undefined {
  if (issue.checklist) return issue.checklist;
  const items = checklistOf(issue.description);
  if (!items.length) return undefined;
  const ticked = new Set((issue.ticks ?? []).map((t) => t.text));
  return { done: items.filter((i) => ticked.has(i.text)).length, total: items.length };
}
