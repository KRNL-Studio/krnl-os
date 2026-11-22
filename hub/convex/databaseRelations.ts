import { v } from 'convex/values';
import { query } from './_generated/server';
import { databaseFor } from './databases';
import { databaseView } from '../server/engine/runtime';
import { displayValue } from '../shared/databases';
import { requireMember, fail, access } from './lib/access';
import { relationProperties, restrictedRelations } from './lib/databaseRelations';

export const targets = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    const me = await requireMember(ctx, db.workspaceId);
    await databaseFor(ctx, me, a.databaseId);
    const candidates = await ctx.db
      .query('databases')
      .withIndex('by_workspaceId', (q) => q.eq('workspaceId', me.workspaceId))
      .take(1000);
    const out = [];
    for (const target of candidates)
      if (!target.archived && (await access(ctx, me).can(target, 'docs', 'view')))
        out.push({ id: target._id, name: target.name, properties: relationProperties(target.properties, await restrictedRelations(ctx, me, target.properties)) });
    return out;
  },
});
export const pick = query({
  args: { databaseId: v.id('databases'), search: v.optional(v.string()), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    const me = await requireMember(ctx, db.workspaceId);
    const database = await databaseFor(ctx, me, a.databaseId);
    const result = await databaseView(a.databaseId, database.properties, {
      search: a.search,
      cursor: a.cursor,
      limit: 50,
    });
    const title = database.properties.find((p) => p.type === 'title')!;
    return {
      rows: result.rows.map((r) => ({ id: r._id, title: displayValue(r.values[title.id]) || 'Untitled' })),
      cursor: result.cursor,
    };
  },
});
