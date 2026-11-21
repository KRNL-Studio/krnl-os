import { v } from 'convex/values';
import { mutation, query, internalMutation, internalQuery, type QueryCtx, type MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, fail, requireMember } from './lib/access';
import { addFor, databaseFor, ensurePageFor } from './databases';
import { validateCell, validateValues } from './lib/databaseValues';
import { parseCell, type Values, type Property } from '../shared/databases';
import { callerKey, sha256 } from './keys';
import { formLimiter, roomToday } from './databaseFormLimits';
import { FORM_DAILY_DEFAULT, FORM_DAILY_MAX, FORM_TEXT_LIMIT } from '../shared/databaseFormHtml';
import { notify } from './lib/notify';
import { presetRelations, restrictedRelations, visibleRelationValues } from './lib/databaseRelations';
import { validPresets } from './databaseTemplates';

export type FormField = { propertyId: string; label: string; help: string; required: boolean };
const field = v.object({ propertyId: v.string(), label: v.string(), help: v.string(), required: v.boolean() });
const publicTypes = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone',
];
async function signed(ctx: QueryCtx | MutationCtx, databaseId: Id<'databases'>, edit = false) {
  const database = await ctx.db.get('databases', databaseId);
  if (!database) fail('not_found', 'No such database');
  const me = await requireMember(ctx, database.workspaceId);
  return { me, database: await databaseFor(ctx, me, databaseId, edit ? 'edit' : 'view') };
}
export async function listFormsFor(ctx: QueryCtx | MutationCtx, me: Doc<'members'>, databaseId: Id<'databases'>) {
  await databaseFor(ctx, me, databaseId);
  return ctx.db
    .query('databaseForms')
    .withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId))
    .take(50);
}
export const list = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const hidden = await restrictedRelations(ctx, me, database.properties);
    return (await listFormsFor(ctx, me, a.databaseId)).map((f) => ({ ...f, defaults: visibleRelationValues(f.defaults, hidden) }));
  },
});
export const save = mutation({
  args: {
    databaseId: v.id('databases'),
    formId: v.optional(v.id('databaseForms')),
    name: v.string(),
    fields: v.array(field),
    defaults: v.any(),
    thankYou: v.string(),
    redirect: v.optional(v.string()),
    dailyLimit: v.optional(v.number()),
  },
  returns: v.id('databaseForms'),
  handler: async (ctx, { databaseId, ...a }) => {
    const { me, database } = await signed(ctx, databaseId, true);
    return saveFormFor(ctx, me, database, a);
  },
});
export type FormInput = {
  formId?: Id<'databaseForms'>;
  name: string;
  fields: FormField[];
  defaults: Values;
  thankYou: string;
  redirect?: string;
  dailyLimit?: number;
};
/** Makes or changes a form. It starts unpublished: publishing it is a person's to do. Needs edit access, which the
 *  caller has checked. */
export async function saveFormFor(ctx: MutationCtx, me: Doc<'members'>, database: Doc<'databases'>, a: FormInput) {
  if (
    !a.name.trim() ||
    a.name.length > 100 ||
    a.fields.length > 100 ||
    new Set(a.fields.map((f) => f.propertyId)).size !== a.fields.length ||
    a.thankYou.length > 2000
  )
    fail('bad_request', 'Invalid form');
  for (const f of a.fields) {
    const p = database.properties.find((p) => p.id === f.propertyId);
    if (!p || !publicTypes.includes(p.type) || !f.label.trim() || f.label.length > 200 || f.help.length > 1000)
      fail('bad_request', 'Invalid form field');
  }
  if (a.fields.some((f) => Object.prototype.hasOwnProperty.call(a.defaults ?? {}, f.propertyId)))
    fail('bad_request', 'Defaults belong to hidden properties');
  const hidden = await restrictedRelations(ctx, me, database.properties);
  const defaults = a.defaults && typeof a.defaults === 'object' && !Array.isArray(a.defaults) ? visibleRelationValues(a.defaults, hidden) : a.defaults;
  validateValues(database.properties, defaults);
  if (
    database.properties.some((p) => {
      const preset = defaults[p.id];
      return p.type === 'files' && Array.isArray(preset) && preset.length > 0;
    })
  )
    fail('bad_request', 'Forms cannot preset files');
  if (a.redirect) {
    try {
      if (!['http:', 'https:'].includes(new URL(a.redirect).protocol) || a.redirect.length > 2000) throw new Error();
    } catch {
      fail('bad_request', 'Use an http or https redirect');
    }
  }
  if (
    a.dailyLimit !== undefined &&
    (!Number.isInteger(a.dailyLimit) || a.dailyLimit < 1 || a.dailyLimit > FORM_DAILY_MAX)
  )
    fail('bad_request', `Allow between 1 and ${FORM_DAILY_MAX.toLocaleString('en-GB')} responses a day`);
  const patch = {
    name: a.name.trim(),
    fields: a.fields,
    defaults,
    thankYou: a.thankYou || 'Thank you. Your response has been received.',
    redirect: a.redirect || undefined,
  };
  const dailyLimit = a.dailyLimit;
  const forms = await listFormsFor(ctx, me, database._id);
  if (a.formId) {
    const form = forms.find((f) => f._id === a.formId) ?? fail('not_found', 'No such form');
    // Restricted defaults are omitted by the editor. Keep them as they were saved.
    const kept = Object.fromEntries(Object.entries(form.defaults ?? {}).filter(([id]) => hidden.has(id)));
    await ctx.db.patch('databaseForms', form._id, { ...patch, defaults: { ...defaults, ...kept }, dailyLimit: dailyLimit ?? form.dailyLimit });
    await ctx.db.patch('members', form.actorId, { name: `Form: ${patch.name}` });
    return form._id;
  }
  if (forms.length >= 50) fail('bad_request', 'Use at most 50 forms');
  const actorId = await ctx.db.insert('members', {
    workspaceId: me.workspaceId,
    name: `Form: ${patch.name}`,
    kind: 'agent',
    role: 'member',
  });
  return ctx.db.insert('databaseForms', {
    workspaceId: me.workspaceId,
    databaseId: database._id,
    ...patch,
    dailyLimit,
    enabled: false,
    actorId,
  });
}
export const publish = mutation({
  args: {
    databaseId: v.id('databases'),
    formId: v.id('databaseForms'),
    enabled: v.boolean(),
    regenerate: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me } = await signed(ctx, a.databaseId, true);
    if (me.kind !== 'human') fail('forbidden', 'Only a person can publish a form');
    const form =
      (await listFormsFor(ctx, me, a.databaseId)).find((f) => f._id === a.formId) ?? fail('not_found', 'No such form');
    const token =
      a.regenerate || !form.token
        ? crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
        : form.token;
    await ctx.db.patch('databaseForms', form._id, {
      enabled: a.enabled,
      token,
      tokenHash: await sha256(token),
      publishedBy: me._id,
    });
    return null;
  },
});
export const remove = mutation({
  args: { databaseId: v.id('databases'), formId: v.id('databaseForms') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId, true);
    await removeFormFor(ctx, me, database, a.formId);
    return null;
  },
});
export async function removeFormFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  database: Doc<'databases'>,
  formId: Id<'databaseForms'>,
) {
  const form =
    (await listFormsFor(ctx, me, database._id)).find((f) => f._id === formId) ?? fail('not_found', 'No such form');
  await ctx.db.delete('databaseForms', form._id);
  await ctx.db.patch('members', form.actorId, { removed: true });
}
export const watch = mutation({
  args: { databaseId: v.id('databases'), watching: v.boolean() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    const watchers = (database.watchers ?? []).filter((id) => id !== me._id);
    if (a.watching) watchers.push(me._id);
    if (watchers.length > 1000) fail('bad_request', 'Watcher limit reached');
    await ctx.db.patch('databases', a.databaseId, { watchers });
    return null;
  },
});
async function active(ctx: QueryCtx | MutationCtx, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = await sha256(token);
  const form = await ctx.db
    .query('databaseForms')
    .withIndex('by_tokenHash', (q) => q.eq('tokenHash', hash))
    .unique();
  if (!form || !form.enabled || !form.publishedBy) return null;
  const database = await ctx.db.get('databases', form.databaseId);
  const publisher = await ctx.db.get('members', form.publishedBy);
  if (
    !database ||
    database.archived ||
    !publisher ||
    publisher.removed ||
    publisher.workspaceId !== database.workspaceId ||
    !(await access(ctx, publisher).can(database, 'docs', 'edit'))
  )
    return null;
  // A question whose property was deleted or changed type is left out, and so is a default the schema no
  // longer accepts, so one schema change cannot take the whole form down.
  const fields = form.fields.filter((f) => liveField(database.properties, f));
  const defaults = validPresets(database.properties, form.defaults, (v) => v);
  return { form: { ...form, fields, defaults }, database, publisher };
}
export const liveField = (properties: Property[], f: FormField) =>
  properties.some((p) => p.id === f.propertyId && publicTypes.includes(p.type));
export const publicForm = internalQuery({
  args: { token: v.string() },
  returns: v.any(),
  handler: async (ctx, a) => {
    const current = await active(ctx, a.token);
    if (!current) return null;
    const { form, database } = current;
    return {
      name: form.name,
      thankYou: form.thankYou,
      redirect: form.redirect,
      fields: form.fields.map((f) => {
        const p: Property = database.properties.find((p) => p.id === f.propertyId)!;
        return {
          ...f,
          type: p.type,
          options: p.settings?.options?.map((o) => ({ id: o.id, name: o.name })),
          min: p.settings?.min,
          max: p.settings?.max,
        };
      }),
    };
  },
});
/** A hit on the bot trap. It is counted for the form on its own and never touches the budgets people share. */
export const trap = internalMutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const current = await active(ctx, a.token);
    if (current) await formLimiter.limit(ctx, 'formTrapped', { key: current.form._id });
    return null;
  },
});
export const attempt = internalMutation({
  args: { token: v.string() },
  returns: v.union(v.literal('ok'), v.literal('limited'), v.literal('unavailable')),
  handler: async (ctx, a) => {
    const current = await active(ctx, a.token);
    if (!current) return 'unavailable' as const;
    // Keyed by the address the transport reports (server/clientAddress.ts). A forwarded header the
    // caller typed would let one sender rotate through as many buckets as it likes.
    const ip = await formLimiter.limit(ctx, 'formIP', { key: await callerKey(ctx) });
    const form = await formLimiter.limit(ctx, 'formTotal', { key: current.form._id });
    return ip.ok && form.ok ? ('ok' as const) : ('limited' as const);
  },
});
export const submit = internalMutation({
  args: { token: v.string(), values: v.any() },
  returns: v.any(),
  handler: async (ctx, a) => {
    // A form disabled or unpublished since the page loaded must not report a saved response.
    const current = await active(ctx, a.token);
    if (!current) fail('not_found', 'This form is no longer available');
    const { form, database, publisher } = current;
    if (!a.values || typeof a.values !== 'object' || Array.isArray(a.values) || Object.keys(a.values).length > 100)
      return { invalid: true as const };
    const values: Values = {};
    const errors: Record<string, string> = {};
    // Only the form's own questions are read. An answer to one that was removed since the page loaded, or
    // to a property the form never showed, is left out; it cannot reach a hidden property.
    for (const f of form.fields) {
      const p: Property = database.properties.find((p) => p.id === f.propertyId)!;
      const raw = Object.prototype.hasOwnProperty.call(a.values, f.propertyId) ? a.values[f.propertyId] : undefined;
      const empty =
        raw === undefined ||
        raw === null ||
        raw === '' ||
        (typeof raw === 'string' && !raw.trim()) ||
        (Array.isArray(raw) && raw.length === 0);
      if (empty && f.required) errors[p.id] = 'Please answer this question.';
      if (empty) continue;
      const longest = p.type === 'text' ? FORM_TEXT_LIMIT : 2000;
      if (typeof raw === 'string' && raw.length > longest) {
        errors[p.id] = `Use at most ${longest.toLocaleString('en-GB')} characters.`;
        continue;
      }
      try {
        values[p.id] = validateCell(p, typeof raw === 'string' ? parseCell(raw, p) : raw);
      } catch {
        errors[p.id] =
          (
            {
              number: 'Enter a number within the allowed range.',
              phone: 'Enter a valid phone number.',
              email: 'Enter a valid email address.',
              url: 'Enter a full http or https link.',
              date: 'Enter a valid date.',
              select: 'Choose an available option.',
              status: 'Choose an available option.',
              multi_select: 'Choose available options.',
            } as Record<string, string>
          )[p.type] ?? 'Please check this answer.';
      }
    }
    if (Object.keys(errors).length) return { errors };
    const defaults = await presetRelations(ctx, publisher, database.properties, form.defaults);
    validateValues(database.properties, { ...values, ...defaults });
    // The day's allowance is used up only by a response that is saved: anything that throws below rolls
    // this back with the rest.
    if (!(await roomToday(ctx, form._id, form.dailyLimit ?? FORM_DAILY_DEFAULT))) return { full: true as const };
    await formLimiter.limit(ctx, 'formDaily', { key: form._id });
    const result = await addFor(
      ctx,
      publisher,
      database._id,
      [{ ...values, ...defaults }],
      undefined,
      undefined,
      undefined,
      form.actorId,
    );
    const pageId = await ensurePageFor(ctx, publisher, database._id, result.ids[0]);
    await ctx.db.patch('docs', pageId, { createdBy: form.actorId, updatedBy: form.actorId });
    for (const id of database.watchers ?? []) {
      const watcher = await ctx.db.get('members', id);
      if (
        watcher &&
        !watcher.removed &&
        watcher.workspaceId === database.workspaceId &&
        (await access(ctx, watcher).can(database, 'docs', 'view'))
      )
        await notify(ctx, id, {
          workspaceId: database.workspaceId,
          kind: 'form_response',
          actorId: form.actorId,
          title: `New response to ${form.name}`,
          docId: pageId,
        });
    }
    return null;
  },
});

export const watching = query({
  args: { databaseId: v.id('databases') },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const { me, database } = await signed(ctx, a.databaseId);
    return (database.watchers ?? []).includes(me._id);
  },
});
