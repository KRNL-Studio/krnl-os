import { v } from 'convex/values';
import { query } from './_generated/server';
import { databaseFor } from './databases';
import { fail, requireMember } from './lib/access';
import { computeRows } from './lib/databaseComputed';
import { databaseView } from '../server/engine/runtime';
import { parseFormula, formulaDependencies } from '../shared/databaseFormula';
import { displayValue } from '../shared/databases';

export const preview = query({
  args: {
    databaseId: v.id('databases'),
    propertyId: v.string(),
    name: v.string(),
    expression: v.string(),
    resultType: v.union(v.literal('number'), v.literal('text'), v.literal('date'), v.literal('checkbox')),
  },
  returns: v.any(),
  handler: async (ctx, a) => {
    const db = await ctx.db.get('databases', a.databaseId);
    if (!db) fail('not_found', 'No such database');
    const me = await requireMember(ctx, db.workspaceId);
    const database = await databaseFor(ctx, me, a.databaseId);
    try {
      formulaDependencies(parseFormula(a.expression));
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Invalid formula', rows: [] };
    }
    const original = database.properties.find((p) => p.id === a.propertyId);
    const property = {
      id: a.propertyId,
      name: a.name,
      type: 'formula' as const,
      settings: { formula: { ...original?.settings?.formula, expression: a.expression, resultType: a.resultType } },
    };
    const properties = [...database.properties.filter((p) => p.id !== a.propertyId), property];
    const page = await databaseView(database._id, database.properties, { limit: 5 });
    const rows = await computeRows(ctx, me, { ...database, properties }, page.rows);
    const title = database.properties.find((p) => p.type === 'title')!;
    return {
      rows: rows.map((row) => ({
        id: row._id,
        title: displayValue(row.values[title.id]),
        value: row.values[a.propertyId],
        error: row.computedErrors?.[a.propertyId],
      })),
    };
  },
});
