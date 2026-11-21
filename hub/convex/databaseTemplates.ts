import { v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { takeVisible } from './lib/scan';
import type { Doc, Id } from './_generated/dataModel';
import { databaseFor, ensurePageFor, references } from './databases';
import { fail, requireMember } from './lib/access';
import { validateValues } from './lib/databaseValues';
import { liveDocument, initializeDocument } from './prosemirror';
import { blocksNode } from './lib/document';
import { automatic, type Property, type Values } from '../shared/databases';
import { copyStoredFile } from '../server/engine/runtime';
import { fileId } from './knowledgeRestore';

type Ctx = QueryCtx | MutationCtx;
// A token is a whole word: it starts the text or follows a space, so sales@meta.com is an address, not a token.
const TOKEN = /(^|\s)@(today|now|me)(?=$|[\s,;:!?)])/g;
/** Whether text holds @today, @now or @me, which a template fills in when it is used. */
export const hasToken = (text: string) => new RegExp(TOKEN.source).test(text);
export function resolveTemplateValues(values: Values, me: Doc<'members'>, now = Date.now()): Values {
  const today = new Date(now).toISOString().slice(0, 10);
  const replace = (value: unknown): unknown => {
    if (value === '@me') return me.name;
    if (typeof value === 'string')
      return value.replace(TOKEN, (_, lead: string, token: string) => {
        if (token === 'me') return `${lead}${me.name}`;
        return `${lead}${token === 'today' ? today : new Date(now).toISOString()}`;
      });
    if (Array.isArray(value)) return value.map((v) => (v === '@me' ? me._id : replace(v)));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replace(v)]));
    return value;
  };
  return replace(values) as Values;
}
/**
 * Keeps the preset values that the schema still accepts. Deleted properties, changed types and removed
 * options drop out, so a template or form default cannot block every row it is used for.
 * `expand` runs before validation, as it does when a row is created from a template.
 */
export function validPresets(properties: Property[], values: Values, expand: (values: Values) => Values): Values {
  const out: Values = {};
  for (const [id, value] of Object.entries(values ?? {})) {
    const property = properties.find((p) => p.id === id);
    if (!property || automatic(property.type)) continue;
    // Relations and files are resolved and checked against the row when it is written.
    if (['relation', 'files'].includes(property.type)) {
      out[id] = value;
      continue;
    }
    try {
      validateValues([property], expand({ [id]: value }));
      out[id] = value;
    } catch {
      /* The schema no longer accepts this preset value. */
    }
  }
  return out;
}
/** Runs after a schema change, in the same transaction, for the database's templates and public form defaults. */
export async function prunePresets(ctx: MutationCtx, me: Doc<'members'>, databaseId: Id<'databases'>, properties: Property[]) {
  const templates = await ctx.db
    .query('databaseTemplates')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
    .take(100);
  for (const template of templates) {
    const values = validPresets(properties, template.values, (v) => resolveTemplateValues(v, me));
    if (JSON.stringify(values) !== JSON.stringify(template.values))
      await ctx.db.patch('databaseTemplates', template._id, { values });
  }
  const forms = await ctx.db
    .query('databaseForms')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
    .take(50);
  const { liveField } = await import('./databaseForms');
  for (const form of forms) {
    const defaults = validPresets(properties, form.defaults, (v) => v);
    const fields = form.fields.filter((f) => liveField(properties, f));
    if (JSON.stringify(defaults) !== JSON.stringify(form.defaults) || fields.length !== form.fields.length)
      await ctx.db.patch('databaseForms', form._id, { defaults, fields });
  }
}
export async function listTemplatesFor(ctx: Ctx, me: Doc<'members'>, databaseId: Id<'databases'>) {
  await databaseFor(ctx, me, databaseId);
  const rows = await ctx.db
    .query('databaseTemplates')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
    .take(100);
  return rows.sort((a, b) => a.order - b.order);
}
export async function templateFor(ctx: Ctx, me: Doc<'members'>, database: Doc<'databases'>, name?: string) {
  if (name === '') return null;
  if (name !== undefined) {
    const rows = await listTemplatesFor(ctx, me, database._id);
    return rows.find((t) => t.name === name) ?? fail('not_found', 'No such template');
  }
  const template = database.defaultTemplateId
    ? await ctx.db.get('databaseTemplates', database.defaultTemplateId)
    : null;
  return template?.databaseId === database._id ? template : null;
}
async function copyBody(ctx: MutationCtx, me: Doc<'members'>, source: Id<'docs'>, target: Id<'docs'>) {
  const document = (await liveDocument(ctx, source)).doc;
  const copied = new Map<string, string>();
  const { rows: files, truncated } = await takeVisible(
    ctx.db.query('docMedia').withIndex('by_docId', (q) => q.eq('docId', source)),
    500,
    (f) => !f.removedAt,
  );
  if (truncated) fail('bad_request', 'Too many template attachments');
  for (const file of files) {
    const storageId = (await copyStoredFile(file.storageId, { workspaceId: me.workspaceId, owner: me._id })) as Id<'_storage'>;
    await ctx.db.insert('docMedia', {
      docId: target,
      workspaceId: me.workspaceId,
      storageId,
      createdBy: me._id,
      name: file.name,
      size: file.size,
      contentType: file.contentType,
    });
    copied.set(file.storageId, storageId);
  }
  // A download link becomes the copy's own link, without the source's path and token (KOB-443).
  let content = JSON.stringify(document.toJSON(), (key: string, value: unknown) => {
    if ((key !== 'url' && key !== 'href') || typeof value !== 'string') return value;
    const id = fileId(value);
    const copy = id && copied.get(id);
    return copy ? `atlas://file/${copy}` : value;
  });
  // Any other text that names a source file names the copy, so the page never shows a file it does not hold.
  for (const [old, copy] of copied)
    for (const prefix of ['atlas://file/', 'storageId=']) content = content.split(`${prefix}${old}`).join(`${prefix}${copy}`);
  return { content, copied };
}
export function copyFileValues(properties: Property[], values: Values, copied: Map<string, string>): Values {
  const out = { ...values };
  for (const p of properties)
    if (p.type === 'files' && Array.isArray(out[p.id]))
      out[p.id] = (out[p.id] as string[]).map((id) => copied.get(id) ?? id);
  return out;
}
export async function copyTemplatePage(
  ctx: MutationCtx,
  me: Doc<'members'>,
  databaseId: Id<'databases'>,
  rowId: Id<'databaseRows'>,
  source: Id<'docs'>,
) {
  const pageId = await ensurePageFor(ctx, me, databaseId, rowId);
  const { commitPreparedDocument, settleEdits } = await import('./prosemirror');
  await settleEdits(ctx, pageId);
  const current = await liveDocument(ctx, pageId);
  const doc = (await ctx.db.get('docs', pageId))!;
  const body = await copyBody(ctx, me, source, pageId);
  await commitPreparedDocument(ctx, me, {
    docId: pageId,
    content: body.content,
    baseVersion: current.version,
    expectedRevision: doc.revision,
    reason: 'database template',
  });
  return body.copied;
}
async function signed(ctx: Ctx, databaseId: Id<'databases'>, edit = false) {
  const database = await ctx.db.get('databases', databaseId);
  if (!database) fail('not_found', 'No such database');
  const me = await requireMember(ctx, database.workspaceId);
  return { me, database: await databaseFor(ctx, me, databaseId, edit ? 'edit' : 'view') };
}
export const list = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const { restrictedRelations, visibleRelationValues } = await import('./lib/databaseRelations');
    const hidden = await restrictedRelations(ctx, me, database.properties);
    return (await listTemplatesFor(ctx, me, a.databaseId)).map((t) => ({ ...t, values: visibleRelationValues(t.values, hidden) }));
  },
});
export const save = mutation({
  args: {
    databaseId: v.id('databases'),
    templateId: v.optional(v.id('databaseTemplates')),
    name: v.string(),
    values: v.any(),
  },
  returns: v.id('databaseTemplates'),
  handler: async (ctx, { databaseId, ...a }) => {
    const { me, database } = await signed(ctx, databaseId, true);
    return await saveTemplateFor(ctx, me, database, a);
  },
});
/** Make a template, or change one, as the app and the agent API both do it. `values` are presets by property id, and
 *  may hold @today, @now and @me. */
export async function saveTemplateFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  a: { templateId?: Id<'databaseTemplates'>; name: string; values: Values },
) {
  await databaseFor(ctx, me, database._id, 'edit');
  const rows = await listTemplatesFor(ctx, me, database._id);
  const name = a.name.trim();
  if (!name || name.length > 100 || rows.some((r) => r._id !== a.templateId && r.name === name))
    fail('bad_request', 'Use a unique template name');
  // A name that is another template's ID could be read as either, and once had the other deleted in its place.
  const taken = rows.find((r) => r._id === name && r._id !== a.templateId);
  if (taken) fail('bad_request', `${name} is the ID of the template ${taken.name}. Give this template another name.`);
  const values = validateValues(database.properties, resolveTemplateValues(a.values, me));
  const existing = a.templateId
    ? (rows.find((r) => r._id === a.templateId) ?? fail('not_found', 'No such template'))
    : undefined;
  await references(ctx, me, database.properties, values, existing?.pageId);
  if (a.templateId) {
    const template = existing!;
    await ctx.db.patch('databaseTemplates', template._id, { name, values: a.values });
    if (template.pageId) await ctx.db.patch('docs', template.pageId, { title: name });
    return template._id;
  }
  if (rows.length >= 100) fail('bad_request', 'Use at most 100 templates');
  const templateId = await ctx.db.insert('databaseTemplates', {
    workspaceId: me.workspaceId,
    databaseId: database._id,
    name,
    values: a.values,
    order: rows.length,
  });
  const pageId = await ctx.db.insert('docs', {
    workspaceId: me.workspaceId,
    projectId: database.projectId,
    folderId: database.folderId,
    databaseTemplateId: templateId,
    title: name,
    markdown: '',
    createdBy: me._id,
    updatedBy: me._id,
    updatedAt: Date.now(),
    archived: false,
  });
  await ctx.db.patch('databaseTemplates', templateId, { pageId });
  await initializeDocument(ctx, pageId, me._id, JSON.stringify(blocksNode([]).toJSON()));
  return templateId;
}
export const configure = mutation({
  args: {
    databaseId: v.id('databases'),
    order: v.optional(v.array(v.id('databaseTemplates'))),
    defaultId: v.optional(v.union(v.id('databaseTemplates'), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, { databaseId, ...a }) => {
    const { me, database } = await signed(ctx, databaseId, true);
    await configureTemplatesFor(ctx, me, database, a);
    return null;
  },
});
/** Set a database's default template, or the order of its templates, as the app and the agent API both do it. */
export async function configureTemplatesFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  a: { order?: Id<'databaseTemplates'>[]; defaultId?: Id<'databaseTemplates'> | null },
) {
  await databaseFor(ctx, me, database._id, 'edit');
  const rows = await listTemplatesFor(ctx, me, database._id);
  if (a.defaultId !== undefined) {
    if (a.defaultId && !rows.some((r) => r._id === a.defaultId)) fail('not_found', 'No such template');
    await ctx.db.patch('databases', database._id, { defaultTemplateId: a.defaultId ?? undefined });
  }
  if (a.order) {
    if (
      a.order.length !== rows.length ||
      new Set(a.order).size !== rows.length ||
      a.order.some((id) => !rows.some((r) => r._id === id))
    )
      fail('bad_request', 'Order every template once');
    for (const [order, id] of a.order.entries()) await ctx.db.patch('databaseTemplates', id, { order });
  }
}
export const duplicate = mutation({
  args: { databaseId: v.id('databases'), templateId: v.id('databaseTemplates') },
  returns: v.id('databaseTemplates'),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId, true);
    return await duplicateTemplateFor(ctx, me, database, a.templateId);
  },
});
/** Copy a template, its page and the files on it, as the app and the agent API both do it. */
export async function duplicateTemplateFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  templateId: Id<'databaseTemplates'>,
) {
  await databaseFor(ctx, me, database._id, 'edit');
  const rows = await listTemplatesFor(ctx, me, database._id);
  const source = rows.find((r) => r._id === templateId) ?? fail('not_found', 'No such template');
  if (rows.length >= 100) fail('bad_request', 'Use at most 100 templates');
  let name = `${source.name.slice(0, 85)} copy`;
  for (let i = 2; rows.some((r) => r.name === name); i++) name = `${source.name.slice(0, 85)} copy ${i}`;
  const id = await ctx.db.insert('databaseTemplates', {
    workspaceId: me.workspaceId,
    databaseId: database._id,
    name,
    values: source.values,
    order: rows.length,
  });
  if (source.pageId) {
    const doc = (await ctx.db.get('docs', source.pageId))!;
    const pageId = await ctx.db.insert('docs', {
      workspaceId: me.workspaceId,
      projectId: doc.projectId,
      folderId: doc.folderId,
      databaseTemplateId: id,
      title: name,
      markdown: '',
      createdBy: me._id,
      updatedBy: me._id,
      updatedAt: Date.now(),
      archived: false,
    });
    await ctx.db.patch('databaseTemplates', id, { pageId });
    const body = await copyBody(ctx, me, source.pageId, pageId);
    await initializeDocument(ctx, pageId, me._id, body.content);
    await ctx.db.patch('databaseTemplates', id, {
      values: copyFileValues(database.properties, source.values, body.copied),
    });
  }
  return id;
}
export const remove = mutation({
  args: { databaseId: v.id('databases'), templateId: v.id('databaseTemplates') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId, true);
    await removeTemplateFor(ctx, me, database, a.templateId);
    return null;
  },
});
/** Delete a template, as the app and the agent API both do it. Its page is archived. */
export async function removeTemplateFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  templateId: Id<'databaseTemplates'>,
) {
  await databaseFor(ctx, me, database._id, 'edit');
  const template =
    (await listTemplatesFor(ctx, me, database._id)).find((r) => r._id === templateId) ??
    fail('not_found', 'No such template');
  if (database.defaultTemplateId === template._id)
    await ctx.db.patch('databases', database._id, { defaultTemplateId: undefined });
  if (template.pageId) await ctx.db.patch('docs', template.pageId, { archived: true });
  await ctx.db.delete('databaseTemplates', template._id);
}
