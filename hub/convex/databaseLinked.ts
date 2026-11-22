import { v } from 'convex/values';
import { query, internalMutation, type MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { access, atLeast, memberOf, fail } from './lib/access';
import { documentAccess, documentCaller } from './prosemirror';
import { visibleView, queryFor, viewsOf } from './databases';
import { takeVisible } from './lib/scan';
import { assertComputedVisible, computedReferences, prepareLocalComputed } from './lib/databaseComputed';
import { cleanConfig, validateConfig } from './lib/databaseValues';
import { blocksToMarkdown, type Block } from './lib/blocknote';
import { withCurrentNames } from './lib/docMentions';
import { requestForView } from '../shared/databaseViewRequest';
import { projectDatabase, visibleRelationQuery } from './lib/databaseRelations';
import type { ViewConfig } from '../shared/databases';

export const picker = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.any(),
  handler: async (ctx, { workspaceId }): Promise<{ database: Doc<'databases'>; views: Doc<'databaseViews'>[] }[]> => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const ac = access(ctx, me);
    const { rows: databases } = await takeVisible(
      ctx.db.query('databases').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)),
      1000,
      async (database) => !database.archived && (await ac.can(database, 'docs', 'view')),
    );
    const results = [];
    for (const database of databases) {
      const { database: shown, hidden } = await projectDatabase(ctx, me, database);
      results.push({ database: shown, views: (await viewsOf(ctx, database._id)).filter((view) => visibleView(view, me)).map((view) => ({ ...view, config: visibleRelationQuery(view.config, hidden) })) });
    }
    return results;
  },
});
export const open = query({
  args: { docId: v.id('docs'), databaseId: v.id('databases'), viewId: v.id('databaseViews'), config: v.any() },
  returns: v.any(),
  handler: async (ctx, a): Promise<any> => {
    const { me, doc } = await documentAccess(ctx, a.docId);
    const database = await ctx.db.get('databases', a.databaseId);
    if (
      !database ||
      database.archived ||
      database.workspaceId !== doc.workspaceId ||
      !(await access(ctx, me).can(database, 'docs', 'view'))
    )
      return { status: 'no_access' };
    const view = await ctx.db.get('databaseViews', a.viewId);
    if (!view || view.databaseId !== database._id) return { status: 'missing_view' };
    if (!visibleView(view, me)) return { status: 'no_access' };
    const { database: shown, hidden } = await projectDatabase(ctx, me, database);
    // A requested computed filter or sort still goes through its existing refusal.
    const hiddenRelations = new Set(database.properties.filter((p) => p.type === 'relation' && hidden.has(p.id)).map((p) => p.id));
    let config: ViewConfig;
    try {
      config = visibleRelationQuery(cleanConfig(database.properties, a.config as ViewConfig), hiddenRelations);
      validateConfig(database.properties, config);
    } catch {
      return { status: 'invalid_config' };
    }
    const request = requestForView(database.properties, view.type, config, new Date().toISOString().slice(0, 10));
    const ids = computedReferences(database.properties, request);
    await assertComputedVisible(ctx, me, database, ids, false);
    const initial = ids.every((id) => database.storedComputed?.includes(id))
      ? await queryFor(ctx, me, database._id, request)
      : undefined;
    const perms = await access(ctx, me).at(database);
    return {
      status: 'ready',
      database: shown,
      memberId: me._id,
      views: [{ ...view, config }],
      request,
      initial,
      canEdit: atLeast(perms.docs, 'edit'),
      canComment: atLeast(perms.docs, 'comment'),
    };
  },
});

export async function checkLinkedBlocks(
  ctx: MutationCtx,
  me: Doc<'members'>,
  blocks: unknown[],
  previous: unknown[] = [],
) {
  const refs = (items: unknown[]): Block[] =>
    items.flatMap((item) => {
      const block = item as Block;
      return [...(block.type === 'databaseView' ? [block] : []), ...refs(block.children ?? [])];
    });
  const old = refs(previous);
  for (const block of refs(blocks)) {
    const props = block.props ?? {};
    // The unconfigured placeholder (no database, no view, no settings) is a valid, empty block:
    // rejecting it would block every save of the page (DOC-7). Partial references are still checked.
    if (!props.databaseId && !props.viewId && (props.config ?? '{}') === '{}') continue;
    // Someone who lost source access can still retain the reference while editing the doc.
    if (
      old.some(
        (b) =>
          b.id === block.id &&
          b.props?.databaseId === props.databaseId &&
          b.props?.viewId === props.viewId &&
          b.props?.config === props.config,
      )
    )
      continue;
    const id = ctx.db.normalizeId('databases', String(props.databaseId));
    const database = id ? await ctx.db.get('databases', id) : null;
    if (
      !database ||
      database.archived ||
      database.workspaceId !== me.workspaceId ||
      !(await access(ctx, me).can(database, 'docs', 'view'))
    )
      fail('forbidden', 'You cannot link this database');
    const viewId = ctx.db.normalizeId('databaseViews', String(props.viewId));
    const view = viewId ? await ctx.db.get('databaseViews', viewId) : null;
    if (!view || view.databaseId !== database._id || !visibleView(view, me)) fail('not_found', 'No such view');
    let config: ViewConfig;
    try {
      // Settings that are not text parse as '' and are refused like any other bad JSON.
      config = JSON.parse(typeof props.config === 'string' ? props.config : props.config === undefined ? '{}' : '');
    } catch {
      fail('bad_request', 'Invalid linked view settings');
    }
    validateConfig(database.properties, config);
    await prepareLocalComputed(ctx, me, database, config);
  }
}

export const describe = internalMutation({
  args: { docId: v.id('docs'), ...documentCaller, blocks: v.array(v.any()) },
  returns: v.any(),
  handler: async (ctx, a): Promise<{ blocks: Block[]; markdown: string }> => {
    const { me } = await documentAccess(ctx, a.docId, false, a.tokenHash, a.agent, a.mcpTokenHash, false, a.grantTokenHash);
    const map = async (items: Block[]): Promise<Block[]> => {
      const results: Block[] = [];
      for (const block of items) {
        if (block.type !== 'databaseView') {
          results.push({ ...block, ...(block.children ? { children: await map(block.children) } : {}) });
          continue;
        }
        const props = block.props ?? {};
        const id = ctx.db.normalizeId('databases', String(props.databaseId));
        const database = id ? await ctx.db.get('databases', id) : null;
        const allowed =
          database &&
          !database.archived &&
          database.workspaceId === me.workspaceId &&
          (await access(ctx, me).can(database, 'docs', 'view'));
        const viewId = ctx.db.normalizeId('databaseViews', String(props.viewId));
        const view = allowed && viewId ? await ctx.db.get('databaseViews', viewId) : null;
        results.push({
          ...block,
          props: {
            ...props,
            databaseName: allowed ? database.name : 'No access',
            viewName: view && visibleView(view, me) && view.databaseId === database?._id ? view.name : '',
            url: allowed
              ? `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}/databases/${database._id}`
              : '',
          },
        });
      }
      return results;
    };
    // Mentions name people as they are called now (KOB-60), as the page does.
    const blocks = await withCurrentNames(ctx, me, await map(a.blocks));
    return { blocks, markdown: blocksToMarkdown(blocks) };
  },
});
