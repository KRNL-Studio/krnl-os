import { v } from 'convex/values';
import { internalAction, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { fail, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { databaseProperty } from './schema';
import { addFor, databaseFor, propertiesFor } from './databases';
import { validateCell, validateValues } from './lib/databaseValues';
import { resolveRelations } from './lib/databaseRelations';
import { automatic, type Property, type Values } from '../shared/databases';
import { csvValues } from '../shared/databaseCsv';

/**
 * A CSV or Sheets import runs here, on the server, so it cannot hang in the browser: the dialog sends the
 * rows in chunks, then watches a record that ends as `done` or `failed`. Every row is checked first, and a
 * file with a bad row writes nothing and says which rows to fix (KOB-34). Then the rows are added in
 * chunks, all in one batch, so Undo reverts the import as a whole.
 */
export const IMPORT_MAX_ROWS = 50_000;
export const IMPORT_CHUNK_ROWS = 500;
/** What one chunk may carry, in characters, so a chunk fits in a request and in a document. */
const CHUNK_CHARS = 2_000_000;
/** Errors kept on the record. The count says how many there were in all. */
const ERRORS_KEPT = 100;
/** An import that has not finished after this long no longer blocks the next one. Rows still arriving go stale sooner. */
const STALE_MS = 30 * 60_000;
const STALE_UPLOAD_MS = 5 * 60_000;
/** One run of the worker stops here and hands over, well inside a function's one minute. */
const WORKER_MS = 40_000;
const ACTIVE = ['uploading', 'checking', 'writing'] as const;

type Job = Doc<'databaseImports'>;
const active = (job: Job) => (ACTIVE as readonly string[]).includes(job.status);

function messageOf(error: unknown) {
  const e = error as { name?: string; data?: unknown; message?: string } | null;
  const data = e?.name === 'ConvexError' ? e.data : undefined;
  const text =
    typeof data === 'string'
      ? data
      : data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : (e?.message ?? '');
  return (text || 'Something went wrong').slice(0, 300);
}

async function mineFor(ctx: QueryCtx, importId: Id<'databaseImports'>) {
  const job = await ctx.db.get('databaseImports', importId);
  if (!job) fail('not_found', 'No such import');
  const me = await requireMember(ctx, job.workspaceId);
  if (job.createdBy !== me._id) fail('not_found', 'No such import');
  return { job, me };
}

/** The columns' properties, from the database as it stands now (new properties included). */
function mappingOf(properties: Property[], columns: (string | null)[]) {
  return columns.map((id) => (id ? (properties.find((p) => p.id === id) ?? null) : null));
}

/** One CSV record as a row: its values, or the reason it cannot be added. */
async function rowFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  properties: Property[],
  mapping: (Property | null)[],
  members: { id: string; name: string }[],
  record: string[],
  key: Property | undefined,
): Promise<{ values: Values } | { error: string }> {
  let values: Values;
  try {
    values = csvValues(record, mapping, members);
  } catch (error) {
    return { error: messageOf(error) };
  }
  for (const [id, value] of Object.entries(values)) {
    const property = properties.find((p) => p.id === id);
    if (!property) return { error: 'Unknown property' };
    try {
      validateCell(property, value);
    } catch (error) {
      const message = messageOf(error);
      return { error: message.startsWith(property.name) ? message : `${property.name}: ${message}` };
    }
  }
  if (key && values[key.id] == null) return { error: `${key.name} is empty, and it is the key column` };
  try {
    return { values: validateValues(properties, await resolveRelations(ctx, me, properties, values)) };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

async function membersOf(ctx: MutationCtx, workspaceId: Id<'workspaces'>) {
  const members = await takeVisible(
    ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId)),
    1000,
    (m) => !m.removed,
  );
  return members.rows.map((m) => ({ id: m._id, name: m.name }));
}

async function dropChunks(ctx: MutationCtx, importId: Id<'databaseImports'>) {
  const chunks = await ctx.db
    .query('databaseImportChunks')
    .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId))
    .take(IMPORT_MAX_ROWS / IMPORT_CHUNK_ROWS + 1);
  for (const chunk of chunks) await ctx.db.delete('databaseImportChunks', chunk._id);
  if (chunks.length === IMPORT_MAX_ROWS / IMPORT_CHUNK_ROWS + 1) {
    const next = await ctx.db
      .query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId))
      .first();
    if (next) await ctx.scheduler.runAfter(0, internal.databaseImports.cleanup, { importId });
  }
}

/** A bounded deletion batch and its next step commit together, including across a restart. */
export const cleanup = internalMutation({
  args: { importId: v.id('databaseImports') },
  returns: v.null(),
  handler: async (ctx, { importId }) => {
    const job = await ctx.db.get('databaseImports', importId);
    if (job?.status === 'failed') await dropChunks(ctx, importId);
    return null;
  },
});

/** Ends an import that cannot go on. Rows already added stay in their batch, and the message says so. */
async function stopJob(ctx: MutationCtx, job: Job, message: string) {
  if (!active(job)) return;
  const kept = job.status === 'writing' && job.added + job.updated > 0;
  await ctx.db.patch('databaseImports', job._id, {
    status: 'failed',
    message: kept ? `${message} ${(job.added + job.updated).toLocaleString('en-IN')} rows were already added; Undo removes them.` : message,
    finishedAt: Date.now(),
  });
  await dropChunks(ctx, job._id);
}

export const start = mutation({
  args: {
    databaseId: v.id('databases'),
    batchId: v.string(),
    total: v.number(),
    /** The property for each CSV column, or null to skip the column. */
    columns: v.array(v.union(v.string(), v.null())),
    /** Properties the import creates, already named in `columns`. */
    newProperties: v.array(databaseProperty),
    keyProperty: v.optional(v.string()),
  },
  returns: v.id('databaseImports'),
  handler: async (ctx, a) => {
    const found = await ctx.db.get('databases', a.databaseId);
    if (!found) fail('not_found', 'No such database');
    const me = await requireMember(ctx, found.workspaceId);
    const database = await databaseFor(ctx, me, a.databaseId, 'edit');
    if (!Number.isInteger(a.total) || a.total < 1 || a.total > IMPORT_MAX_ROWS)
      fail('bad_request', `Import 1 to ${IMPORT_MAX_ROWS.toLocaleString('en-IN')} rows at a time`);
    if (!a.batchId || a.batchId.length > 200 || a.columns.length > 100) fail('bad_request', 'Invalid import');
    const now = Date.now();
    const lately = await takeVisible(
      ctx.db.query('databaseImports').withIndex('by_databaseId', (q) => q.eq('databaseId', a.databaseId)).order('desc'),
      50,
      active,
      50,
    );
    for (const job of lately.rows) {
      if (now - job.startedAt < (job.status === 'uploading' ? STALE_UPLOAD_MS : STALE_MS))
        fail('conflict', 'Another import into this database is still running.');
      await stopJob(ctx, job, 'The import stopped before it finished.');
    }
    if (a.newProperties.length) await propertiesFor(ctx, me, a.databaseId, [...database.properties, ...a.newProperties]);
    const properties = [...database.properties, ...a.newProperties];
    const mapping = mappingOf(properties, a.columns);
    const mapped = mapping.filter((p): p is Property => !!p);
    if (a.columns.some((id, i) => id && !mapping[i])) fail('bad_request', 'A column maps to a property that does not exist');
    if (!mapped.some((p) => p.type === 'title')) fail('bad_request', 'Map a column to the title property.');
    if (new Set(mapped.map((p) => p.id)).size !== mapped.length) fail('bad_request', 'Map each property once.');
    if (mapped.some((p) => automatic(p.type))) fail('bad_request', 'Automatic properties cannot be imported');
    if (a.keyProperty && !mapped.some((p) => p.id === a.keyProperty)) fail('bad_request', 'Choose a key column that is imported');
    return ctx.db.insert('databaseImports', {
      workspaceId: me.workspaceId,
      databaseId: a.databaseId,
      createdBy: me._id,
      batchId: a.batchId,
      importGroup: crypto.randomUUID(),
      status: 'uploading',
      total: a.total,
      received: 0,
      done: 0,
      columns: a.columns,
      ...(a.keyProperty ? { keyProperty: a.keyProperty } : {}),
      added: 0,
      updated: 0,
      errors: [],
      errorCount: 0,
      startedAt: now,
    });
  },
});

export const addChunk = mutation({
  args: { importId: v.id('databaseImports'), offset: v.number(), records: v.array(v.array(v.string())) },
  returns: v.object({ received: v.number() }),
  handler: async (ctx, a) => {
    const { job } = await mineFor(ctx, a.importId);
    if (job.status !== 'uploading') fail('conflict', 'This import is no longer taking rows');
    // A chunk sent again after a lost answer is already here.
    if (a.offset < job.received) return { received: job.received };
    if (a.offset !== job.received) fail('bad_request', 'Rows arrived out of order');
    if (!a.records.length || a.records.length > IMPORT_CHUNK_ROWS || job.received + a.records.length > job.total)
      fail('bad_request', 'Invalid chunk of rows');
    let chars = 0;
    for (const record of a.records) {
      if (record.length > job.columns.length) fail('bad_request', 'A row has more cells than the header.');
      for (const cell of record) chars += cell.length;
    }
    if (chars > CHUNK_CHARS) fail('bad_request', 'These rows are too large to send together');
    await ctx.db.insert('databaseImportChunks', { importId: job._id, offset: a.offset, records: a.records });
    const received = job.received + a.records.length;
    await ctx.db.patch('databaseImports', job._id, { received });
    return { received };
  },
});

export const run = mutation({
  args: { importId: v.id('databaseImports') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { job } = await mineFor(ctx, a.importId);
    if (job.status !== 'uploading') return null;
    if (job.received !== job.total) fail('bad_request', 'Not every row arrived. Start the import again.');
    await ctx.db.patch('databaseImports', job._id, { status: 'checking', done: 0 });
    await ctx.scheduler.runAfter(0, internal.databaseImports.work, { importId: job._id });
    return null;
  },
});

export const get = query({
  args: { importId: v.id('databaseImports') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const job = { ...(await mineFor(ctx, a.importId)).job };
    delete job.importGroup;
    return job;
  },
});

/** The member's latest import into a database, so the dialog can show how it ended after a reload. */
export const latest = query({
  args: { databaseId: v.id('databases') },
  returns: v.any(),
  handler: async (ctx, a) => {
    const database = await ctx.db.get('databases', a.databaseId);
    if (!database) return null;
    const me = await requireMember(ctx, database.workspaceId);
    const found = await takeVisible(
      ctx.db.query('databaseImports').withIndex('by_databaseId', (q) => q.eq('databaseId', a.databaseId)).order('desc'),
      1,
      (job) => job.createdBy === me._id,
      50,
    );
    if (!found.rows[0]) return null;
    const job = { ...found.rows[0] };
    delete job.importGroup;
    return job;
  },
});

/**
 * Runs the import in steps until it ends, and records how it ended even when a step throws. A step
 * that throws rolls back, so what it did is not half kept.
 */
export const work = internalAction({
  args: { importId: v.id('databaseImports') },
  returns: v.null(),
  handler: async (ctx, a) => {
    const began = Date.now();
    try {
      for (;;) {
        const step = await ctx.runMutation(internal.databaseImports.process, { importId: a.importId });
        if (step.finished) return null;
        if (Date.now() - began > WORKER_MS) {
          await ctx.scheduler.runAfter(0, internal.databaseImports.work, { importId: a.importId });
          return null;
        }
      }
    } catch (error) {
      await ctx.runMutation(internal.databaseImports.stop, { importId: a.importId, message: messageOf(error) });
    }
    return null;
  },
});

/** One chunk: checked in the first pass, added in the second. */
export const process = internalMutation({
  args: { importId: v.id('databaseImports') },
  returns: v.object({ finished: v.boolean() }),
  handler: async (ctx, a) => {
    const job = await ctx.db.get('databaseImports', a.importId);
    if (!job || (job.status !== 'checking' && job.status !== 'writing')) return { finished: true };
    const me = await ctx.db.get('members', job.createdBy);
    if (!me || me.removed) fail('forbidden', 'The member who started this import has left the workspace');
    const database = await databaseFor(ctx, me, job.databaseId, 'edit');
    const chunk = await ctx.db
      .query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q) => q.eq('importId', job._id).eq('offset', job.done))
      .first();
    if (!chunk) fail('conflict', 'Some of the rows were lost. Start the import again.');
    const properties = database.properties;
    const mapping = mappingOf(properties, job.columns);
    if (job.columns.some((id, i) => id && !mapping[i]))
      fail('conflict', 'A mapped property was removed. Start the import again.');
    if (mapping.some((p) => p && automatic(p.type)))
      fail('conflict', 'A mapped property can no longer be imported. Start the import again.');
    if (
      job.importGroup !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(job.importGroup)
    )
      fail('conflict', 'Import provenance is invalid. Start the import again.');
    const key = job.keyProperty ? properties.find((p) => p.id === job.keyProperty) : undefined;
    const members = await membersOf(ctx, me.workspaceId);
    const done = job.done + chunk.records.length;
    const rows = [];
    for (const [i, record] of chunk.records.entries())
      rows.push({ number: job.done + i + 2, ...(await rowFor(ctx, me, properties, mapping, members, record, key)) });

    if (job.status === 'checking') {
      const bad = rows.flatMap((r) => ('error' in r ? [{ row: r.number, message: r.error }] : []));
      const errors = [...job.errors, ...bad].slice(0, ERRORS_KEPT);
      const errorCount = job.errorCount + bad.length;
      if (done < job.total) {
        await ctx.db.patch('databaseImports', job._id, { done, errors, errorCount });
        return { finished: false };
      }
      if (errorCount) {
        await ctx.db.patch('databaseImports', job._id, {
          status: 'failed',
          done,
          errors,
          errorCount,
          message: 'Nothing was imported. Fix the rows below and import the file again.',
          finishedAt: Date.now(),
        });
        await dropChunks(ctx, job._id);
        return { finished: true };
      }
      await ctx.db.patch('databaseImports', job._id, { status: 'writing', done: 0, errors, errorCount });
      return { finished: false };
    }

    const values: Values[] = [];
    for (const r of rows) {
      if ('error' in r) fail('conflict', `Row ${r.number}: ${r.error}`);
      values.push(r.values);
    }
    const added = await addFor(
      ctx,
      me,
      job.databaseId,
      values,
      job.keyProperty,
      job.batchId,
      undefined,
      undefined,
      job.importGroup,
    );
    await ctx.db.delete('databaseImportChunks', chunk._id);
    const finished = done >= job.total;
    await ctx.db.patch('databaseImports', job._id, {
      done,
      added: job.added + added.added,
      updated: job.updated + added.updated,
      ...(finished ? { status: 'done' as const, finishedAt: Date.now() } : {}),
    });
    return { finished };
  },
});

/** The import could not go on. */
export const stop = internalMutation({
  args: { importId: v.id('databaseImports'), message: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const job = await ctx.db.get('databaseImports', a.importId);
    if (job) await stopJob(ctx, job, a.message);
    return null;
  },
});

/** The person who started an import ends it, for example when sending the rows stopped half way. */
export const cancel = mutation({
  args: { importId: v.id('databaseImports') },
  returns: v.null(),
  handler: async (ctx, a) => {
    await stopJob(ctx, (await mineFor(ctx, a.importId)).job, 'The import was cancelled.');
    return null;
  },
});
