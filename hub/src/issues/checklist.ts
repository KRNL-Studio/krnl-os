import type { Doc } from '../../shared/api';
import { checklistOf } from '../../shared/checklist';

/** How far a "Done when" list is: ticked of all its items. Undefined when the description has none. */
export function checklistProgress(issue: Pick<Doc<'issues'>, 'description' | 'ticks'>) {
  const items = checklistOf(issue.description);
  if (!items.length) return undefined;
  const ticked = new Set((issue.ticks ?? []).map((t) => t.text));
  return { done: items.filter((i) => ticked.has(i.text)).length, total: items.length };
}
