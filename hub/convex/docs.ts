import { v } from 'convex/values';
import { action, mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import schema from './schema';
import { access, assertCanAt, atLeast, currentMembers, fail, foldersOf, memberOf, requireMember, UNRESOLVED, type Place } from './lib/access';
import { ICON_MAX } from '../shared/databases';
import { directoryOf } from './lib/directory';
import { readsOnOwn } from './lib/docMentions';
import { takeVisible } from './lib/scan';
import { visibleFolder } from './folders';
import { revisionContent } from './lib/revisions';
import { withoutDerivedLinkProps } from './lib/document';
import { projectDocSuccessor } from './knowledge';

// Storage may omit derived Markdown; the public revision API still guarantees it.
const revisionSnapshot = v.object({ ...schema.doc('docRevisions').fields, markdown: v.string() });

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
  createdBy: v.id('members'), // so the archive offers Delete forever to whoever may (deleteForever.ts)
  excerpt: v.string(),
});

function excerpt(md: string) {
  return md
    .replace(/[#>*_`[\]()!-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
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
    // The newest 1000 pages in the project I can open: a page is listed as soon as it is made, however many
    // older ones exist. Row and template pages, the other archive state and closed folders do not use up the 1000.
    const pages = ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
      .order('desc')
      .filter((q) => q.and(q.eq(q.field('databaseRowId'), undefined), q.eq(q.field('databaseTemplateId'), undefined), q.eq(q.field('archived'), !!archived)));
    // A child page is filed wherever its top page is; one whose top page cannot be found counts as restricted.
    const byId = new Map<string, Doc<'docs'>>();
    const placed = new Map<string, Place['folderId']>();
    const { rows } = await takeVisible(pages, 1000, async (d) => {
      byId.set(d._id, d);
      const place = await ac.listPlace(d, byId);
      placed.set(d._id, place.folderId);
      return await ac.open(place.folderId);
    });
    const names = new Map<string, Doc<'members'> | null>();
    const out = [];
    for (const d of rows) {
      const place = placed.get(d._id);
      const folderId = place === UNRESOLVED ? undefined : place;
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
        createdBy: d.createdBy,
        excerpt: excerpt(d.markdown),
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return { docs: out, canEdit: atLeast(perms.docs, 'edit') };
  },
});

/** Who can be named with @ in a page (KOB-60): the people and agents who could read it on their own,
 *  of those the caller may see (a guest sees only the ones in their projects). Only someone who can
 *  edit the page is answered. */
export const mentionable = query({
  args: { docId: v.id('docs') },
  returns: v.array(
    v.object({ id: v.id('members'), name: v.string(), kind: v.union(v.literal('human'), v.literal('agent')), avatarUrl: v.optional(v.string()) }),
  ),
  handler: async (ctx, { docId }) => {
    const doc = await ctx.db.get('docs', docId);
    const me = doc ? await memberOf(ctx, doc.workspaceId) : null;
    if (!doc || !me) return [];
    const ac = access(ctx, me);
    const place = await ac.listPlace(doc);
    if (!atLeast((await ac.at(place)).docs, 'edit')) return [];
    const sees = await directoryOf(ctx, me);
    const folders = await foldersOf(ctx, doc.workspaceId);
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      // Members who could not read the page are passed over without using up the 500.
      const { rows } = await takeVisible(
        currentMembers(ctx, doc.workspaceId, kind),
        500,
        async (m) => (!sees || (await sees(m))) && (await readsOnOwn(ctx, folders, m, place)),
      );
      for (const m of rows) {
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        out.push({ id: m._id, name: m.name, kind, avatarUrl: user?.avatarUrl });
      }
    }
    return out;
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
    // Linked database names are per reader and never stored, but a page written before that may hold them.
    const stored = doc.blocks ? { ...doc, blocks: withoutDerivedLinkProps(doc.blocks as unknown[]) } : doc;
    return { doc: await projectDocSuccessor(ctx, me, stored, ac), canEdit: atLeast(p.docs, 'edit'), canComment: atLeast(p.docs, 'comment') };
  },
});

export async function createDoc(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: {
    projectId?: Id<'projects'>;
    parentId?: Id<'docs'>;
    folderId?: Id<'folders'>;
    title?: string;
    markdown?: string;
    icon?: string;
  },
  options: { seed?: boolean } = {},
) {
  if (a.projectId) {
    const p = await ctx.db.get('projects', a.projectId);
    if (!p || p.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  }
  const ac = access(ctx, me);
  // A child page goes wherever its parent is; only a top page is filed in a folder of its own.
  let folderId = a.parentId ? undefined : a.folderId, parentRoot: string | undefined;
  if (folderId) {
    if (!a.projectId) fail('bad_request', 'Only things in a project go in its folders');
    await visibleFolder(ac, folderId, a.projectId);
  }
  if (a.parentId) {
    const parent = await ctx.db.get('docs', a.parentId);
    if (!parent || parent.archived || parent.workspaceId !== me.workspaceId || parent.projectId !== a.projectId)
      fail('bad_request', 'That parent page is elsewhere or archived');
    // A database row or template page holds its own content; its child pages would outlive it.
    if (parent.databaseRowId || parent.databaseTemplateId) fail('bad_request', 'A database page cannot have child pages');
    const seen = new Set<string>();
    let ancestor: Doc<'docs'> | null = parent;
    for (let depth = 1; ancestor; depth++) {
      if (depth >= 32 || seen.has(ancestor._id)) fail('bad_request', 'Document nesting limit or ancestor cycle');
      if (ancestor.archived || ancestor.workspaceId !== me.workspaceId || ancestor.projectId !== a.projectId)
        fail('bad_request', 'Invalid document ancestor');
      seen.add(ancestor._id);
      if (!ancestor.parentId) break;
      ancestor = await ctx.db.get('docs', ancestor.parentId);
      if (!ancestor) fail('bad_request', 'Missing document ancestor');
    }
    ({ folderId, _id: parentRoot } = await ac.docPlace(parent));
  }
  await assertCanAt(ctx, me, { projectId: a.projectId, folderId, _id: parentRoot }, 'docs', 'edit', 'page');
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
  if (options.seed !== false)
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

const MAX_ARCHIVED_SUBPAGES = 1000;

/**
 * Subpages go with their page. Archiving a page archives every subpage still open under it, marked
 * as archived with that page; restoring the page restores exactly those. Restoring one of those
 * subpages on its own brings back the subpages archived along with it. A subpage archived on its
 * own before stays archived, with its own subpages.
 */
async function archiveSubpages(ctx: MutationCtx, root: Doc<'docs'>, archived: boolean) {
  const queue: Id<'docs'>[] = [root._id];
  const seen = new Set<string>([root._id]);
  const changed: Id<'docs'>[] = [];
  while (queue.length) {
    // Subpages left as they are (archived on their own, or already open) do not use up the limit.
    const { rows: children } = await takeVisible(
      ctx.db.query('docs').withIndex('by_parentId', (q) => q.eq('parentId', queue.shift())),
      MAX_ARCHIVED_SUBPAGES + 1,
      (child) => {
        if (seen.has(child._id) || child.workspaceId !== root.workspaceId) return false;
        seen.add(child._id);
        const along = child.archivedWith === root._id || (!!root.archivedWith && child.archivedWith === root.archivedWith);
        return archived ? !child.archived : along;
      },
    );
    for (const child of children) {
      if (changed.push(child._id) > MAX_ARCHIVED_SUBPAGES)
        fail('bad_request', `A page with more than ${MAX_ARCHIVED_SUBPAGES} subpages cannot be archived at once`);
      queue.push(child._id);
    }
  }
  for (const id of changed)
    await ctx.db.patch('docs', id, archived ? { archived: true, archivedWith: root._id } : { archived: false, archivedWith: undefined });
}

export const update = mutation({
  args: {
    docId: v.id('docs'),
    title: v.optional(v.string()),
    icon: v.optional(v.union(v.string(), v.null())),
    archived: v.optional(v.boolean()),
    font: v.optional(v.union(v.literal('default'), v.literal('sans'), v.literal('serif'))),
  },
  returns: v.null(),
  handler: async (ctx, { docId, ...change }) => {
    const doc = await ctx.db.get('docs', docId);
    if (!doc) fail('not_found', 'No such doc');
    await updateDoc(ctx, await requireMember(ctx, doc.workspaceId), doc, change);
    return null;
  },
});

/** Rename a page, set its icon or font, or archive or restore it with its subpages, as the app and the agent API
 *  both do it: with edit access to docs where it is. A database row's page renames and archives its row. */
export async function updateDoc(
  ctx: MutationCtx,
  me: Doc<'members'>,
  doc: Doc<'docs'>,
  { title, icon, archived, font }: { title?: string; icon?: string | null; archived?: boolean; font?: 'default' | 'sans' | 'serif' },
) {
  const docId = doc._id;
  await assertCanAt(ctx, me, await access(ctx, me).docPlace(doc), 'docs', 'edit', 'doc');
  if (doc.databaseTemplateId && (title !== undefined || archived !== undefined)) fail('bad_request', 'Use template settings');
  if (doc.databaseRowId && (title !== undefined || archived !== undefined)) {
    const { databaseFor, updateFor } = await import('./databases');
    const row = await ctx.db.get('databaseRows', doc.databaseRowId);
    if (!row) fail('not_found', 'No such row');
    const database = await databaseFor(ctx, me, row.databaseId, 'edit');
    const property = database.properties.find((p) => p.type === 'title')!;
    await updateFor(ctx, me, database, row._id, title !== undefined ? { [property.id]: title.trim().slice(0, 2000) || 'Untitled' } : {}, crypto.randomUUID(), undefined, archived);
    title = undefined;
    archived = undefined;
  }
  const patch: Partial<Doc<'docs'>> = { updatedAt: Date.now(), updatedBy: me._id };
  if (title !== undefined) {
    patch.title = title.trim().slice(0, 200) || 'Untitled';
    // A rename is not an edit of the reviewed content: approval stands. The import baseline still
    // ends, so a source can no longer replace a page whose title a person has changed.
    if (patch.title !== doc.title) {
      patch.sourceRevision = undefined;
      patch.sourceBaseVersion = undefined;
    }
  }
  if (icon != null && icon.length > ICON_MAX) fail('bad_request', `An icon is at most ${ICON_MAX} characters`);
  if (icon !== undefined) patch.icon = icon ?? undefined;
  if (archived !== undefined) patch.archived = archived;
  if (archived !== undefined && archived !== doc.archived) {
    await archiveSubpages(ctx, doc, archived);
    if (!archived) {
      patch.archivedWith = undefined;
      // A subpage restored while its page stays archived moves to the top, where its page was filed.
      const parent = doc.parentId ? await ctx.db.get('docs', doc.parentId) : null;
      if (doc.parentId && (!parent || parent.archived)) {
        const place = parent ? await access(ctx, me).docPlace(parent) : null;
        patch.parentId = undefined;
        patch.folderId = place && place.folderId !== UNRESOLVED ? place.folderId : undefined;
      }
    }
  }
  // Presentation only: no revision, and review status stands.
  if (font !== undefined) patch.font = font === 'default' ? undefined : font;
  if ((patch.title !== undefined && patch.title !== doc.title) || (icon !== undefined && patch.icon !== doc.icon)) {
    patch.metadataVersion = (doc.metadataVersion ?? 0) + 1;
  }
  await ctx.db.patch('docs', docId, patch);
}

export const revisions = query({
  args: { docId: v.id('docs') },
  returns: v.array(revisionSnapshot),
  handler: async (ctx, { docId }) => {
    const { documentAccess } = await import('./prosemirror');
    await documentAccess(ctx, docId);
    const rows = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .order('desc')
      .take(100);
    return rows.map(revisionContent);
  },
});
export const revision = query({
  args: { docId: v.id('docs'), revision: v.number() },
  returns: v.union(v.null(), revisionSnapshot),
  handler: async (ctx, { docId, revision }) => {
    const { documentAccess } = await import('./prosemirror');
    await documentAccess(ctx, docId);
    const snapshot = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId).eq('revision', revision))
      .unique();
    return snapshot ? revisionContent(snapshot) : null;
  },
});
const documentResult = v.object({
  revision: v.number(),
  baseVersion: v.number(),
  markdown: v.string(),
  blocks: v.array(v.any()),
});
export const write = action({
  args: {
    docId: v.id('docs'),
    markdown: v.optional(v.string()),
    blocks: v.optional(v.array(v.any())),
    mode: v.optional(v.union(v.literal('replace'), v.literal('append'))),
    expectedRevision: v.optional(v.number()),
    baseVersion: v.optional(v.number()),
    reason: v.optional(v.string()),
  },
  returns: documentResult,
  handler: async (ctx, a): Promise<{ revision: number; baseVersion: number; markdown: string; blocks: unknown[] }> => {
    return await ctx.runAction(internal.docsNode.writeDocument, { ...a, reason: a.reason ?? 'human write' });
  },
});
export const restore = action({
  args: {
    docId: v.id('docs'),
    revision: v.number(),
    expectedRevision: v.optional(v.number()),
    baseVersion: v.optional(v.number()),
  },
  returns: documentResult,
  handler: async (ctx, a): Promise<{ revision: number; baseVersion: number; markdown: string; blocks: unknown[] }> => {
    const { api } = await import('./_generated/api');
    const snapshot = await ctx.runQuery(api.docs.revision, { docId: a.docId, revision: a.revision });
    if (!snapshot) fail('not_found', 'No such revision');
    return await ctx.runAction(internal.docsNode.writeDocument, {
      docId: a.docId,
      ...(snapshot.blocks ? { blocks: snapshot.blocks } : { markdown: snapshot.markdown }),
      expectedRevision: a.expectedRevision,
      baseVersion: a.baseVersion,
      reason: `restore revision ${a.revision}`,
      kind: 'restore',
      restoredFrom: a.revision,
    });
  },
});

/** Keep the restore guard in step when a database or template renames its page. */
export async function patchDocTitle(
  ctx: MutationCtx, id: Id<'docs'>, patch: Partial<Pick<Doc<'docs'>, 'title' | 'archived'>>,
) {
  const doc = patch.title === undefined ? null : await ctx.db.get('docs', id);
  const metadataVersion = doc && doc.title !== patch.title ? (doc.metadataVersion ?? 0) + 1 : undefined;
  await ctx.db.patch('docs', id, { ...patch, ...(metadataVersion === undefined ? {} : { metadataVersion }) });
}
