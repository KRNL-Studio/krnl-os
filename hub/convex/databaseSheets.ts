import { v } from 'convex/values';
import { action, internalAction, internalMutation, type MutationCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { fail, REVOKED_CONNECTION, requireMember } from './lib/access';
import { agentGrantLive } from './mcpOAuth';
import { agentFor, remoteMember } from './agentApi';
import { limiter } from './agentLimits';
import { addFor, databaseFor, propertiesFor } from './databases';
import { validateValues } from './lib/databaseValues';
import { resolveRelations } from './lib/databaseRelations';
import { automatic, stableSerialize, type Property, type Values } from '../shared/databases';
import { csvValues, inferredProperty, readCsv } from '../shared/databaseCsv';
import { databaseRowsFor } from '../server/engine/runtime';
import { SheetError, sheetCsv, sheetTabs, type SheetTab } from '../server/googleSheets';
import { sha256 } from './keys';

const callerArgs = {
  database: v.string(),
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  mcpTokenHash: v.optional(v.string()),
  grantTokenHash: v.optional(v.string()),
};
type Caller = { database: string; tokenHash?: string; agent?: string; mcpTokenHash?: string; grantTokenHash?: string };
type Args = Record<string, unknown>;
function string(value: unknown, label: string, max = 200) {
  if (typeof value !== 'string' || !value.length || value.length > max) fail('bad_request', `Invalid ${label}`);
  return value;
}
async function context(ctx: MutationCtx, req: Caller) {
  if (req.mcpTokenHash && (req.tokenHash || req.agent)) fail('forbidden', 'Use one caller credential');
  if (req.grantTokenHash !== undefined && (!req.tokenHash || !(await agentGrantLive(ctx, req.grantTokenHash, req.tokenHash)))) fail('forbidden', REVOKED_CONNECTION);
  const id = ctx.db.normalizeId('databases', req.database);
  const found = id ? await ctx.db.get('databases', id) : null;
  if (!found) fail('not_found', 'No such database');
  const me = req.mcpTokenHash
    ? await remoteMember(ctx, req.mcpTokenHash, 'db_import_sheet', {}, true)
    : req.tokenHash
      ? (await agentFor(ctx, req.tokenHash, req.agent ?? '')).me
      : await requireMember(ctx, found.workspaceId);
  return { me, database: await databaseFor(ctx, me, found._id, 'edit') };
}
export const authorize = internalMutation({
  args: callerArgs,
  returns: v.null(),
  handler: async (ctx, req) => {
    const { me } = await context(ctx, req);
    const { ok, retryAfter } = await limiter.limit(ctx, 'sheetFetch', { key: me._id });
    if (!ok)
      fail(
        'rate_limited',
        `Too many sheet requests; try again in ${Math.max(1, Math.ceil((retryAfter ?? 1000) / 1000))}s`,
      );
    return null;
  },
});
async function fetchSource<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (e) {
    if (e instanceof SheetError) fail(e.code, e.message);
    throw e;
  }
}
function csvInput<T>(parse: () => T) {
  try {
    return parse();
  } catch (e) {
    fail('bad_request', e instanceof Error ? e.message : 'Invalid CSV');
  }
}
/** Fetching runs outside a transaction; rowsAdd still checks normal edit access per batch. */
export const load = action({
  args: {
    databaseId: v.id('databases'),
    link: v.string(),
    tab: v.optional(v.string()),
    tabsOnly: v.optional(v.boolean()),
  },
  returns: v.any(),
  handler: async (ctx, a): Promise<{ id: string; gid: string; csv?: string; tabs?: SheetTab[]; note?: string }> => {
    await ctx.runMutation(internal.databaseSheets.authorize, { database: a.databaseId });
    if (a.tabsOnly) return fetchSource(() => sheetTabs(a.link));
    return fetchSource(() => sheetCsv(a.link, a.tab));
  },
});

export const call = internalAction({
  args: {
    tokenHash: v.optional(v.string()),
    agent: v.optional(v.string()),
    mcpTokenHash: v.optional(v.string()),
    grantTokenHash: v.optional(v.string()),
    args: v.any(),
  },
  returns: v.any(),
  handler: async (ctx, req): Promise<unknown> => {
    if (!req.tokenHash && !req.mcpTokenHash) fail('unauthorized', 'A caller credential is required');
    if (!req.args || typeof req.args !== 'object' || Array.isArray(req.args))
      fail('bad_request', 'args must be an object');
    const a = req.args as Args;
    const caller = {
      tokenHash: req.tokenHash,
      agent: req.agent,
      mcpTokenHash: req.mcpTokenHash,
      ...(req.grantTokenHash !== undefined ? { grantTokenHash: req.grantTokenHash } : {}),
      database: string(a.database, 'database'),
    };
    const link = string(a.sheet_link, 'sheet link', 2000);
    const tab = a.tab === undefined ? undefined : string(a.tab, 'tab');
    await ctx.runMutation(internal.databaseSheets.authorize, caller);
    const sheet = await fetchSource(() => sheetCsv(link, tab));
    return ctx.runMutation(internal.databaseSheets.apply, { ...caller, args: a, sheet });
  },
});

export const apply = internalMutation({
  args: { ...callerArgs, args: v.any(), sheet: v.object({ id: v.string(), gid: v.string(), csv: v.string() }) },
  returns: v.any(),
  handler: async (ctx, req) => {
    // Re-resolve credentials and permissions after the network request, including confirmations.
    const { me, database } = await context(ctx, req);
    const a = req.args as Args;
    for (const name of ['create_properties', 'dry_run'])
      if (a[name] !== undefined && typeof a[name] !== 'boolean') fail('bad_request', `${name} must be a boolean`);
    const sourceHash = await sha256(req.sheet.csv);
    const pageCursor =
      a.cursor === undefined ? undefined : /^(\d{1,5}):([a-f0-9]{64})$/.exec(string(a.cursor, 'cursor'));
    if (a.cursor !== undefined && !pageCursor) fail('bad_request', 'Invalid import cursor');
    if (pageCursor && pageCursor[2] !== sourceHash)
      fail('conflict', 'The sheet changed between batches. Start a new import.');
    const offset = pageCursor ? Number(pageCursor[1]) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % 500) fail('bad_request', 'Invalid import cursor');
    const csv = csvInput(() => readCsv(req.sheet.csv));
    if (offset >= csv.records.length && offset !== 0) fail('bad_request', 'Import cursor is past the last row');
    const properties = [...database.properties];
    const fresh: Property[] = [];
    const unknownColumns: string[] = [];
    const mapping: (Property | null)[] = [];
    for (const [i, name] of csv.headers.entries()) {
      const existing = properties.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        if (automatic(existing.type)) fail('bad_request', `${name} is an automatic property and cannot be imported`);
        mapping.push(existing);
      } else {
        unknownColumns.push(name);
        if (a.create_properties === true) {
          const id = `p_sheet_${(await sha256(`${database._id}:${name.toLowerCase()}`)).slice(0, 24)}`;
          if (properties.some((p) => p.id === id))
            fail('conflict', 'An imported property ID conflicts with the schema');
          const property = inferredProperty(
            name,
            csv.records.map((r) => r[i] ?? ''),
            id,
          );
          properties.push(property);
          fresh.push(property);
          mapping.push(property);
        } else mapping.push(null);
      }
    }
    if (!mapping.some(Boolean))
      fail(
        'bad_request',
        `No columns match the database. Unknown columns: ${unknownColumns.join(', ')}. Use create_properties to add them.`,
      );
    const key =
      a.key_property === undefined
        ? undefined
        : properties.find(
            (p) =>
              p.id === a.key_property || p.name.toLowerCase() === string(a.key_property, 'key property').toLowerCase(),
          );
    if (
      a.key_property !== undefined &&
      (!key ||
        automatic(key.type) ||
        ['files', 'person', 'multi_select', 'relation'].includes(key.type) ||
        !mapping.some((p) => p?.id === key.id))
    )
      fail('bad_request', 'Choose an imported key property');
    const members = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', me.workspaceId))
      .take(1000);
    const rows: Values[] = [];
    for (const record of csv.records.slice(offset, offset + 500)) {
      const values = csvInput(() => csvValues(record, mapping));
      for (const p of mapping)
        if (p?.type === 'person' && Array.isArray(values[p.id]))
          values[p.id] = (values[p.id] as string[]).map(
            (name) =>
              members.find((m) => !m.removed && (m._id === name || m.name.toLowerCase() === name.toLowerCase()))?._id ??
              name,
          );
      rows.push(validateValues(properties, await resolveRelations(ctx, me, properties, values)));
    }
    if (key && rows.some((row) => row[key.id] == null)) fail('bad_request', 'Every row needs a key');
    const found =
      key && rows.length && database.properties.some((p) => p.id === key.id)
        ? ((await databaseRowsFor(database._id, database.properties, {
            keyProperty: key.id,
            keyValues: rows.map((row) => row[key.id]),
          })) as Doc<'databaseRows'>[])
        : [];
    const byKey = new Map<string, Values>();
    for (const row of found) {
      const k = stableSerialize(row.values[key!.id]);
      if (byKey.has(k)) fail('conflict', 'Key matches several rows');
      byKey.set(k, row.values);
    }
    // Coalesce repeated keys just as addFor does, and count only actual value changes.
    const planned = new Map<string, Values>();
    for (const [i, values] of rows.entries()) {
      const k = key ? stableSerialize(values[key.id]) : String(i);
      planned.set(k, { ...planned.get(k), ...values });
    }
    const changed: Values[] = [];
    for (const [k, values] of planned) {
      const old = byKey.get(k);
      if (
        !old ||
        Object.entries(values).some(([id, value]) => stableSerialize(old[id] ?? null) !== stableSerialize(value))
      )
        changed.push(values);
    }
    const count = changed.length;
    const cursor = offset + rows.length < csv.records.length ? `${offset + 500}:${sourceHash}` : null;
    const signature = await sha256(
      stableSerialize({
        kind: 'sheet',
        source: { id: req.sheet.id, gid: req.sheet.gid, hash: sourceHash },
        schema: database.properties,
        fresh,
        key: key?.id,
        rows,
        offset,
        batchId: a.batch_id,
        // This also binds absent keys/new rows and the active default template to the preview.
        rowCount: database.rowCount,
        nextSequence: database.nextSequence,
        defaultTemplateId: database.defaultTemplateId,
        found: found
          .map((r) => ({ id: r._id, values: r.values, editedAt: r.editedAt }))
          .sort((x, y) => x.id.localeCompare(y.id)),
      }),
    );
    let batchId = a.batch_id === undefined ? crypto.randomUUID() : string(a.batch_id, 'batch ID');
    let approval: Doc<'databaseConfirmations'> | null = null;
    if (a.confirmation !== undefined) {
      const id = ctx.db.normalizeId('databaseConfirmations', string(a.confirmation, 'confirmation'));
      approval = id ? await ctx.db.get('databaseConfirmations', id) : null;
      if (
        !approval ||
        approval.by !== me._id ||
        approval.databaseId !== database._id ||
        approval.signature !== signature ||
        approval.expiresAt < Date.now()
      )
        fail('conflict', 'The sheet or database changed. Preview this exact import again.');
      batchId = approval.batchId;
    }
    const summary = {
      count,
      totalMatched: csv.records.length,
      processed: rows.length,
      cursor,
      unknownColumns,
      createdProperties: fresh.map((p) => p.name),
      batchId,
      tab: req.sheet.gid,
    };
    if (a.dry_run === true || (count > 50 && !approval)) {
      const expiresAt = Date.now() + 15 * 60_000;
      const confirmation = await ctx.db.insert('databaseConfirmations', {
        workspaceId: me.workspaceId,
        databaseId: database._id,
        by: me._id,
        signature,
        targets: [],
        totalMatched: csv.records.length,
        cursor,
        batchId,
        expiresAt,
      });
      await ctx.scheduler.runAfter(15 * 60_000, internal.databaseAgent.expire, { confirmation });
      return { ...summary, dryRun: true, confirmation, expiresAt };
    }
    if (fresh.length) await propertiesFor(ctx, me, database._id, properties);
    const result = changed.length
      ? await addFor(ctx, me, database._id, changed, key?.id, batchId, '')
      : { added: 0, updated: 0, ids: [] };
    if (approval) await ctx.db.delete('databaseConfirmations', approval._id);
    return { ...summary, ...result, dryRun: false };
  },
});
