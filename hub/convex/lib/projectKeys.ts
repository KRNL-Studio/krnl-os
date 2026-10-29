import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { assertOpen, fail } from './access';
import { projectKey } from './colors';

export const KEY_MAX = 5;

/** Every project in a workspace, in sidebar order. */
export function workspaceProjects(ctx: QueryCtx, workspaceId: Id<'workspaces'>) {
  return ctx.db
    .query('projects')
    .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', workspaceId))
    .take(500);
}

/** The keys projects in a workspace used to have (KOB-123). */
export function retiredKeys(ctx: QueryCtx, workspaceId: Id<'workspaces'>) {
  return ctx.db
    .query('retiredKeys')
    .withIndex('by_workspaceId_and_key', (q) => q.eq('workspaceId', workspaceId))
    .take(1000);
}

/** Whether a key names this project: its key now, or one it used to have. */
export async function hadKey(ctx: QueryCtx, project: Doc<'projects'>, key: string) {
  const upper = key.toUpperCase();
  if (project.key.toUpperCase() === upper) return true;
  const old = await ctx.db
    .query('retiredKeys')
    .withIndex('by_projectId_and_key', (q) => q.eq('projectId', project._id).eq('key', upper))
    .first();
  return old !== null;
}

/** The projects a key names: those that have it now, else the one that used to. */
export async function projectsWithKey(ctx: QueryCtx, projects: Doc<'projects'>[], key: string) {
  const upper = key.toUpperCase();
  const now = projects.filter((p) => p.key.toUpperCase() === upper);
  if (now.length || !projects.length) return now;
  const old = await ctx.db
    .query('retiredKeys')
    .withIndex('by_workspaceId_and_key', (q) => q.eq('workspaceId', projects[0].workspaceId).eq('key', upper))
    .take(10);
  return projects.filter((p) => old.some((r) => r.projectId === p._id));
}

/** `base`, or `base` with a number on the end, whichever no project in the workspace has or used to have. */
export function freeKey(projects: Doc<'projects'>[], base: string, retired: Doc<'retiredKeys'>[] = []) {
  const taken = new Set([...projects.map((p) => p.key.toUpperCase()), ...retired.map((r) => r.key)]);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const key = base.slice(0, KEY_MAX - String(n).length) + n;
    if (!taken.has(key)) return key;
  }
}

/**
 * The one way to make a project (`tests/project-gate.test.ts` fails when another file inserts one).
 * The key is the first of the name's key, then that with a number on the end, that no other project
 * in the workspace has, and the project gets its #general channel. An issue key such as KS-12 must
 * name one issue, so a key is never made without looking at the others (KOB-54: the importer did,
 * and production now has two projects keyed KS).
 */
export async function insertProject(
  ctx: MutationCtx,
  p: {
    workspaceId: Id<'workspaces'>;
    name: string;
    color: string;
    status?: Doc<'projects'>['status'];
    description?: string;
  },
) {
  await assertOpen(ctx, p.workspaceId);
  const projects = await workspaceProjects(ctx, p.workspaceId);
  const retired = await retiredKeys(ctx, p.workspaceId);
  const last = await ctx.db
    .query('projects')
    .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', p.workspaceId))
    .order('desc')
    .first();
  const id = await ctx.db.insert('projects', {
    workspaceId: p.workspaceId,
    name: p.name,
    key: freeKey(projects, projectKey(p.name), retired),
    color: p.color,
    status: p.status ?? 'active',
    ...(p.description !== undefined ? { description: p.description } : {}),
    nextIssueNumber: 1,
    order: (last?.order ?? 0) + 1,
  });
  await ctx.db.insert('channels', {
    workspaceId: p.workspaceId,
    projectId: id,
    name: 'general',
    topic: `Talk about ${p.name}`,
  });
  return (await ctx.db.get('projects', id))!;
}

/** Refuses a key another project in the workspace has, or used to have: its old issue keys still name its issues. */
export async function assertKeyFree(ctx: QueryCtx, project: Doc<'projects'>, projects: Doc<'projects'>[], key: string) {
  const projectId = project._id;
  const other = projects.find((p) => p._id !== projectId && p.key.toUpperCase() === key);
  if (other) fail('conflict', `${key} is already the key of ${other.name}. Pick another key.`);
  const old = await ctx.db
    .query('retiredKeys')
    .withIndex('by_workspaceId_and_key', (q) => q.eq('workspaceId', project.workspaceId).eq('key', key))
    .take(10);
  const had = old.map((r) => projects.find((p) => p._id === r.projectId)).find((p) => p && p._id !== projectId);
  if (had)
    fail('conflict', `${key} was the key of ${had.name}, and its old issue keys still name its issues. Pick another key.`);
}

/** Keep a project's old key as its own when the key changes, so issue keys written under it still find its issues. */
export async function retireKey(ctx: MutationCtx, project: Doc<'projects'>, next: string) {
  const old = project.key.toUpperCase();
  if (old === next) return;
  const kept = (key: string) =>
    ctx.db
      .query('retiredKeys')
      .withIndex('by_projectId_and_key', (q) => q.eq('projectId', project._id).eq('key', key))
      .first();
  // Taking back a key it used to have: that key is its own again, not retired.
  const back = await kept(next);
  if (back) await ctx.db.delete('retiredKeys', back._id);
  if (!(await kept(old))) await ctx.db.insert('retiredKeys', { workspaceId: project.workspaceId, projectId: project._id, key: old });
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
