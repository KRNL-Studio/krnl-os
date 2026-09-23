import { ProsemirrorSync } from '@convex-dev/prosemirror-sync';
import { components, internal } from './_generated/api';
import type { DataModel } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server';
import { atLeast, fail, memberOf, permsFor } from './lib/access';

export const prosemirrorSync = new ProsemirrorSync<string>(components.prosemirrorSync);

async function access(ctx: QueryCtx, id: string) {
  const docId = ctx.db.normalizeId('docs', id);
  const doc = docId ? await ctx.db.get('docs', docId) : null;
  if (!doc || doc.archived) fail('not_found', 'No such doc');
  const me = await memberOf(ctx, doc.workspaceId);
  if (!me) fail('forbidden', 'You are not in this workspace');
  return { doc, me, perms: await permsFor(ctx, me, doc.projectId) };
}

/* The editor's sync endpoints. Reading needs view access to docs in the doc's
   room; every step and snapshot needs edit. */
export const { getSnapshot, submitSnapshot, latestVersion, getSteps, submitSteps } = prosemirrorSync.syncApi<DataModel>({
  checkRead: async (ctx, id) => {
    const { perms } = await access(ctx, id);
    if (!atLeast(perms.docs, 'view')) fail('forbidden', 'You cannot read this doc');
  },
  checkWrite: async (ctx, id) => {
    const { perms } = await access(ctx, id);
    if (!atLeast(perms.docs, 'edit')) fail('forbidden', 'You cannot edit this doc');
  },
  onSnapshot: async (ctx, id) => {
    const { doc, me } = await access(ctx, id);
    await ctx.db.patch('docs', doc._id, { updatedAt: Date.now(), updatedBy: me._id });
    // Markdown for search and agents, converted where BlockNote can run.
    await ctx.scheduler.runAfter(0, internal.docsNode.refreshMarkdown, { docId: doc._id });
  },
});
