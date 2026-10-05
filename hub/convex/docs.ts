import { v } from 'convex/values';
import { internalMutation, mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import schema from './schema';
import { access, assertCanAt, atLeast, fail, memberOf, requireMember, UNRESOLVED } from './lib/access';
import { visibleFolder } from './folders';

const docMeta = v.object({
  _id: v.id('docs'),
  _creationTime: v.number(),
  projectId: v.optional(v.id('projects')),
  parentId: v.optional(v.id('docs')),
  folderId: v.optional(v.id('folders')), // where its top page is filed
  title: v.string(),
  icon: v.optional(v.string()),
  updatedAt: v.number(),
  updatedBy: v.object({ name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')) }),
  excerpt: v.string(),
});

function excerpt(md: string) {
  return md.replace(/[#>*_`[\]()!-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** The docs in a project (or the workspace's own, with no project), newest edit first. */
export const list = query({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')), archived: v.optional(v.boolean()) },
  returns: v.union(v.null(), v.object({ docs: v.array(docMeta), canEdit: v.boolean() })),
  handler: async (ctx, { workspaceId, projectId, archived }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return null;
    const ac = access(ctx, me);
    const perms = await ac.perms(projectId);
    if (!atLeast(perms.docs, 'view')) return null;
    const rows = await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
      .take(1000);
    // A child page is filed wherever its top page is; one whose top page cannot be found counts as restricted.
    const byId = new Map<string, Doc<'docs'>>(rows.map((d) => [d._id, d]));
    const names = new Map<string, Doc<'members'> | null>();
    const out = [];
    for (const d of rows) {
      if (!!d.archived !== !!archived) continue;
      const place = await ac.docPlace(d, byId);
      if (!(await ac.open(place.folderId))) continue;
      const folderId = place.folderId === UNRESOLVED ? undefined : place.folderId;
      if (!names.has(d.updatedBy)) names.set(d.updatedBy, await ctx.db.get('members', d.updatedBy));
      const m = names.get(d.updatedBy);
      out.push({
        _id: d._id,
        _creationTime: d._creationTime,
        projectId: d.projectId,
        parentId: d.parentId,
        folderId,
        title: d.title,
        icon: d.icon,
        updatedAt: d.updatedAt,
        updatedBy: { name: m?.name ?? 'Someone', kind: m?.kind ?? ('human' as const) },
        excerpt: excerpt(d.markdown),
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return { docs: out, canEdit: atLeast(perms.docs, 'edit') };
  },
});

export const get = query({
  args: { docId: v.id('docs') },
  returns: v.union(v.null(), v.object({ doc: schema.doc('docs'), canEdit: v.boolean(), canComment: v.boolean() })),
  handler: async (ctx, { docId }) => {
    const doc = await ctx.db.get('docs', docId);
    if (!doc) return null;
    const me = await memberOf(ctx, doc.workspaceId);
    if (!me) return null;
    const ac = access(ctx, me);
    const p = await ac.at(await ac.docPlace(doc));
    if (!atLeast(p.docs, 'view')) return null;
    return { doc, canEdit: atLeast(p.docs, 'edit'), canComment: atLeast(p.docs, 'comment') };
  },
});

export async function createDoc(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: { projectId?: Id<'projects'>; parentId?: Id<'docs'>; folderId?: Id<'folders'>; title?: string; markdown?: string; icon?: string },
) {
  if (a.projectId) {
    const p = await ctx.db.get('projects', a.projectId);
    if (!p || p.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  }
  const ac = access(ctx, me);
  // A child page goes wherever its parent is; only a top page is filed in a folder of its own.
  let folderId = a.parentId ? undefined : a.folderId;
  if (folderId) {
    if (!a.projectId) fail('bad_request', 'Only things in a project go in its folders');
    await visibleFolder(ac, folderId, a.projectId);
  }
  if (a.parentId) {
    const parent = await ctx.db.get('docs', a.parentId);
    if (!parent || parent.workspaceId !== me.workspaceId || parent.projectId !== a.projectId) fail('bad_request', 'That parent page is elsewhere');
    folderId = (await ac.docPlace(parent)).folderId;
  }
  await assertCanAt(ctx, me, { projectId: a.projectId, folderId }, 'docs', 'edit', 'page');
  const now = Date.now();
  const id = await ctx.db.insert('docs', {
    workspaceId: me.workspaceId,
    projectId: a.projectId,
    parentId: a.parentId,
    folderId: a.parentId ? undefined : folderId,
    title: (a.title ?? '').trim().slice(0, 200) || 'Untitled',
    icon: a.icon,
    markdown: a.markdown ?? '',
    createdBy: me._id,
    updatedBy: me._id,
    updatedAt: now,
    archived: false,
  });
  await ctx.scheduler.runAfter(0, internal.docsNode.seed, { docId: id, markdown: a.markdown });
  return id;
}

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    parentId: v.optional(v.id('docs')),
    folderId: v.optional(v.id('folders')),
    title: v.optional(v.string()),
  },
  returns: v.id('docs'),
  handler: async (ctx, { workspaceId, ...a }) => {
    const me = await requireMember(ctx, workspaceId);
    return await createDoc(ctx, me, a);
  },
});

async function editable(ctx: MutationCtx, docId: Id<'docs'>) {
  const doc = await ctx.db.get('docs', docId);
  if (!doc) fail('not_found', 'No such doc');
  const me = await requireMember(ctx, doc.workspaceId);
  const ac = access(ctx, me);
  await assertCanAt(ctx, me, await ac.docPlace(doc), 'docs', 'edit', 'doc');
  return { doc, me };
}

export const update = mutation({
  args: { docId: v.id('docs'), title: v.optional(v.string()), icon: v.optional(v.union(v.string(), v.null())), archived: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { docId, title, icon, archived }) => {
    const { me } = await editable(ctx, docId);
    const patch: Partial<Doc<'docs'>> = { updatedAt: Date.now(), updatedBy: me._id };
    if (title !== undefined) patch.title = title.trim().slice(0, 200) || 'Untitled';
    if (icon !== undefined) patch.icon = icon ?? undefined;
    if (archived !== undefined) patch.archived = archived;
    await ctx.db.patch('docs', docId, patch);
    return null;
  },
});

export const saveMarkdown = internalMutation({
  args: { docId: v.id('docs'), markdown: v.string() },
  returns: v.null(),
  handler: async (ctx, { docId, markdown }) => {
    const doc = await ctx.db.get('docs', docId);
    if (doc && doc.markdown !== markdown) await ctx.db.patch('docs', docId, { markdown: markdown.slice(0, 900_000) });
    return null;
  },
});
