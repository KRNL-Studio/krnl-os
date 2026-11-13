import { v } from 'convex/values';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { access, assertCanAt, atLeast, fail, liveProject, memberOf, requireMember, type Level } from './lib/access';
import { visibleFolder } from './folders';
import { takeVisible } from './lib/scan';
import { databaseProperty } from './schema';
import {
  validateCell,
  validateConfig,
  validateProperties,
  validateValues,
  searchText,
  cleanConfig,
} from './lib/databaseValues';
import {
  automatic,
  computed,
  parseCell,
  displayValue,
  stableSerialize,
  type Property,
  type Values,
  type ViewConfig,
  type ViewRequest,
  DATABASE_DESCRIPTION_MAX,
  ICON_MAX,
  DATABASE_NAME_MAX,
} from '../shared/databases';
import {
  databaseProfiler,
  databaseRowsFor,
  databaseView,
  finishPropertyConversion,
  insertDocuments,
  replaceDocuments,
  clearDatabaseComputed,
  archiveCreatedRows,
  databaseOptionUsage,
} from '../server/engine/runtime';

import {
  resolveRelations,
  presetRelations,
  prepareRelations,
  syncRelations,
  clearIncoming,
  relationRows,
  removeRelations,
  resolveRelationFilters,
} from './lib/databaseRelations';
import {
  computeRows,
  refreshComputed,
  refreshInsertedComputed,
  storeComputed,
  computedReferences,
  computedRelations,
  assertComputedVisible,
  validateComputed,
  refreshDatabaseComputed,
  syncStoredComputed,
  prepareLocalComputed,
  readsClock,
  scheduleTimeRefresh,
  storeComputedRows,
} from './lib/databaseComputed';
import { newId } from '../server/engine/ids';
import { requestForView } from '../shared/databaseViewRequest';

type Ctx = QueryCtx | MutationCtx;
export const visibleView = (view: Doc<'databaseViews'>, me: Doc<'members'>) =>
  view.visibility !== 'personal' || view.createdBy === me._id;
/** A database has at most this many views, everyone's personal ones included. */
export const MAX_VIEWS = 50;
/** All of a database's views: there are never more than MAX_VIEWS, so none is cut off. */
export const viewsOf = (ctx: Ctx, databaseId: Id<'databases'>) =>
  ctx.db.query('databaseViews').withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId)).take(MAX_VIEWS);
export async function databaseFor(ctx: Ctx, me: Doc<'members'>, id: Id<'databases'>, need: Level = 'view') {
  const database = await ctx.db.get('databases', id);
  // One whose project is being deleted for good is going too (KOB-35).
  if (
    !database ||
    database.archived ||
    me.removed ||
    database.workspaceId !== me.workspaceId ||
    (database.projectId && !(await liveProject(ctx, database.projectId)))
  )
    fail('not_found', 'No such database');
  await assertCanAt(ctx, me, database, 'docs', need, 'database');
  return database;
}
async function signed(ctx: Ctx, id: Id<'databases'>, need: Level = 'view') {
  const database = await ctx.db.get('databases', id);
  if (!database) fail('not_found', 'No such database');
  const me = await requireMember(ctx, database.workspaceId);
  return { me, database: await databaseFor(ctx, me, id, need) };
}
export async function listFor(ctx: Ctx, me: Doc<'members'>, projectId?: Id<'projects'>) {
  const ac = access(ctx, me);
  const rows = await ctx.db
    .query('databases')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', projectId))
    .take(1000);
  const out = [];
  for (const database of rows) if (!database.archived && (await ac.can(database, 'docs', 'view'))) out.push(database);
  return out;
}
export const list = query({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')) },
  returns: v.any(),
  handler: async (ctx, a) => {
    const me = await memberOf(ctx, a.workspaceId);
    return me ? listFor(ctx, me, a.projectId) : [];
  },
});
export async function createFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: { name: string; projectId?: Id<'projects'>; folderId?: Id<'folders'>; properties?: Property[] },
) {
  if (a.projectId) {
    const project = await ctx.db.get('projects', a.projectId);
    if (!project || project.workspaceId !== me.workspaceId) fail('bad_request', 'No such project');
  }
  if (a.folderId) {
    if (!a.projectId) fail('bad_request', 'Folders belong to projects');
    await visibleFolder(access(ctx, me), a.folderId, a.projectId);
  }
  await assertCanAt(ctx, me, a, 'docs', 'edit', 'database');
  const properties = a.properties ?? [{ id: 'title', name: 'Name', type: 'title' }];
  validateProperties(properties);
  const databaseId = await ctx.db.insert('databases', {
    workspaceId: me.workspaceId,
    projectId: a.projectId,
    folderId: a.folderId,
    name: a.name.trim().slice(0, 200) || 'Untitled database',
    description: '',
    properties: properties.filter((p) => p.type !== 'relation'),
    rowCount: 0,
    nextSequence: 1,
    createdBy: me._id,
    archived: false,
  });
  await ctx.db.insert('databaseViews', {
    databaseId,
    workspaceId: me.workspaceId,
    name: 'Table',
    type: 'table',
    config: {},
    order: 0,
  });
  if (properties.some((p) => p.type === 'relation' || computed(p.type)))
    await propertiesFor(ctx, me, databaseId, properties);
  return databaseId;
}
export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    folderId: v.optional(v.id('folders')),
    name: v.string(),
    properties: v.optional(v.array(databaseProperty)),
  },
  returns: v.id('databases'),
  handler: async (ctx, a) => createFor(ctx, await requireMember(ctx, a.workspaceId), a),
});
export const get = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const perms = await access(ctx, me).at(database);
    const views = await viewsOf(ctx, a.databaseId);
    return {
      database,
      memberId: me._id,
      views: views.filter((view) => visibleView(view, me)).sort((a, b) => a.order - b.order),
      canEdit: atLeast(perms.docs, 'edit'),
      canComment: atLeast(perms.docs, 'comment'),
    };
  },
});
export async function queryFor(ctx: Ctx, me: Doc<'members'>, databaseId: Id<'databases'>, request: ViewRequest) {
  const database = await databaseFor(ctx, me, databaseId);
  validateConfig(database.properties, request);
  if (request.filters)
    request = { ...request, filters: await resolveRelationFilters(ctx, me, database.properties, request.filters) };
  await assertComputedVisible(ctx, me, database, computedReferences(database.properties, request));
  request = { ...request, labels: await sortLabels(ctx, me, database.properties, request) };
  const result = await databaseView(databaseId, database.properties, request);
  result.rows = await computeRows(ctx, me, database, result.rows);
  result.rows = await relationRows(ctx, me, database, result.rows);
  return result;
}
/** The names that choice and person sorts order by: option names, and member names in this workspace. */
async function sortLabels(ctx: Ctx, me: Doc<'members'>, properties: Property[], request: ViewRequest) {
  const labels: Record<string, Record<string, string>> = {};
  let names: Record<string, string> | undefined;
  for (const sort of request.sorts ?? []) {
    const property = properties.find((p) => p.id === sort.propertyId);
    if (!property) continue;
    if (['select', 'status', 'multi_select'].includes(property.type))
      labels[property.id] = Object.fromEntries((property.settings?.options ?? []).map((o) => [o.id, o.name]));
    if (['person', 'created_by', 'edited_by'].includes(property.type)) {
      names ??= Object.fromEntries(
        (
          await ctx.db
            .query('members')
            .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', me.workspaceId))
            .take(1000)
        ).map((m) => [m._id, m.name]),
      );
      labels[property.id] = names;
    }
  }
  return labels;
}
export const view = query({
  args: { databaseId: v.id('databases'), request: v.any() },
  returns: v.any(),
  handler: async (ctx, a) => queryFor(ctx, (await signed(ctx, a.databaseId)).me, a.databaseId, a.request),
});
export const prepareView = mutation({
  args: { databaseId: v.id('databases'), request: v.any() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    validateConfig(database.properties, a.request);
    if (a.request.filters) await resolveRelationFilters(ctx, me, database.properties, a.request.filters);
    await prepareLocalComputed(ctx, me, database, a.request);
    return null;
  },
});
export const row = query({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const row = await ctx.db.get('databaseRows', a.rowId);
    return row?.databaseId === a.databaseId && !row.archived
      ? (await relationRows(ctx, me, database, await computeRows(ctx, me, database, [row])))[0]
      : null;
  },
});

function automaticValues(
  database: Doc<'databases'>,
  row: { createdBy: string; editedBy: string; editedAt: number; _creationTime: number; sequence: number },
  values: Values,
) {
  const out = { ...values };
  for (const p of database.properties) {
    const value = {
      created_time: row._creationTime,
      created_by: row.createdBy,
      edited_time: row.editedAt,
      edited_by: row.editedBy,
      unique_id: `${p.settings?.prefix ?? ''}${row.sequence}`,
    }[p.type as 'created_time'];
    if (automatic(p.type) && !computed(p.type)) out[p.id] = value;
  }
  return out;
}
export async function references(
  ctx: Ctx,
  me: Doc<'members'>,
  properties: Property[],
  values: Values,
  pageId?: Id<'docs'>,
) {
  for (const p of properties) {
    if (p.type === 'person' && Array.isArray(values[p.id]))
      for (const id of values[p.id] as string[]) {
        const memberId = ctx.db.normalizeId('members', id);
        const m = memberId && (await ctx.db.get('members', memberId));
        if (!m || m.removed || m.workspaceId !== me.workspaceId)
          fail('bad_request', 'Person is outside this workspace');
      }
    if (p.type === 'files' && Array.isArray(values[p.id]))
      for (const id of values[p.id] as string[]) {
        const storageId = ctx.db.system.normalizeId('_storage', id);
        const attachment =
          storageId &&
          (await ctx.db
            .query('docMedia')
            .withIndex('by_storageId', (q) => q.eq('storageId', storageId))
            .unique());
        if (!attachment || attachment.removedAt || attachment.docId !== pageId) fail('bad_request', 'Attach files to this row page first');
      }
  }
}
/**
 * Work done on a row after it was created: a comment, a file on its page, or a page edit. The page's
 * creation and template content are not work. Creation undo must leave such rows alone.
 */
export async function hasLaterRowWork(ctx: MutationCtx, row: Doc<'databaseRows'>) {
  const comment = await ctx.db
    .query('databaseComments')
    .withIndex('by_rowId', (q) => q.eq('rowId', row._id))
    .first();
  if (comment) return true;
  if (!row.pageId) return false;
  const pageId = row.pageId;
  const file = await ctx.db
    .query('docMedia')
    .withIndex('by_docId', (q) => q.eq('docId', pageId))
    .first();
  if (file) return true;
  const edit = await ctx.db
    .query('docRevisions')
    .withIndex('by_docId_and_revision', (q) => q.eq('docId', pageId))
    .filter((q) =>
      q.and(q.neq(q.field('reason'), 'created'), q.neq(q.field('reason'), 'database template')),
    )
    .first();
  return !!edit;
}
async function change(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  propertyId: string,
  before: unknown,
  after: unknown,
  batchId: string,
  undoDatabaseId: Id<'databases'> = databaseId,
  undo = false,
) {
  return await ctx.db.insert('databaseChanges', {
    workspaceId: me.workspaceId,
    databaseId,
    rowId,
    propertyId,
    before: before ?? null,
    after: after ?? null,
    by: me._id,
    at: Date.now(),
    batchId,
    undoDatabaseId,
    ...(undo ? { undo: true } : {}),
  });
}
export async function updateFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  rowId: Id<'databaseRows'>,
  values: Values,
  batchId: string,
  order?: number,
  archived?: boolean,
  archiveChildren?: boolean,
) {
  await databaseFor(ctx, me, database._id, 'edit');
  if (database.conversion) fail('conflict', 'A property is being converted. Try again when it finishes.');
  const row = await ctx.db.get('databaseRows', rowId);
  if (!row || row.databaseId !== database._id || (row.archived && archived !== false)) fail('not_found', 'No such row');
  const input = validateValues(
    database.properties,
    await resolveRelations(ctx, me, database.properties, values, row.values),
  );
  if (archived === true) for (const p of database.properties.filter((p) => p.type === 'relation')) input[p.id] = [];
  await references(ctx, me, database.properties, input, row.pageId);
  if (order !== undefined && !Number.isFinite(order)) fail('bad_request', 'Invalid row order');
  if (order === 0) order = 0;
  const { hierarchyUpdate } = await import('./databaseSubitems');
  await hierarchyUpdate(ctx, me, database, row, order, archived, archiveChildren, batchId);
  const currentDatabase = await databaseFor(ctx, me, database._id, 'edit');
  const now = Date.now();
  const next = automaticValues(database, { ...row, editedAt: now, editedBy: me._id }, { ...row.values, ...input });
  for (const [id, after] of Object.entries(input))
    if (JSON.stringify(row.values[id] ?? null) !== JSON.stringify(after))
      await change(ctx, me, database._id, rowId, id, row.values[id], after, batchId);
  if (order !== undefined && order !== row.order)
    await change(ctx, me, database._id, rowId, '__order', row.order, order, batchId);
  if (archived !== undefined && archived !== row.archived) {
    await change(ctx, me, database._id, rowId, '__archived', row.archived, archived, batchId);
    await ctx.db.patch('databases', database._id, { rowCount: currentDatabase.rowCount + (archived ? -1 : 1) });
  }
  await ctx.db.patch('databaseRows', rowId, {
    values: next,
    editedBy: me._id,
    editedAt: now,
    searchText: searchText(database.properties, next),
    ...(order !== undefined ? { order } : {}),
    ...(archived !== undefined ? { archived } : {}),
  });
  await syncRelations(ctx, me, database, rowId, row.values, next, batchId);
  if (archived === true) await clearIncoming(ctx, me, rowId, batchId, database._id);
  await refreshComputed(ctx, [rowId]);
  if (row.pageId) {
    const title = database.properties.find((p) => p.type === 'title')!;
    await ctx.db.patch('docs', row.pageId, {
      ...(input[title.id] !== undefined ? { title: displayValue(next[title.id]) } : {}),
      ...(archived !== undefined ? { archived } : {}),
    });
  }
  return rowId;
}
export async function ensurePageFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
) {
  const database = await databaseFor(ctx, me, databaseId);
  const row = await ctx.db.get('databaseRows', rowId);
  if (!row || row.archived || row.databaseId !== databaseId) fail('not_found', 'No such row');
  if (row.pageId) return row.pageId;
  const title = database.properties.find((p) => p.type === 'title')!;
  const pageId = await ctx.db.insert('docs', {
    workspaceId: me.workspaceId,
    projectId: database.projectId,
    folderId: database.folderId,
    databaseRowId: rowId,
    title: displayValue(row.values[title.id]) || 'Untitled',
    markdown: '',
    createdBy: me._id,
    updatedBy: me._id,
    updatedAt: Date.now(),
    archived: false,
  });
  await ctx.db.patch('databaseRows', rowId, { pageId });
  const { blocksNode } = await import('./lib/document');
  const { initializeDocument } = await import('./prosemirror');
  await initializeDocument(ctx, pageId, me._id, JSON.stringify(blocksNode([]).toJSON()));
  return pageId;
}
export const ensurePage = mutation({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows') },
  returns: v.id('docs'),
  handler: async (ctx, a) => ensurePageFor(ctx, (await signed(ctx, a.databaseId)).me, a.databaseId, a.rowId),
});
export async function addFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rows: Values[],
  keyProperty?: string,
  batchId: string = crypto.randomUUID(),
  template?: string,
  actorId: Id<'members'> = me._id,
  importGroup?: string,
) {
  const mark = databaseProfiler('add');
  const database = await databaseFor(ctx, me, databaseId, 'edit');
  if (database.conversion) fail('conflict', 'A property is being converted. Try again when it finishes.');
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 500 || batchId.length > 200)
    fail('bad_request', 'Add 1–500 rows');
  const key = database.properties.find((p) => p.id === keyProperty);
  if (
    keyProperty &&
    (!key || automatic(key.type) || ['files', 'person', 'multi_select', 'relation'].includes(key.type))
  )
    fail('bad_request', 'Invalid key property');
  const { templateFor, resolveTemplateValues } = await import('./databaseTemplates');
  const preset = await templateFor(ctx, me, database, template);
  const defaults = validateValues(
    database.properties,
    await presetRelations(ctx, me, database.properties, resolveTemplateValues(preset?.values ?? {}, me)),
  );
  const inputs: Values[] = [];
  for (const input of rows)
    inputs.push(validateValues(database.properties, await resolveRelations(ctx, me, database.properties, input)));
  mark('validate');
  const originals = new Map<string, Values>();
  if (keyProperty && inputs.some((input) => input[keyProperty] == null)) fail('bad_request', 'Every row needs a key');
  const found = keyProperty
    ? ((await databaseRowsFor(databaseId, database.properties, {
        keyProperty,
        keyValues: inputs.map((v) => v[keyProperty]),
      })) as Doc<'databaseRows'>[])
    : [];
  const byKey = new Map<string, Doc<'databaseRows'>>();
  for (const row of found) {
    const k = stableSerialize(row.values[keyProperty!]);
    if (byKey.has(k)) fail('conflict', 'Key matches several rows');
    byKey.set(k, row);
  }
  const title = database.properties.find((p) => p.type === 'title')!;
  const staged = new Map<Id<'databaseRows'>, Doc<'databaseRows'>>();
  const fresh = new Set<Id<'databaseRows'>>();
  const changes: Record<string, unknown>[] = [];
  const ids: Id<'databaseRows'>[] = [];
  const now = Date.now();
  for (const [i, raw] of inputs.entries()) {
    let input = raw;
    const k = keyProperty ? stableSerialize(input[keyProperty]) : '';
    const existing = keyProperty ? byKey.get(k) : undefined;
    let row: Doc<'databaseRows'>;
    if (existing) row = staged.get(existing._id) ?? existing;
    else {
      input = { ...defaults, ...input };
      if (database.rowCount + fresh.size >= 50_000) fail('bad_request', 'Database row limit reached');
      input[title.id] ??= 'Untitled';
      validateCell(title, input[title.id]);
      const sequence = database.nextSequence + fresh.size;
      row = {
        _id: newId(10111) as Id<'databaseRows'>,
        _creationTime: now + i / 1000,
        workspaceId: me.workspaceId,
        databaseId,
        values: {},
        order: sequence * 1024,
        sequence,
        createdBy: actorId,
        editedBy: actorId,
        editedAt: now,
        archived: false,
        searchText: '',
      };
      fresh.add(row._id);
      changes.push({
        workspaceId: me.workspaceId,
        databaseId,
        rowId: row._id,
        propertyId: '__created',
        kind: 'created',
        before: null,
        after: true,
        by: actorId,
        at: now,
        batchId,
        undoDatabaseId: databaseId,
      });
    }
    if (!originals.has(row._id)) originals.set(row._id, row.values);
    await references(ctx, me, database.properties, input, fresh.has(row._id) ? preset?.pageId : row.pageId);
    for (const [id, after] of Object.entries(input))
      if (!fresh.has(row._id) && stableSerialize(row.values[id] ?? null) !== stableSerialize(after))
        changes.push({
          workspaceId: me.workspaceId,
          databaseId,
          rowId: row._id,
          propertyId: id,
          before: row.values[id] ?? null,
          after,
          by: actorId,
          at: now,
          batchId,
          undoDatabaseId: databaseId,
        });
    const full = automaticValues(database, { ...row, editedBy: actorId, editedAt: now }, { ...row.values, ...input });
    row = { ...row, values: full, editedBy: actorId, editedAt: now, searchText: searchText(database.properties, full) };
    staged.set(row._id, row);
    if (keyProperty) byKey.set(k, row);
    if (row.pageId && input[title.id] !== undefined)
      await ctx.db.patch('docs', row.pageId, { title: displayValue(full[title.id]) });
    ids.push(row._id);
  }
  mark('stage');
  await insertDocuments(
    'databaseRows',
    [...staged.values()].filter((r) => fresh.has(r._id)),
  );
  await replaceDocuments(
    'databaseRows',
    [...staged.values()].filter((r) => !fresh.has(r._id)),
  );
  mark('rows');
  for (const row of staged.values())
    await syncRelations(ctx, me, database, row._id, originals.get(row._id) ?? {}, row.values, batchId);
  await ctx.db.patch('databases', databaseId, {
    rowCount: database.rowCount + fresh.size,
    nextSequence: database.nextSequence + fresh.size,
  });
  if (preset?.pageId) {
    const { copyTemplatePage, copyFileValues } = await import('./databaseTemplates');
    for (const id of fresh) {
      const copied = await copyTemplatePage(ctx, me, databaseId, id, preset.pageId);
      const row = (await ctx.db.get('databaseRows', id))!;
      const values = copyFileValues(database.properties, row.values, copied);
      await ctx.db.patch('databaseRows', id, { values });
    }
  }
  mark('relations_templates');
  await insertDocuments('databaseChanges', changes.map((c) => ({ ...c, ...(importGroup ? { importGroup } : {}) })));
  mark('history');
  if (!preset?.pageId && !database.properties.some((p) => p.type === 'relation')) {
    await refreshInsertedComputed(
      ctx,
      database,
      [...staged.values()].filter((row) => fresh.has(row._id)),
    );
    const existing = [...staged.keys()].filter((id) => !fresh.has(id));
    if (existing.length) await refreshComputed(ctx, existing);
  } else await refreshComputed(ctx, [...staged.keys()]);
  mark('computed');
  return { ids, batchId, added: fresh.size, updated: rows.length - fresh.size };
}
export const rowsAdd = mutation({
  args: {
    databaseId: v.id('databases'),
    rows: v.array(v.any()),
    keyProperty: v.optional(v.string()),
    template: v.optional(v.string()),
    batchId: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, a) =>
    addFor(
      ctx,
      (await signed(ctx, a.databaseId, 'edit')).me,
      a.databaseId,
      a.rows,
      a.keyProperty,
      a.batchId,
      a.template,
    ),
});
export const rowsUpdate = mutation({
  args: {
    databaseId: v.id('databases'),
    edits: v.array(
      v.object({
        rowId: v.id('databaseRows'),
        values: v.any(),
        order: v.optional(v.number()),
        archived: v.optional(v.boolean()),
        archiveChildren: v.optional(v.boolean()),
      }),
    ),
    batchId: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me } = await signed(ctx, a.databaseId, 'edit');
    if (a.edits.length > 500) fail('bad_request', 'Update at most 500 rows');
    const batchId = a.batchId ?? crypto.randomUUID();
    for (const edit of a.edits)
      await updateFor(
        ctx,
        me,
        await databaseFor(ctx, me, a.databaseId, 'edit'),
        edit.rowId,
        edit.values,
        batchId,
        edit.order,
        edit.archived,
        edit.archiveChildren,
      );
    return { batchId };
  },
});
/**
 * Adds uploaded files to a files property. The current list is read inside this mutation, so uploads
 * that finish at the same time each keep their own addition, where a client-side list would drop one.
 */
export const appendFiles = mutation({
  args: {
    databaseId: v.id('databases'),
    rowId: v.id('databaseRows'),
    propertyId: v.string(),
    storageIds: v.array(v.string()),
    batchId: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, { databaseId, ...a }) => {
    const { me, database } = await signed(ctx, databaseId, 'edit');
    return appendFilesFor(ctx, me, database, a);
  },
});
/** Needs edit access, which the caller has checked. Each file must be an attachment of the row's page. */
export async function appendFilesFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  a: { rowId: Id<'databaseRows'>; propertyId: string; storageIds: string[]; batchId?: string },
) {
  const property = database.properties.find((p) => p.id === a.propertyId);
  if (!property || property.type !== 'files') fail('bad_request', 'Choose a files property');
  if (a.storageIds.length < 1 || a.storageIds.length > 200 || a.storageIds.some((id) => !id)) fail('bad_request', 'Add 1–200 files');
  const row = await ctx.db.get('databaseRows', a.rowId);
  if (!row || row.databaseId !== database._id || row.archived) fail('not_found', 'No such row');
  const current = Array.isArray(row.values[a.propertyId]) ? (row.values[a.propertyId] as string[]) : [];
  const added = a.storageIds.filter((id, i) => !current.includes(id) && a.storageIds.indexOf(id) === i);
  const batchId = a.batchId ?? crypto.randomUUID();
  if (added.length) await updateFor(ctx, me, database, a.rowId, { [a.propertyId]: [...current, ...added] }, batchId);
  return { batchId };
}
const viewType = v.union(
  v.literal('table'),
  v.literal('board'),
  v.literal('list'),
  v.literal('gallery'),
  v.literal('calendar'),
  v.literal('timeline'),
);
export const saveView = mutation({
  args: {
    databaseId: v.id('databases'),
    viewId: v.optional(v.id('databaseViews')),
    name: v.string(),
    type: viewType,
    config: v.any(),
    visibility: v.optional(v.union(v.literal('shared'), v.literal('personal'))),
  },
  returns: v.id('databaseViews'),
  handler: async (ctx, { databaseId, ...view }) => {
    const { me, database } = await signed(ctx, databaseId);
    return saveViewFor(ctx, me, database, view);
  },
});
/** Makes or changes a view. Anyone who can see the database keeps personal views; shared ones need edit access. */
export async function saveViewFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  a: {
    viewId?: Id<'databaseViews'>;
    name: string;
    type: Doc<'databaseViews'>['type'];
    config: ViewConfig;
    visibility?: 'shared' | 'personal';
  },
) {
  validateConfig(database.properties, a.config);
  if (a.config.filters)
    a.config = { ...a.config, filters: await resolveRelationFilters(ctx, me, database.properties, a.config.filters) };
  const views = await viewsOf(ctx, database._id);
  if (a.viewId) {
    const existing = views.find((view) => view._id === a.viewId && visibleView(view, me));
    if (!existing) fail('not_found', 'No such view');
    const visibility = a.visibility ?? existing.visibility ?? 'shared';
    if (existing.visibility !== 'personal' || visibility !== 'personal')
      await assertCanAt(ctx, me, database, 'docs', 'edit', 'shared view');
    await assertComputedVisible(ctx, me, database, computedReferences(database.properties, a.config), false);
    await storeComputed(ctx, database, computedReferences(database.properties, a.config));
    await ctx.db.patch('databaseViews', a.viewId, {
      name: a.name.slice(0, 100),
      type: a.type,
      config: a.config,
      visibility,
      createdBy: existing.createdBy ?? me._id,
    });
    await syncStoredComputed(ctx, database._id);
    return a.viewId;
  }
  const visibility = a.visibility ?? 'shared';
  if (visibility === 'shared') await assertCanAt(ctx, me, database, 'docs', 'edit', 'shared view');
  if (views.length >= MAX_VIEWS) fail('bad_request', `Use at most ${MAX_VIEWS} views`);
  await assertComputedVisible(ctx, me, database, computedReferences(database.properties, a.config), false);
  await storeComputed(ctx, database, computedReferences(database.properties, a.config));
  return ctx.db.insert('databaseViews', {
    databaseId: database._id,
    workspaceId: database.workspaceId,
    name: a.name.slice(0, 100) || a.type,
    type: a.type,
    config: a.config,
    visibility,
    createdBy: me._id,
    order: views.length,
  });
}
const choiceTypes = ['select', 'status', 'multi_select'];
/** The option ids that a schema change removes, by property. */
function removedOptions(before: Property[], after: Property[]) {
  const removed = new Map<string, Set<string>>();
  for (const p of after) {
    const old = before.find((q) => q.id === p.id);
    if (!old || old.type !== p.type || !choiceTypes.includes(p.type)) continue;
    const kept = new Set((p.settings?.options ?? []).map((o) => o.id));
    const gone = (old.settings?.options ?? []).map((o) => o.id).filter((id) => !kept.has(id));
    if (gone.length) removed.set(p.id, new Set(gone));
  }
  return removed;
}
/** Automatic properties that existing rows do not carry yet: new ones, and Unique ID after its prefix changed. */
function automaticToFill(before: Property[], after: Property[]) {
  return new Set(
    after
      .filter((p) => automatic(p.type) && !computed(p.type))
      .filter((p) => {
        const old = before.find((q) => q.id === p.id);
        return !old || (p.type === 'unique_id' && (old.settings?.prefix ?? '') !== (p.settings?.prefix ?? ''));
      })
      .map((p) => p.id),
  );
}
/**
 * Brings every row in line with a schema change inside this mutation, a page of 100 rows at a time, as
 * stored formulas are refreshed. Removed option ids leave their cells, and a multi-select keeps its other
 * options. Automatic values that are new, or whose Unique ID prefix changed, come from row metadata.
 * Rows that already match are not written.
 */
async function migrateRows(
  ctx: MutationCtx,
  database: Doc<'databases'>,
  removed: Map<string, Set<string>>,
  filled: Set<string>,
  deleted: Set<string> = new Set(),
) {
  let after = -1;
  while (true) {
    const rows = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', database._id).gt('_creationTime', after))
      .take(100);
    if (!rows.length) break;
    const changed: Doc<'databaseRows'>[] = [];
    for (const row of rows) {
      const values: Values = { ...row.values };
      // A deleted property takes its values with it, so they leave search and export too.
      for (const id of deleted) delete values[id];
      for (const [id, gone] of removed) {
        const cell = values[id];
        if (Array.isArray(cell)) values[id] = cell.filter((option) => !gone.has(option));
        else if (typeof cell === 'string' && gone.has(cell)) values[id] = null;
      }
      if (filled.size) {
        const fresh = automaticValues(database, row, values);
        for (const id of filled) values[id] = fresh[id];
      }
      if (stableSerialize(values) !== stableSerialize(row.values))
        changed.push({ ...row, values, searchText: searchText(database.properties, values) });
    }
    if (changed.length) await replaceDocuments('databaseRows', changed);
    after = rows[rows.length - 1]._creationTime;
  }
}
/** How many rows hold each option of a select, status or multi-select property, for the property editor. */
export const optionUsage = query({
  args: { databaseId: v.id('databases'), propertyId: v.string() },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { database } = await signed(ctx, a.databaseId, 'edit');
    const property = database.properties.find((p) => p.id === a.propertyId);
    if (!property || !choiceTypes.includes(property.type))
      fail('bad_request', 'Choose a select, status or multi-select property');
    return databaseOptionUsage(a.databaseId, a.propertyId, property.type === 'multi_select');
  },
});
export async function propertiesFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  properties: Property[],
) {
  const database = await databaseFor(ctx, me, databaseId, 'edit');
  validateProperties(properties, database.properties);
  if (
    database.properties.some((p) => p.type === 'title' && !properties.some((n) => n.id === p.id && n.type === 'title'))
  )
    fail('bad_request', 'Keep the title property');
  if (database.conversion) fail('conflict', 'A property is being converted');
  if (database.properties.some((p) => properties.some((n) => n.id === p.id && n.type !== p.type)))
    fail('bad_request', 'Convert existing properties through the conversion path');
  properties = await removeRelations(ctx, me, database, properties);
  properties = await prepareRelations(ctx, me, database, properties);
  await validateComputed(ctx, me, { ...database, properties });
  await syncViews(ctx, databaseId, properties);
  const { prunePresets } = await import('./databaseTemplates');
  await prunePresets(ctx, me, databaseId, properties);
  const removed = removedOptions(database.properties, properties);
  const filled = automaticToFill(database.properties, properties);
  const deleted = new Set(database.properties.filter((p) => !properties.some((n) => n.id === p.id)).map((p) => p.id));
  await ctx.db.patch('databases', databaseId, { properties, computedRelations: computedRelations(properties) });
  if (removed.size || filled.size || deleted.size)
    await migrateRows(ctx, { ...database, properties }, removed, filled, deleted);
  await syncStoredComputed(ctx, databaseId);
  // A save that changes nothing (Save on an unchanged formula) is how a person asks for its values again.
  const resaved = stableSerialize(database.properties) === stableSerialize(properties);
  if (resaved || computedInputsChanged(database.properties, properties))
    await refreshDatabaseComputed(ctx, databaseId);
  return null;
}
/**
 * Whether a schema save can change a formula or rollup result, so its rows need computing again. Pinning,
 * hiding, colours and number formats cannot, and saving them must not walk every row.
 */
function computedInputsChanged(before: Property[], after: Property[]) {
  if (![...before, ...after].some((p) => computed(p.type))) return false;
  const reads = (p: Property) =>
    computed(p.type) || p.type === 'relation'
      ? stableSerialize(p)
      : stableSerialize({ id: p.id, name: p.name, type: p.type, options: p.settings?.options?.map((o) => [o.id, o.name]) });
  return stableSerialize(before.map(reads).sort()) !== stableSerialize(after.map(reads).sort());
}
export const properties = mutation({
  args: { databaseId: v.id('databases'), properties: v.array(databaseProperty) },
  returns: v.null(),
  handler: async (ctx, a) =>
    propertiesFor(ctx, (await signed(ctx, a.databaseId, 'edit')).me, a.databaseId, a.properties),
});
async function syncViews(ctx: MutationCtx, databaseId: Id<'databases'>, properties: Property[]) {
  const views = await viewsOf(ctx, databaseId);
  for (const view of views)
    await ctx.db.patch('databaseViews', view._id, { config: cleanConfig(properties, view.config) });
}
export const convertProperty = mutation({
  args: {
    databaseId: v.id('databases'),
    property: databaseProperty,
    cursor: v.optional(v.string()),
    batchId: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, { databaseId, ...a }) => {
    const { me, database } = await signed(ctx, databaseId, 'edit');
    return convertPropertyFor(ctx, me, database, a);
  },
});
/** Converts the next hundred rows of a property to its new type. The database stays locked to other property changes
 *  until the last page, or until the conversion is cancelled. Needs edit access, which the caller has checked. */
export async function convertPropertyFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  a: { property: Property; cursor?: string; batchId: string },
) {
  const old = database.properties.find((p) => p.id === a.property.id);
  if (!old || old.type === 'title' || old.type === 'relation' || a.property.type === 'relation')
    fail('bad_request', 'Cannot convert this property');
  const nextProperties = database.properties.map((p) => (p.id === old.id ? a.property : p));
  validateProperties(nextProperties, database.properties);
  await validateComputed(ctx, me, { ...database, properties: nextProperties });
  if (
    database.conversion &&
    (database.conversion.batchId !== a.batchId ||
      database.conversion.cursor !== (a.cursor ?? null) ||
      stableSerialize(database.conversion.target) !== stableSerialize(a.property))
  )
    fail('conflict', 'Another conversion is in progress');
  if (!database.conversion && a.cursor) fail('conflict', 'Conversion has not started');
  const page = await ctx.db
    .query('databaseRows')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', database._id))
    .paginate({ numItems: 100, cursor: a.cursor ?? null });
  let cleared = 0;
  const changes: Record<string, unknown>[] = [];
  const rows: Record<string, unknown>[] = [];
  const convertedRows = computed(old.type) ? await computeRows(ctx, me, database, page.page) : page.page;
  for (const row of convertedRows) {
    const before = row.values[old.id] ?? null;
    let after: unknown = null;
    if (computed(a.property.type)) after = null;
    else if (automatic(a.property.type))
      after = automaticValues({ ...database, properties: [a.property] }, row, {})[old.id];
    else if (before !== null) {
      try {
        after = validateCell(a.property, parseCell(displayValue(before, old), a.property));
      } catch {
        cleared++;
      }
      // A converted person or file must pass the checks an ordinary write makes, or it is cleared.
      if (after !== null)
        try {
          await references(
            ctx,
            me,
            [a.property],
            { [a.property.id]: after } as Values,
            row.pageId as Id<'docs'> | undefined,
          );
        } catch (error) {
          // Only a validation failure clears a value; any other fault must not drop data silently.
          if (!(error && typeof error === 'object' && Symbol.for('ConvexError') in error)) throw error;
          after = null;
          cleared++;
        }
    }
    const values = { ...row.values, [old.id]: after };
    rows.push({
      ...page.page.find((original) => original._id === row._id)!,
      pendingConversion: {
        propertyId: old.id,
        batchId: a.batchId,
        value: after,
        searchText: searchText(nextProperties, values),
      },
    });
    changes.push({
      workspaceId: me.workspaceId,
      databaseId: database._id,
      rowId: row._id,
      propertyId: old.id,
      before,
      after,
      by: me._id,
      at: Date.now(),
      batchId: a.batchId,
      pending: true,
    });
  }
  await replaceDocuments('databaseRows', rows);
  await insertDocuments('databaseChanges', changes);
  if (page.isDone) {
    await finishPropertyConversion(database._id, a.batchId, old.id, me._id, nextProperties);
    await syncViews(ctx, database._id, nextProperties);
    const { prunePresets } = await import('./databaseTemplates');
    await prunePresets(ctx, me, database._id, nextProperties);
    await ctx.db.patch('databases', database._id, {
      properties: nextProperties,
      computedRelations: computedRelations(nextProperties),
      conversion: undefined,
    });
    if (computed(a.property.type)) await clearDatabaseComputed(database._id, [a.property.id]);
    await syncStoredComputed(ctx, database._id);
    await refreshDatabaseComputed(ctx, database._id);
  } else
    await ctx.db.patch('databases', database._id, {
      conversion: { propertyId: old.id, target: a.property, batchId: a.batchId, cursor: page.continueCursor },
    });
  return { cursor: page.isDone ? null : page.continueCursor, cleared };
}
/**
 * Stops a paused or failing conversion. The property keeps its old type and every value, and the database
 * unlocks at once. The values staged for the conversion are cleared in the background.
 */
export const cancelConversion = mutation({
  args: { databaseId: v.id('databases') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { database } = await signed(ctx, a.databaseId, 'edit');
    await cancelConversionFor(ctx, database);
    return null;
  },
});
export async function cancelConversionFor(ctx: MutationCtx, database: Doc<'databases'>) {
  if (!database.conversion) return;
  await ctx.db.patch('databases', database._id, { conversion: undefined });
  await ctx.scheduler.runAfter(0, internal.databases.discardConversion, {
    databaseId: database._id,
    batchId: database.conversion.batchId,
  });
}
/** Clears what a cancelled conversion staged, a page at a time: first its pending changes, then its rows. */
export const discardConversion = internalMutation({
  args: { databaseId: v.id('databases'), batchId: v.string(), rows: v.optional(v.boolean()), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, a) => {
    const next = (rows: boolean, cursor: string) =>
      ctx.scheduler.runAfter(0, internal.databases.discardConversion, { databaseId: a.databaseId, batchId: a.batchId, rows, cursor });
    if (!a.rows) {
      const changes = await ctx.db
        .query('databaseChanges')
        .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', a.databaseId).eq('batchId', a.batchId))
        .paginate({ numItems: 200, cursor: a.cursor ?? null });
      for (const change of changes.page) if (change.pending) await ctx.db.delete('databaseChanges', change._id);
      if (changes.isDone) await ctx.scheduler.runAfter(0, internal.databases.discardConversion, { databaseId: a.databaseId, batchId: a.batchId, rows: true });
      else await next(false, changes.continueCursor);
      return null;
    }
    const rows = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', a.databaseId))
      .paginate({ numItems: 200, cursor: a.cursor ?? null });
    const staged = rows.page
      .filter((row) => row.pendingConversion?.batchId === a.batchId)
      .map(({ pendingConversion: _staged, ...row }) => row);
    if (staged.length) await replaceDocuments('databaseRows', staged);
    if (!rows.isDone) await next(true, rows.continueCursor);
    return null;
  },
});
/**
 * One round of refreshing stored formulas that read now(), a page of rows at a time. A round that a newer
 * one replaced stops, and the last page books the next round while the database still needs it.
 */
export const refreshTimeFormulas = internalMutation({
  args: { databaseId: v.id('databases'), at: v.number(), after: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, a) => {
    const database = await ctx.db.get('databases', a.databaseId);
    if (!database || database.timeRefreshAt !== a.at) return null;
    if (database.archived || !(await readsClock(ctx, database))) {
      await ctx.db.patch('databases', database._id, { timeRefreshAt: undefined });
      return null;
    }
    const rows = await ctx.db
      .query('databaseRows')
      .withIndex('by_databaseId', (q) => q.eq('databaseId', database._id).gt('_creationTime', a.after ?? -1))
      .take(200);
    await storeComputedRows(ctx, database, rows);
    if (rows.length === 200)
      await ctx.scheduler.runAfter(0, internal.databases.refreshTimeFormulas, {
        databaseId: database._id,
        at: a.at,
        after: rows[rows.length - 1]._creationTime,
      });
    else await scheduleTimeRefresh(ctx, { ...database, timeRefreshAt: undefined });
    return null;
  },
});
/** Changes read to count a batch's rows; past it the count shows "N+". */
const BATCH_COUNT_BUDGET = 5000;
export const history = query({
  args: { databaseId: v.id('databases'), rowId: v.id('databaseRows'), cursor: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, a) => {
    await signed(ctx, a.databaseId);
    const row = await ctx.db.get('databaseRows', a.rowId);
    if (!row || row.databaseId !== a.databaseId) fail('not_found', 'No such row');
    const page = await ctx.db
      .query('databaseChanges')
      .withIndex('by_rowId', (q) => q.eq('rowId', a.rowId))
      .filter((q) => q.neq(q.field('pending'), true))
      .order('desc')
      .paginate({ numItems: 100, cursor: a.cursor ?? null });
    // How many rows each batch would still revert, so the row page can say what "Undo" does. Only
    // the changes Undo acts on count: not ones already undone, derived from another change, still
    // pending, or written by an undo. A sample is counted; `batchMore` says the batch is larger.
    const batches = new Map<string, { rows: number; more: boolean }>();
    const revertable = (c: Doc<'databaseChanges'>) => !c.undoneBy && !c.pending && !c.derived && !c.undo;
    for (const batchId of new Set(page.page.map((c) => c.batchId))) {
      // Older changes have no undoDatabaseId; undo reads those by databaseId, and so does this count.
      let sample = await takeVisible(
        ctx.db
          .query('databaseChanges')
          .withIndex('by_undoDatabaseId_and_batchId', (q) => q.eq('undoDatabaseId', a.databaseId).eq('batchId', batchId)),
        500,
        revertable,
        BATCH_COUNT_BUDGET,
      );
      if (!sample.rows.length && !sample.truncated)
        sample = await takeVisible(
          ctx.db
            .query('databaseChanges')
            .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', a.databaseId).eq('batchId', batchId)),
          500,
          revertable,
          BATCH_COUNT_BUDGET,
        );
      batches.set(batchId, { rows: new Set(sample.rows.map((c) => c.rowId)).size, more: sample.truncated });
    }
    return {
      ...page,
      page: await Promise.all(
        page.page.map(async (c) => ({
          ...c,
          author: (await ctx.db.get('members', c.by))?.name ?? 'Someone',
          batchRows: Math.max(1, batches.get(c.batchId)?.rows ?? 1),
          batchMore: batches.get(c.batchId)?.more ?? false,
        })),
      ),
    };
  },
});
export const undo = mutation({
  args: {
    databaseId: v.id('databases'),
    batchId: v.string(),
    cursor: v.optional(v.string()),
    undoId: v.string(),
    importId: v.optional(v.id('databaseImports')),
  },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId, 'edit');
    // A conversion writes the values it staged when it finishes, so a value put back now would be lost again.
    if (database.conversion) fail('conflict', 'A property is being converted. Try again when it finishes.');
    let importGroup: string | undefined;
    if (a.importId !== undefined) {
      const job = await ctx.db.get('databaseImports', a.importId);
      if (!job || job.workspaceId !== me.workspaceId || job.createdBy !== me._id || job.databaseId !== a.databaseId)
        fail('not_found', 'No such import');
      if (job.batchId !== a.batchId) fail('conflict', 'The import batch does not match');
      if (job.status !== 'failed' && job.status !== 'done') fail('conflict', 'Only a finished import can be undone');
      if (
        typeof job.importGroup !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(job.importGroup)
      )
        fail('conflict', 'This import has no reliable Undo provenance. Use row history instead.');
      importGroup = job.importGroup;
    }
    if (importGroup !== undefined) {
      if (!a.undoId || a.undoId === a.batchId) fail('conflict', 'Choose a new Undo ID for this import');
      const used = await ctx.db
        .query('databaseChanges')
        .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', a.databaseId).eq('batchId', a.undoId))
        .filter((q) => q.and(q.neq(q.field('undo'), true), q.neq(q.field('derived'), true)))
        .first();
      if (used) fail('conflict', 'Choose a new Undo ID for this import');
    }
    let restored = 0;
    if (importGroup === undefined && !a.cursor && !database.properties.some((p) => p.type === 'relation')) {
      const creations = await archiveCreatedRows(database._id, a.batchId, a.undoId, me._id, database.properties);
      restored = creations.restored;
      if (restored) await ctx.db.patch('databases', database._id, { rowCount: database.rowCount - restored });
      if (creations.complete) return { cursor: null, restored, conflicts: 0 };
    }
    const currentBatch = await ctx.db
      .query('databaseChanges')
      .withIndex('by_undoDatabaseId_and_batchId', (q) => q.eq('undoDatabaseId', a.databaseId).eq('batchId', a.batchId))
      .first();
    const changes = ctx.db.query('databaseChanges');
    const selected = currentBatch
      ? changes.withIndex('by_undoDatabaseId_and_batchId', (q) =>
          q.eq('undoDatabaseId', a.databaseId).eq('batchId', a.batchId),
        )
      : changes.withIndex('by_databaseId_and_batchId', (q) =>
          q.eq('databaseId', a.databaseId).eq('batchId', a.batchId),
        );
    const page = await selected.order('desc').paginate({ numItems: 500, cursor: a.cursor ?? null });
    let conflicts = 0;
    for (const c of page.page) {
      // Keep the page bounded to 500 history records, including records of a reused batch.
      if (importGroup !== undefined) {
        if (c.importGroup !== importGroup) continue;
        if (
          c.databaseId !== a.databaseId ||
          c.undoDatabaseId !== a.databaseId ||
          c.workspaceId !== me.workspaceId ||
          c.by !== me._id
        )
          fail('conflict', 'Import history provenance is invalid');
      }
      if (c.undoneBy || c.pending || c.derived) continue;
      const changedDatabase = c.databaseId === database._id ? database : await ctx.db.get('databases', c.databaseId);
      if (!changedDatabase) continue;
      if (!c.propertyId.startsWith('__')) {
        const property = changedDatabase.properties.find((p) => p.id === c.propertyId);
        try {
          if (!property) throw new Error();
          validateCell(property, c.before);
        } catch {
          if (c.before !== null || property?.type === 'title') {
            conflicts++;
            continue;
          }
        }
        // A later edit to this cell that still stands makes the value a different edit, even when it
        // has returned to the value this undo expects (0 -> 1 -> 2 -> 1). Undone and undo records do not count.
        const laterEdit = await ctx.db
          .query('databaseChanges')
          .withIndex('by_rowId', (q) => q.eq('rowId', c.rowId).gt('_creationTime', c._creationTime))
          .filter((q) =>
            q.and(
              q.eq(q.field('propertyId'), c.propertyId),
              importGroup === undefined
                ? q.neq(q.field('batchId'), a.batchId)
                : q.or(q.neq(q.field('importGroup'), importGroup), q.neq(q.field('batchId'), a.batchId)),
              importGroup === undefined
                ? q.neq(q.field('batchId'), a.undoId)
                : q.or(q.neq(q.field('batchId'), a.undoId), q.neq(q.field('undo'), true)),
              q.neq(q.field('undo'), true),
              q.neq(q.field('pending'), true),
              q.neq(q.field('derived'), true),
              q.eq(q.field('undoneBy'), undefined),
            ),
          )
          .first();
        if (laterEdit) {
          conflicts++;
          continue;
        }
      }
      const creation = await ctx.db
        .query('databaseChanges')
        .withIndex('by_rowId', (q) => q.eq('rowId', c.rowId))
        .filter((q) =>
          q.and(
            q.eq(q.field('batchId'), a.batchId),
            ...(importGroup === undefined ? [] : [q.eq(q.field('importGroup'), importGroup)]),
            q.eq(q.field('propertyId'), '__created'),
          ),
        )
        .first();
      if (creation) {
        const later = await ctx.db
          .query('databaseChanges')
          .withIndex('by_rowId', (q) => q.eq('rowId', c.rowId).gt('_creationTime', creation._creationTime))
          .filter((q) =>
            q.and(
              importGroup === undefined
                ? q.neq(q.field('batchId'), a.batchId)
                : q.or(q.neq(q.field('importGroup'), importGroup), q.neq(q.field('batchId'), a.batchId)),
              importGroup === undefined
                ? q.neq(q.field('batchId'), a.undoId)
                : q.or(
                    q.neq(q.field('batchId'), a.undoId),
                    q.neq(q.field('undoDatabaseId'), a.databaseId),
                    q.neq(q.field('by'), me._id),
                    q.neq(q.field('undo'), true),
                  ),
            ),
          )
          .first();
        if (later) {
          conflicts++;
          continue;
        }
      }
      const row = await ctx.db.get('databaseRows', c.rowId);
      if (!row) continue;
      if (importGroup !== undefined && (row.databaseId !== a.databaseId || row.workspaceId !== me.workspaceId))
        fail('conflict', 'Import history provenance is invalid');
      if (c.propertyId === '__created' && !row.archived && (await hasLaterRowWork(ctx, row))) {
        conflicts++;
        continue;
      }
      const current =
        c.propertyId === '__parent'
          ? (row.parentId ?? null)
          : c.propertyId === '__order'
            ? row.order
            : c.propertyId === '__archived'
              ? row.archived
              : c.propertyId === '__created'
                ? true
                : (row.values[c.propertyId] ?? null);
      if (JSON.stringify(current) !== JSON.stringify(c.after)) {
        conflicts++;
        continue;
      }
      // Fence this transaction's helper history without treating a timestamp as ownership.
      // Preserve any pre-existing future-dated records; a crowded reused ID safely refuses.
      const fenceId =
        importGroup === undefined
          ? undefined
          : await change(ctx, me, c.databaseId, row._id, c.propertyId, c.after, c.before, a.undoId, database._id, true);
      const fence = fenceId ? await ctx.db.get('databaseChanges', fenceId) : null;
      const helpersAfter = (after: Doc<'databaseChanges'>) =>
        ctx.db
          .query('databaseChanges')
          .withIndex('by_undoDatabaseId_and_batchId', (q) =>
            q.eq('undoDatabaseId', a.databaseId).eq('batchId', a.undoId).gte('_creationTime', after._creationTime),
          )
          .filter((q) => q.or(q.gt(q.field('_creationTime'), after._creationTime), q.gt(q.field('_id'), after._id)));
      const existingHelpers = fence ? await helpersAfter(fence).take(501) : [];
      if (existingHelpers.length > 500) fail('conflict', 'Choose a new Undo ID for this import');
      const existingHelperIds = new Set(existingHelpers.map((d) => d._id));
      if (c.propertyId === '__created') {
        if (!row.archived) {
          const { hierarchyUpdate } = await import('./databaseSubitems');
          await hierarchyUpdate(ctx, me, database, row, undefined, true, false, a.undoId);
          await ctx.db.patch('databaseRows', row._id, { archived: true });
          const d = (await ctx.db.get('databases', database._id))!;
          await ctx.db.patch('databases', database._id, { rowCount: d.rowCount - 1 });
        }
      } else if (c.propertyId === '__parent') {
        const { setParentFor } = await import('./databaseSubitems');
        await setParentFor(ctx, me, a.databaseId, row._id, c.before as Id<'databaseRows'> | null, a.undoId);
      } else if (c.propertyId === '__order') {
        const { hierarchyUpdate } = await import('./databaseSubitems');
        await hierarchyUpdate(ctx, me, database, row, c.before as number, undefined, undefined, a.undoId);
        await ctx.db.patch('databaseRows', row._id, { order: c.before });
      } else if (c.propertyId === '__archived') {
        await ctx.db.patch('databaseRows', row._id, { archived: c.before });
        const d = (await ctx.db.get('databases', database._id))!;
        await ctx.db.patch('databases', database._id, { rowCount: d.rowCount + (c.before ? -1 : 1) });
      } else {
        const values = { ...row.values, [c.propertyId]: c.before };
        await ctx.db.patch('databaseRows', row._id, {
          values,
          searchText: searchText(changedDatabase.properties, values),
          editedBy: me._id,
          editedAt: Date.now(),
        });
      }
      if (c.propertyId === '__created' && !row.archived) {
        const values = { ...row.values };
        for (const p of changedDatabase.properties.filter((p) => p.type === 'relation')) values[p.id] = [];
        await ctx.db.patch('databaseRows', row._id, { values });
        await clearIncoming(ctx, me, row._id, a.undoId, database._id);
      }
      const restoredRow = (await ctx.db.get('databaseRows', row._id))!;
      await syncRelations(ctx, me, changedDatabase, row._id, row.values, restoredRow.values, a.undoId);
      const restoredAt = Date.now();
      const restoredValues = automaticValues(
        changedDatabase,
        { ...restoredRow, editedBy: me._id, editedAt: restoredAt },
        restoredRow.values,
      );
      await ctx.db.patch('databaseRows', row._id, { values: restoredValues, editedBy: me._id, editedAt: restoredAt });
      if (row.pageId) {
        const title = changedDatabase.properties.find((p) => p.type === 'title')!;
        await ctx.db.patch('docs', row.pageId, {
          title: displayValue(restoredValues[title.id]),
          archived: restoredRow.archived,
        });
      }
      if (importGroup === undefined)
        await change(ctx, me, c.databaseId, row._id, c.propertyId, c.after, c.before, a.undoId, database._id, true);
      await ctx.db.patch('databaseChanges', c._id, { undoneBy: a.undoId });
      await refreshComputed(ctx, [row._id]);
      if (fence) {
        let after = fence;
        for (;;) {
          const helpers = await helpersAfter(after).order('asc').take(100);
          for (const helper of helpers) {
            after = helper;
            if (!existingHelperIds.has(helper._id) && !helper.undo)
              await ctx.db.patch('databaseChanges', helper._id, { undo: true });
          }
          if (helpers.length < 100) break;
        }
      }
      restored++;
    }
    return {
      cursor: page.isDone ? null : page.continueCursor,
      restored,
      conflicts,
    };
  },
});

export const changedRows = query({
  args: { databaseId: v.id('databases'), rowIds: v.array(v.id('databaseRows')), request: v.any() },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    if (a.rowIds.length > 500) fail('bad_request', 'Too many changed rows');
    const result = await queryFor(ctx, me, a.databaseId, {
      ...a.request,
      cursor: null,
      rowIds: a.rowIds,
      limit: Math.max(1, a.rowIds.length),
    });
    return { ...result, databaseState: { rowCount: database.rowCount, conversion: database.conversion } };
  },
});
export const update = mutation({
  args: {
    databaseId: v.id('databases'),
    name: v.optional(v.string()),
    icon: v.optional(v.string()),
    description: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { databaseId, ...change }) => {
    const { me, database } = await signed(ctx, databaseId);
    await updateDatabase(ctx, me, database, change);
    return null;
  },
});
/** Rename a database, or set its icon or description, as the app and the agent API both do it: with edit access to
 *  docs where it is. */
export async function updateDatabase(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  { name, icon, description }: { name?: string; icon?: string; description?: string },
) {
  await assertCanAt(ctx, me, database, 'docs', 'edit', 'database');
  const patch: Partial<Doc<'databases'>> = {};
  if (name !== undefined) {
    if (name.trim().length > DATABASE_NAME_MAX) fail('bad_request', `A database name is at most ${DATABASE_NAME_MAX} characters`);
    patch.name = name.trim() || 'Untitled database';
  }
  if (icon !== undefined) {
    if (icon.length > ICON_MAX) fail('bad_request', `A database icon is at most ${ICON_MAX} characters`);
    patch.icon = icon;
  }
  if (description !== undefined) {
    if (description.length > DATABASE_DESCRIPTION_MAX)
      fail('bad_request', `A database description is at most ${DATABASE_DESCRIPTION_MAX} characters`);
    patch.description = description;
  }
  await ctx.db.patch('databases', database._id, patch);
}
export const deleteView = mutation({
  args: { databaseId: v.id('databases'), viewId: v.id('databaseViews') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    await deleteViewFor(ctx, me, database, a.viewId);
    return null;
  },
});
export async function deleteViewFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  viewId: Id<'databaseViews'>,
) {
  const views = await viewsOf(ctx, database._id);
  const view = views.find((v) => v._id === viewId && visibleView(v, me));
  if (!view) fail('not_found', 'No such view');
  if (view.visibility !== 'personal') {
    await assertCanAt(ctx, me, database, 'docs', 'edit', 'shared view');
    if (views.filter((v) => v.visibility !== 'personal').length < 2) fail('bad_request', 'Keep at least one shared view');
  }
  await ctx.db.delete('databaseViews', viewId);
  await syncStoredComputed(ctx, database._id);
}

export const open = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const allViews = await viewsOf(ctx, a.databaseId);
    const views = allViews.filter((view) => visibleView(view, me));
    views.sort((a, b) => a.order - b.order);
    const config = (views[0]?.config ?? {}) as ViewConfig;
    const request = requestForView(
      database.properties,
      views[0]?.type ?? 'table',
      config,
      new Date().toISOString().slice(0, 10),
    );
    const initial = await queryFor(ctx, me, a.databaseId, request);
    const perms = await access(ctx, me).at(database);
    return {
      database,
      memberId: me._id,
      views,
      request,
      initial,
      canEdit: atLeast(perms.docs, 'edit'),
      canComment: atLeast(perms.docs, 'comment'),
    };
  },
});
