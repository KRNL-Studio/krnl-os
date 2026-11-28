/** Labels as the server keeps them (`cleanLabels` in convex/issues.ts): trimmed, lower case, each once.
 *  The page shows a change before the server answers, so it has to show what the server will keep:
 *  a label typed again, or in other capitals, would otherwise show twice until the answer came. */
export const normaliseLabels = (labels: readonly string[]) => [
  ...new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean)),
];

/** The labels after adding a typed one, or null when that changes nothing (blank, or already there). */
export function withLabel(labels: readonly string[], typed: string): string[] | null {
  const next = normaliseLabels([...labels, typed]);
  return next.length === normaliseLabels(labels).length ? null : next;
}

/** What leaving the title field saves: the trimmed title, or null when there is nothing to save.
 *  An issue needs a title, so a field left blank goes back to the saved one rather than staying empty. */
export function titleToSave(draft: string, saved: string): string | null {
  const next = draft.trim();
  return next && next !== saved ? next : null;
}
