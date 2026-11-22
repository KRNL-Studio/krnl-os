import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { access, fail, liveProject } from './access';
import { assertComputedVisible, computedRelations, refreshComputed, syncStoredComputed, validateComputed } from './databaseComputed';
import { cleanConfig, validateProperties } from './databaseValues';
import { databaseRowsFor, readDatabaseForAccess, readDatabaseRowForAccess } from '../../server/engine/runtime';
import { JOIN_MAX, joinKnown, type DatabaseRow, type Filter, type Property, type Values, type ViewConfig } from '../../shared/databases';

type Ctx = MutationCtx | QueryCtx;
const ids = (value: unknown): string[] => (Array.isArray(value) ? value : []);
export async function relationTarget(ctx: Ctx, me: Doc<'members'>, ref: string, edit = false) {
  const id = ctx.db.normalizeId('databases', ref);
  const target = id && (await readDatabaseForAccess(me.workspaceId, id));
  if (
    !target ||
    me.removed || target.archived ||
    target.workspaceId !== me.workspaceId ||
    (target.projectId && !(await liveProject(ctx, target.projectId))) ||
    !(await access(ctx, me).can(target, 'docs', edit ? 'edit' : 'view'))
  )
    fail('forbidden', 'Relation database unavailable');
  return target;
}

const targetFor = (ctx: Ctx, me: Doc<'members'>, p: Property, edit = false) =>
  relationTarget(ctx, me, p.settings?.relation?.databaseId ?? '', edit);

export async function projectDatabase(ctx: Ctx, me: Doc<'members'>, database: Doc<'databases'>) {
  const hidden = await restrictedRelations(ctx, me, database.properties);
  for (const p of database.properties) if (p.type === 'formula' || p.type === 'rollup') {
    try { await assertComputedVisible(ctx, me, database, [p.id], false); } catch { hidden.add(p.id); }
  }
  return { database: { ...database, properties: relationProperties(database.properties, hidden) }, hidden };
}

export const historyRelationTarget = (properties: Property[], propertyId: string) =>
  properties.find((p) => p.id === propertyId && p.type === 'relation')?.settings?.relation?.databaseId;

export async function visibleHistoryValues(ctx: Ctx, me: Doc<'members'>, change: Doc<'databaseChanges'>) {
  const { relationDatabaseId, ...shown } = change;
  if (shown.undoDatabaseId && shown.undoDatabaseId !== shown.databaseId) {
    try { await relationTarget(ctx, me, shown.undoDatabaseId); } catch { delete shown.undoDatabaseId; }
  }
  try {
    if (relationDatabaseId) await relationTarget(ctx, me, relationDatabaseId);
    else for (const value of [change.before, change.after]) {
      if (!Array.isArray(value)) continue;
      // Older records have no target. A row ID supplies one only while that row still exists.
      for (const ref of value) {
        const id = typeof ref === 'string' && ctx.db.normalizeId('databaseRows', ref);
        if (!id) continue;
        const row = await readDatabaseRowForAccess(id);
        if (!row) throw new Error('Unknown historical relation target');
        await relationTarget(ctx, me, row.databaseId);
      }
    }
    return shown;
  } catch {
    return { ...shown, before: null, after: null };
  }
}

const RESTRICTED_RELATION = 'Restricted relation';

export async function restrictedRelations(ctx: Ctx, me: Doc<'members'>, properties: Property[]) {
  const hidden = new Set<string>();
  for (const p of properties) if (p.type === 'relation') {
    try { await targetFor(ctx, me, p); } catch { hidden.add(p.id); }
  }
  return hidden;
}

export function relationProperties(properties: Property[], hidden: Set<string>) {
  const names = new Set(properties.filter((p) => p.type !== 'relation' || !hidden.has(p.id)).map((p) => p.name.toLowerCase()));
  let number = 1;
  return properties.map((p) => {
    if (!hidden.has(p.id)) return p;
    if (p.type === 'formula') {
      const resultType = p.settings?.formula?.resultType;
      return resultType ? { ...p, settings: { ...p.settings, formula: { expression: '', resultType } } } : p;
    }
    if (p.type === 'rollup') return { ...p, settings: { ...p.settings, rollup: undefined } };
    let name: string;
    do { name = number === 1 ? RESTRICTED_RELATION : `${RESTRICTED_RELATION} ${number}`; number++; }
    while (names.has(name.toLowerCase()));
    return { ...p, name, settings: { ...p.settings, relation: { databaseId: '' } } };
  });
}

export function visibleRelationQuery<T extends ViewConfig>(config: T, hidden: Set<string>): T {
  if (!hidden.size) return config;
  const filter = (f: Filter): Filter | undefined => {
    if ('propertyId' in f) return hidden.has(f.propertyId) ? undefined : f;
    const filters = f.filters.map(filter).filter((child): child is Filter => !!child);
    return filters.length ? { ...f, filters } : undefined;
  };
  return { ...config, ...(config.filters ? { filters: filter(config.filters) } : {}),
    ...(config.sorts ? { sorts: config.sorts.filter((s) => !hidden.has(s.propertyId)) } : {}),
    ...(config.groupBy && hidden.has(config.groupBy) ? { groupBy: undefined } : {}), ...(config.totals ? { totals: visibleRelationValues(config.totals, hidden) } : {}) };
}

export function visibleRelationValues<T extends Record<string, unknown>>(values: T, hidden: Set<string>): T {
  return hidden.size ? Object.fromEntries(Object.entries(values).filter(([id]) => !hidden.has(id))) as T : values;
}

export async function resolveRelations(
  ctx: Ctx,
  me: Doc<'members'>,
  properties: Property[],
  input: Values,
  before: Values = {},
) {
  const out = { ...input };
  for (const p of properties.filter((p) => p.type === 'relation')) {
    if (!(p.id in out) || out[p.id] === null) continue;
    const raw = out[p.id];
    if (!Array.isArray(raw) || raw.length > 200 || raw.some((v) => typeof v !== 'string'))
      fail('bad_request', 'Relation needs up to 200 row titles or ids');
    // Removing an existing link remains possible after target access is revoked.
    if (raw.every((v) => ids(before[p.id]).includes(v))) continue;
    const target = await targetFor(ctx, me, p);
    const title = target.properties.find((p) => p.type === 'title')!;
    const lookup = async (refs: string[]) => {
      const rows = await databaseRowsFor(target._id, target.properties, { keyProperty: title.id, keyValues: refs });
      const find = async (ref: string) => {
        const id = ctx.db.normalizeId('databaseRows', ref);
        const row = id && (await ctx.db.get('databaseRows', id));
        if (row && !row.archived && row.databaseId === target._id) return [row._id];
        return rows.filter((r) => r.values[title.id] === ref).map((r) => r._id);
      };
      return { rows, find };
    };
    let refs = raw;
    let { rows, find } = await lookup(refs);
    let found = await Promise.all(refs.map(find));
    if (found.some((ids) => !ids.length) && refs.length > 1) {
      // A title with commas ("Smith, John") comes from a CSV or a paste in pieces. Runs of pieces that
      // spell a title are joined back, longest first.
      const runs = new Set<string>();
      for (let i = 0; i < refs.length; i++)
        for (let n = 2; n <= JOIN_MAX && i + n <= refs.length; n++) runs.add(refs.slice(i, i + n).join(', '));
      ({ rows, find } = await lookup([...runs].slice(0, 500)));
      const titles = new Set(rows.map((r) => r.values[title.id]));
      const joined = joinKnown(refs, (name) => titles.has(name), ', ');
      if (joined.length < refs.length) {
        refs = joined;
        ({ rows, find } = await lookup(refs));
        found = await Promise.all(refs.map(find));
      }
    }
    out[p.id] = found.map((ids) => {
      if (ids.length !== 1)
        fail('bad_request', ids.length ? 'Relation title is ambiguous; use a row id' : 'No such related row');
      return ids[0];
    });
    out[p.id] = [...new Set(out[p.id] as string[])];
  }
  return out;
}

/**
 * Relation presets (template values and form defaults) as they stand now. A linked row that was deleted
 * or archived, or a database the writer can no longer see, drops out instead of failing the row.
 */
export async function presetRelations(ctx: Ctx, me: Doc<'members'>, properties: Property[], input: Values) {
  const out = { ...input };
  for (const p of properties.filter((p) => p.type === 'relation' && Array.isArray(input[p.id]))) {
    try {
      await targetFor(ctx, me, p);
      const kept: string[] = [];
      for (const ref of input[p.id] as unknown[]) {
        if (typeof ref !== 'string') continue;
        try {
          kept.push(...((await resolveRelations(ctx, me, [p], { [p.id]: [ref] }))[p.id] as string[]));
        } catch {
          /* The linked row is gone. */
        }
      }
      out[p.id] = [...new Set(kept)];
    } catch {
      delete out[p.id];
    }
  }
  return out;
}

export async function prepareRelations(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  properties: Property[],
) {
  const next = structuredClone(properties);
  for (const p of next.filter((p) => p.type === 'relation')) {
    const old = database.properties.find((o) => o.id === p.id);
    if (old) {
      if (JSON.stringify(old.settings?.relation) !== JSON.stringify(p.settings?.relation))
        fail('bad_request', 'Remove and recreate a relation to change its target');
      continue;
    }
    const target = await targetFor(ctx, me, p, p.settings?.relation?.twoWay !== false);
    if (p.settings?.relation?.pairedPropertyId) fail('bad_request', 'Paired properties are managed automatically');
    if (p.settings?.relation?.twoWay === false) continue;
    const pairedPropertyId = `p_${crypto.randomUUID().replace(/-/g, '')}`;
    p.settings = { ...p.settings, relation: { databaseId: target._id, twoWay: true, pairedPropertyId } };
    const paired: Property = {
      id: pairedPropertyId,
      name: `${database.name} (${p.name})`.slice(0, 90),
      type: 'relation',
      settings: { relation: { databaseId: database._id, twoWay: true, pairedPropertyId: p.id } },
    };
    if (target._id === database._id) next.push(paired);
    else {
      const targetProperties = [...target.properties, paired];
      validateProperties(targetProperties, target.properties);
      await ctx.db.patch('databases', target._id, { properties: targetProperties });
    }
  }
  validateProperties(next, database.properties);
  return next;
}

function relationTouch(database: Doc<'databases'>, values: Values, me: Doc<'members'>) {
  const editedAt = Date.now();
  for (const p of database.properties) {
    if (p.type === 'edited_time') values[p.id] = editedAt;
    if (p.type === 'edited_by') values[p.id] = me._id;
  }
  return { values, editedAt, editedBy: me._id };
}

async function record(
  ctx: MutationCtx,
  me: Doc<'members'>,
  row: Doc<'databaseRows'>,
  propertyId: string,
  before: unknown,
  after: unknown,
  batchId: string,
  undoDatabaseId: Id<'databases'> = row.databaseId,
  derived = false, relationDatabaseId?: string,
) {
  await ctx.db.insert('databaseChanges', {
    workspaceId: me.workspaceId,
    databaseId: row.databaseId,
    rowId: row._id,
    propertyId,
    before: before ?? null,
    after,
    by: me._id,
    at: Date.now(),
    batchId,
    undoDatabaseId,
    derived, relationDatabaseId,
  });
}
async function edge(
  ctx: MutationCtx,
  sourceId: Id<'databaseRows'>,
  propertyId: string,
  targetId: Id<'databaseRows'>,
  databaseId: Id<'databases'>,
  add: boolean,
) {
  const found = await ctx.db
    .query('databaseRelationEdges')
    .withIndex('by_sourceId_and_propertyId', (q) => q.eq('sourceId', sourceId).eq('propertyId', propertyId))
    .take(201);
  const existing = found.find((e) => e.targetId === targetId);
  if (add && !existing) await ctx.db.insert('databaseRelationEdges', { sourceId, propertyId, targetId, databaseId });
  if (!add && existing) await ctx.db.delete('databaseRelationEdges', existing._id);
}

// Derived reciprocal writes inherit the permission of the source relation edit.
export async function syncRelations(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  rowId: Id<'databaseRows'>,
  before: Values,
  after: Values,
  batchId: string,
) {
  for (const p of database.properties.filter((p) => p.type === 'relation')) {
    const prev = ids(before[p.id]);
    const next = ids(after[p.id]);
    for (const ref of new Set([...prev, ...next])) {
      const add = next.includes(ref);
      if (add === prev.includes(ref)) continue;
      const targetId = ctx.db.normalizeId('databaseRows', ref);
      if (!targetId) continue;
      await edge(ctx, rowId, p.id, targetId, database._id, add);
      const paired = p.settings?.relation?.pairedPropertyId;
      if (!paired) continue;
      const row = await ctx.db.get('databaseRows', targetId);
      if (!row || row.databaseId !== p.settings?.relation?.databaseId) fail('bad_request', 'Related row unavailable');
      const target = await ctx.db.get('databases', row.databaseId);
      if (!target?.properties.some((q) => q.id === paired && q.settings?.relation?.pairedPropertyId === p.id))
        fail('bad_request', 'Relation pair unavailable');
      const links = ids(row.values[paired]);
      const updated = add ? [...new Set([...links, rowId])] : links.filter((id) => id !== rowId);
      if (updated.length > 200) fail('bad_request', 'Related row link limit reached');
      if (JSON.stringify(links) !== JSON.stringify(updated)) {
        await record(ctx, me, row, paired, row.values[paired], updated, batchId, database._id, true, historyRelationTarget(target.properties, paired));
        await ctx.db.patch('databaseRows', targetId, {
          ...relationTouch(target, { ...row.values, [paired]: updated }, me),
        });
      }
      await edge(ctx, targetId, paired, rowId, row.databaseId, add);
      await refreshComputed(ctx, [targetId]);
    }
  }
}

export async function clearIncoming(
  ctx: MutationCtx,
  me: Doc<'members'>,
  rowId: Id<'databaseRows'>,
  batchId: string,
  undoDatabaseId: Id<'databases'>,
) {
  while (true) {
    const page = await ctx.db
      .query('databaseRelationEdges')
      .withIndex('by_targetId', (q) => q.eq('targetId', rowId))
      .take(100);
    if (!page.length) break;
    for (const e of page) {
      const source = await ctx.db.get('databaseRows', e.sourceId);
      const database = source && (await ctx.db.get('databases', source.databaseId));
      // Every edge read is removed, here or by syncRelations; one left behind would be read again on every pass.
      if (!source || !database) {
        await ctx.db.delete('databaseRelationEdges', e._id);
        continue;
      }
      const values = {
        ...source.values,
        [e.propertyId]: ids(source.values[e.propertyId]).filter((id) => id !== rowId),
      };
      await record(
        ctx,
        me,
        source,
        e.propertyId,
        source.values[e.propertyId],
        values[e.propertyId],
        batchId,
        undoDatabaseId, false, historyRelationTarget(database.properties, e.propertyId),
      );
      await ctx.db.patch('databaseRows', source._id, relationTouch(database, values, me));
      await syncRelations(ctx, me, database, source._id, source.values, values, batchId);
      await refreshComputed(ctx, [source._id]);
    }
  }
}

export async function relationRows(ctx: Ctx, me: Doc<'members'>, database: Doc<'databases'>, rows: DatabaseRow[]) {
  for (const p of database.properties.filter((p) => p.type === 'relation')) {
    if (!rows.length) continue;
    let target: Doc<'databases'> | null = null;
    try {
      target = await targetFor(ctx, me, p);
    } catch {
      /* Only a count is visible without access. */
    }
    if (target && rows.every((row) => row.relations?.[p.id]?.available)) continue;
    const title = target?.properties.find((p) => p.type === 'title');
    const refs = [...new Set(rows.flatMap((r) => ids(r.values[p.id])))];
    const visible = new Map<string, { id: string; title: string; href: string }>();
    if (target && title)
      for (let offset = 0; offset < refs.length; offset += 500) {
        const linked = await databaseRowsFor(target._id, target.properties, {
          rowIds: refs.slice(offset, offset + 500),
        });
        for (const row of linked)
          visible.set(row._id, {
            id: row._id,
            title: String(row.values[title.id] ?? 'Untitled'),
            href: `/w/${target.workspaceId}${target.projectId ? `/p/${target.projectId}` : ''}/databases/${target._id}/rows/${row._id}`,
          });
      }
    for (const row of rows) {
      const refs = ids(row.values[p.id]);
      const linked = refs.flatMap((id) => (visible.has(id) ? [visible.get(id)!] : []));
      row.relations = {
        ...row.relations,
        [p.id]: { rows: linked, hidden: refs.length - linked.length, available: !!target },
      };
      if (!target) { delete row.values[p.id]; row.searchText = ''; }
    }
  }
  return rows;
}

export async function removeRelations(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  properties: Property[],
) {
  const removed = database.properties.filter((p) => p.type === 'relation' && !properties.some((q) => q.id === p.id));
  for (const property of removed) {
    let after = -1;
    while (true) {
      const page = await ctx.db
        .query('databaseRows')
        .withIndex('by_databaseId', (q) => q.eq('databaseId', database._id).gt('_creationTime', after))
        .take(100);
      if (!page.length) break;
      for (const row of page) {
        const values = { ...row.values, [property.id]: [] };
        await ctx.db.patch('databaseRows', row._id, { values });
        await syncRelations(
          ctx,
          me,
          { ...database, properties: [property] },
          row._id,
          row.values,
          values,
          crypto.randomUUID(),
        );
      }
      after = page[page.length - 1]._creationTime;
    }
    const paired = property.settings?.relation?.pairedPropertyId;
    const targetId = ctx.db.normalizeId('databases', property.settings?.relation?.databaseId ?? '');
    const target = targetId && (await ctx.db.get('databases', targetId));
    if (paired && target) {
      if (target._id === database._id) properties = properties.filter((p) => p.id !== paired);
      else await removePairedProperty(ctx, me, target, paired);
    }
  }
  return properties;
}

/**
 * Removes the reciprocal property from the other database in the same transaction as the deletion.
 * Its views lose the property, as they do when the owner deletes a property directly. A formula or
 * rollup that still reads it rejects the whole deletion, so no database is left unable to open.
 */
async function removePairedProperty(ctx: MutationCtx, me: Doc<'members'>, target: Doc<'databases'>, paired: string) {
  const properties = target.properties.filter((p) => p.id !== paired);
  await validateComputed(ctx, me, { ...target, properties });
  const views = await ctx.db
    .query('databaseViews')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', target._id))
    .take(50);
  for (const view of views)
    await ctx.db.patch('databaseViews', view._id, { config: cleanConfig(properties, view.config) });
  await ctx.db.patch('databases', target._id, { properties, computedRelations: computedRelations(properties) });
  await syncStoredComputed(ctx, target._id);
}

export async function resolveRelationFilters(
  ctx: Ctx,
  me: Doc<'members'>,
  properties: Property[],
  filter: import('../../shared/databases').Filter,
): Promise<import('../../shared/databases').Filter> {
  if ('filters' in filter) {
    const filters = [];
    for (const child of filter.filters) filters.push(await resolveRelationFilters(ctx, me, properties, child));
    return { ...filter, filters };
  }
  const property = properties.find((p) => p.id === filter.propertyId);
  if (property?.type !== 'relation') return filter;
  // Titles resolve to row IDs with the same permission and ambiguity checks as relation writes.
  if (['contains', 'not_contains'].includes(filter.op) && typeof filter.value === 'string') {
    const values = await resolveRelations(ctx, me, [property], { [property.id]: [filter.value] });
    return { ...filter, value: (values[property.id] as string[])[0] };
  }
  if (['equals', 'not_equals'].includes(filter.op) && Array.isArray(filter.value)) {
    const values = await resolveRelations(ctx, me, [property], { [property.id]: filter.value });
    return { ...filter, value: values[property.id] as string[] };
  }
  return filter;
}
