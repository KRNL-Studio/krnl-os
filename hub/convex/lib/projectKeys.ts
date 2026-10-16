import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { fail } from './access';

export const KEY_MAX = 5;

/** Every project in a workspace, in sidebar order. */
export function workspaceProjects(ctx: QueryCtx, workspaceId: Id<'workspaces'>) {
  return ctx.db
    .query('projects')
    .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspaceId))
    .take(500);
}

/** `base`, or `base` with a number on the end, whichever no other project in the workspace uses. */
export function freeKey(projects: Doc<'projects'>[], base: string) {
  const taken = new Set(projects.map((p) => p.key.toUpperCase()));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const key = base.slice(0, KEY_MAX - String(n).length) + n;
    if (!taken.has(key)) return key;
  }
}

/** Refuses a key another project in the workspace already has. */
export function assertKeyFree(projects: Doc<'projects'>[], key: string, projectId: Id<'projects'>) {
  const other = projects.find((p) => p._id !== projectId && p.key.toUpperCase() === key);
  if (other) fail('conflict', `${key} is already the key of ${other.name}. Pick another key.`);
}

/**
 * The one project a name or key names. Keys were not always unique, so a key two projects share
 * is refused, naming both, rather than read as whichever comes first.
 */
export function projectNamed(projects: Doc<'projects'>[], ref: string) {
  const lower = ref.trim().toLowerCase();
  const byName = projects.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  const byKey = projects.filter((p) => p.key.toLowerCase() === lower);
  const found = byName.length ? byName : byKey;
  if (found.length > 1) {
    const what = byName.length ? `"${ref}" is the name` : `${ref.toUpperCase()} is the key`;
    fail('conflict', `${what} of more than one project: ${found.map((p) => p.name).join(', ')}. Use the project's id.`);
  }
  return found[0];
}

/** The project whose name or key is nearest to a mistyped one, if any is close enough to suggest. */
export function closestProject(projects: Doc<'projects'>[], ref: string) {
  const lower = ref.trim().toLowerCase();
  let best: { project: Doc<'projects'>; distance: number } | undefined;
  for (const project of projects) {
    for (const candidate of [project.name.toLowerCase(), project.key.toLowerCase()]) {
      const distance = editDistance(lower, candidate);
      if (distance <= Math.max(1, Math.floor(candidate.length / 3)) && (!best || distance < best.distance))
        best = { project, distance };
    }
  }
  return best?.project;
}

function editDistance(a: string, b: string) {
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two neighbouring letters swapped count as one slip.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        next[j] = Math.min(next[j], before[j - 2] + 1);
    }
    before = row;
    row = next;
  }
  return row[b.length];
}
