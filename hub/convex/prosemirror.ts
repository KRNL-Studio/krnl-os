import { ProsemirrorSync } from '@convex-dev/prosemirror-sync';
import { Step, Transform } from '@tiptap/pm/transform';
import type { Node } from '@tiptap/pm/model';
import { components, internal } from './_generated/api';
import { internalMutation, mutation } from './_generated/server';
import type { DataModel, Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { access as reach, atLeast, fail, memberOf } from './lib/access';
import { principalFor } from './mcpOAuth';
import { agentFor, readAgentMember } from './agentApi';
import { agentGrantLive } from './mcpOAuth';
import { REVOKED_CONNECTION } from './lib/access';
import { v } from 'convex/values';
import schema from './schema';
import { checkDocument, documentSchema, documentBlocks, documentMarkdown, parseDocument } from './lib/document';
import { EDIT_SESSION_MS, RECENT_HISTORY_MS, type RevisionKind } from './lib/revisions';
import { searchTail } from './lib/knowledge';
import { notifyMentions } from './lib/docMentions';
export { EDIT_SESSION_MS } from './lib/revisions';

export const prosemirrorSync = new ProsemirrorSync<string>(components.prosemirrorSync);
export const documentCaller = {
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  mcpTokenHash: v.optional(v.string()),
  // An agent acting through an OAuth connection: checked at every access, including the final write.
  grantTokenHash: v.optional(v.string()),
};

export async function documentAccess(
  ctx: MutationCtx | QueryCtx,
  id: string,
  edit = false,
  tokenHash?: string,
  agent?: string,
  mcpTokenHash?: string,
  recordAction = false,
  grantTokenHash?: string,
) {
  if ((tokenHash !== undefined || agent !== undefined) && (!tokenHash || !agent || mcpTokenHash !== undefined))
    fail('bad_request', 'Use exactly one complete document caller');
  if (mcpTokenHash !== undefined && !mcpTokenHash) fail('unauthenticated', 'Invalid OAuth token');
  if (grantTokenHash !== undefined && (!tokenHash || !(await agentGrantLive(ctx, grantTokenHash, tokenHash)))) fail('forbidden', REVOKED_CONNECTION);
  const docId = ctx.db.normalizeId('docs', id);
  const doc = docId ? await ctx.db.get('docs', docId) : null;
  if (!doc || (edit && doc.archived)) fail('not_found', 'No such doc');
  const principal = mcpTokenHash ? await principalFor(ctx, mcpTokenHash) : null;
  if (
    mcpTokenHash &&
    (!principal || principal.workspaceId !== doc.workspaceId || (edit && principal.scope !== 'write'))
  )
    fail('forbidden', 'OAuth grant does not allow this document operation');
  const me =
    principal?.member ??
    (tokenHash && agent
      ? recordAction
        ? (await agentFor(ctx as MutationCtx, tokenHash, agent)).me
        : await readAgentMember(ctx, tokenHash, agent)
      : await memberOf(ctx, doc.workspaceId));
  if (!me || me.removed || me.workspaceId !== doc.workspaceId) fail('forbidden', 'You are not in this workspace');
  const ac = reach(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(doc))).docs, edit ? 'edit' : 'view'))
    fail('forbidden', `You cannot ${edit ? 'edit' : 'read'} this doc`);
  return { doc, me };
}

/** Run in one transaction so editor content and revision metadata agree. */
export async function liveDocument(ctx: Pick<QueryCtx, 'runQuery'>, docId: string) {
  const snapshot = await ctx.runQuery(components.prosemirrorSync.lib.getSnapshot, { id: docId });
  if (snapshot.content === null) fail('conflict', 'Document is being initialized; try again');
  const transform = new Transform(parseDocument(snapshot.content));
  const latest = await ctx.runQuery(components.prosemirrorSync.lib.latestVersion, { id: docId });
  if (latest === null || latest < snapshot.version) fail('conflict', 'Document version is inconsistent');
  let version = snapshot.version;
  while (version < latest) {
    const next = await ctx.runQuery(components.prosemirrorSync.lib.getSteps, { id: docId, version });
    if (!next.steps.length || next.version <= version || next.version > latest)
      fail('conflict', 'Document steps are incomplete');
    for (const step of next.steps) transform.step(Step.fromJSON(documentSchema(), JSON.parse(step)));
    version = next.version;
  }
  return { doc: checkDocument(transform.doc), version };
}

export type DocumentResult = { revision: number; baseVersion: number; markdown: string; blocks: unknown[] };
export const documentResultValidator = v.object({
  revision: v.number(),
  baseVersion: v.number(),
  markdown: v.string(),
  blocks: v.array(v.any()),
});
function resultFor(doc: Node, revision: number, baseVersion: number): DocumentResult {
  return { revision, baseVersion, markdown: documentMarkdown(doc), blocks: documentBlocks(doc) };
}

export async function recordDocument(
  ctx: MutationCtx,
  docId: Id<'docs'>,
  createdBy: Id<'members'>,
  reason?: string,
  accepted?: Node,
  options: { kind?: RevisionKind; restoredFrom?: number } = {},
) {
  const row = await ctx.db.get('docs', docId);
  if (!row) fail('not_found', 'No such doc');
  const doc = accepted ?? (await liveDocument(ctx, docId)).doc;
  const markdown = documentMarkdown(doc);
  const blocks = documentBlocks(doc);
  // Whoever this change names with @ more often than before hears of it once (KOB-60). A restore puts back what was
  // written before, so it names nobody anew: those people were told when it was first written.
  if (options.kind !== 'restore') await notifyMentions(ctx, row, row.blocks, blocks, createdBy);
  // The revision number still advances on every change, so expectedRevision guards stay exact.
  const revision = (row.revision ?? 0) + 1;
  const now = Date.now();
  const kind = options.kind ?? 'created';
  if (options.restoredFrom !== undefined) {
    const source = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId).eq('revision', options.restoredFrom!))
      .unique();
    if (!source) fail('not_found', 'No such revision');
    await ctx.db.patch('docRevisions', source._id, { protected: true });
  }
  const latest =
    kind === 'edit' && (row.status ?? 'draft') === 'draft'
      ? await ctx.db
          .query('docRevisions')
          .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
          .order('desc')
          .first()
      : null;
  if (
    latest &&
    latest.revision === (row.revision ?? 0) &&
    latest.createdBy === createdBy &&
    latest.kind === 'edit' &&
    !latest.protected &&
    now >= latest.createdAt &&
    now - latest.createdAt < EDIT_SESSION_MS
  ) {
    await ctx.db.patch('docRevisions', latest._id, {
      revision,
      blocks,
      markdown: undefined,
      updatedAt: now,
      reason: reason?.slice(0, 500),
    });
  } else {
    await ctx.db.insert('docRevisions', {
      docId,
      workspaceId: row.workspaceId,
      revision,
      blocks,
      kind,
      restoredFrom: options.restoredFrom,
      createdBy,
      createdAt: now,
      reason: reason?.slice(0, 500),
    });
    // One bounded job chain per hour; each transaction handles at most 50 rows.
    // A failed background run is retried on a later session rollover.
    if (kind === 'edit' && now - (row.revisionMaintenanceAt ?? 0) >= 3_600_000) {
      await ctx.db.patch('docs', docId, { revisionMaintenanceAt: now });
      const cutoff = now - RECENT_HISTORY_MS;
      const old = await ctx.db
        .query('docRevisions')
        .withIndex('by_docId_and_createdAt', (q) => q.eq('docId', docId).lt('createdAt', cutoff))
        .first();
      if (old) await ctx.scheduler.runAfter(0, internal.revisionMaintenance.compact, { docId, cutoff });
    }
  }
  await ctx.db.patch('docs', docId, {
    revision,
    markdown,
    searchTail: searchTail(markdown),
    blocks,
    updatedAt: now,
    updatedBy: createdBy,
    ...(kind === 'status'
      ? {}
      : {
          status: 'draft' as const,
          reviewedAt: undefined,
          reviewedBy: undefined,
          // The first snapshot records a baseline. A successor may already have been saved.
          ...(kind === 'created' ? {} : { supersededBy: undefined }),
        }),
  });
  if (kind !== 'status') {
    const { refreshLinksFor } = await import('./knowledge');
    await refreshLinksFor(ctx, docId, markdown, blocks);
  }
  return revision;
}

function validVersion(version: number | undefined) {
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
    fail('bad_request', 'Invalid document revision or version');
}
function expectCurrent(doc: Doc<'docs'>, version: number, expectedRevision?: number, baseVersion?: number) {
  validVersion(expectedRevision);
  validVersion(baseVersion);
  if (
    (expectedRevision !== undefined && expectedRevision !== (doc.revision ?? 0)) ||
    (baseVersion !== undefined && baseVersion !== version)
  )
    fail('conflict', 'Document changed; read it again before editing');
}
function transformSteps(live: Node, steps: string[]) {
  if (steps.length > 1000 || steps.reduce((size, s) => size + s.length, 0) > 2_000_000)
    fail('bad_request', 'Too many or too large document steps');
  const transform = new Transform(live);
  try {
    for (const step of steps) transform.step(Step.fromJSON(documentSchema(), JSON.parse(step)));
    checkDocument(transform.doc);
  } catch {
    fail('bad_request', 'Invalid document steps');
  }
  return transform.doc;
}

/** Accepted steps are kept this long after the snapshot that includes them. */
const STEP_RETENTION_MS = 14 * 24 * 3600_000;

/**
 * How long a person's typing waits before the page row, its revision and a snapshot catch up.
 * Each keystroke batch is still stored at once, as steps; only the derived copies wait. Writing the
 * page row is what wakes every open list and page in the workspace, so it happens once per window
 * rather than once per batch.
 */
export const SETTLE_MS = 2_000;

/** A snapshot of the live page, so loading it replays few steps, and old steps it covers can go. */
async function snapshot(ctx: MutationCtx, docId: Id<'docs'>, live: { doc: Node; version: number }) {
  await ctx.runMutation(components.prosemirrorSync.lib.submitSnapshot, {
    id: docId,
    version: live.version,
    content: JSON.stringify(live.doc.toJSON()),
    pruneSnapshots: true,
  });
  // The snapshot holds the result of every older step, so steps past the retention window go.
  // A collaborator still open from before that window must reload to read the current page.
  await ctx.runMutation(components.prosemirrorSync.lib.deleteSteps, {
    id: docId,
    afterVersion: 0,
    beforeTs: Date.now() - STEP_RETENTION_MS,
  });
}

/**
 * Records a person's typing that is stored as steps but not yet in the page row and its history.
 * Everything that reads or guards on the revision calls this first, so a guard never passes over
 * typing it has not seen. Returns the revision the page had before and whose typing it was.
 */
export async function settleEdits(ctx: MutationCtx, docId: Id<'docs'>) {
  const pending = await ctx.db
    .query('docEdits')
    .withIndex('by_docId', (q) => q.eq('docId', docId))
    .take(10);
  if (!pending.length) return null;
  for (const edit of pending) await ctx.db.delete('docEdits', edit._id);
  const row = await ctx.db.get('docs', docId);
  if (!row) return null;
  const live = await liveDocument(ctx, docId);
  const from = Math.min(...pending.map((edit) => edit.fromVersion));
  if (live.version <= from) return null;
  await snapshot(ctx, docId, live);
  const before = row.revision ?? 0;
  await recordDocument(ctx, docId, pending[0].memberId, 'human edit', live.doc, { kind: 'edit' });
  return { before, by: pending[0].memberId };
}

export const settle = internalMutation({
  args: { docId: v.id('docs'), editId: v.id('docEdits') },
  returns: v.null(),
  handler: async (ctx, a) => {
    // Already recorded by a read, a guard or another person's typing.
    if (!(await ctx.db.get('docEdits', a.editId))) return null;
    await settleEdits(ctx, a.docId);
    return null;
  },
});

/**
 * A person's keystroke batch: checked and stored as steps now, recorded in the page row and its
 * history once the typing settles (SETTLE_MS). One person's typing is recorded as theirs: another
 * person's batch first records what is pending.
 */
async function acceptTyping(
  ctx: MutationCtx,
  row: Doc<'docs'>,
  me: Doc<'members'>,
  live: { doc: Node; version: number },
  steps: string[],
  clientId: string | number,
) {
  if (!steps.length) return;
  const accepted = transformSteps(live.doc, steps);
  const [blocks, previous] = [documentBlocks(accepted), documentBlocks(live.doc)];
  const { checkLinkedBlocks } = await import('./databaseLinked');
  await checkLinkedBlocks(ctx, me, blocks, previous);
  const { checkFileLinks } = await import('./filesAccess');
  await checkFileLinks(ctx, row._id, blocks, previous);
  let pending = await ctx.db
    .query('docEdits')
    .withIndex('by_docId', (q) => q.eq('docId', row._id))
    .first();
  if (pending && pending.memberId !== me._id) {
    await settleEdits(ctx, row._id);
    pending = null;
  }
  // A page written before revisions existed keeps its prior content as revision 1.
  if (!(await ctx.db.get('docs', row._id))?.revision)
    await recordDocument(ctx, row._id, row.updatedBy, 'Before tracked edits', live.doc);
  const result = await ctx.runMutation(components.prosemirrorSync.lib.submitSteps, {
    id: row._id,
    version: live.version,
    steps,
    clientId,
  });
  if (result.status !== 'synced') fail('conflict', 'Document changed; read it again before editing');
  if (pending) return;
  const editId = await ctx.db.insert('docEdits', {
    docId: row._id,
    workspaceId: row.workspaceId,
    memberId: me._id,
    fromVersion: live.version,
  });
  await ctx.scheduler.runAfter(SETTLE_MS, internal.prosemirror.settle, { docId: row._id, editId });
}

async function acceptSteps(
  ctx: MutationCtx,
  row: Doc<'docs'>,
  me: Doc<'members'>,
  live: { doc: Node; version: number },
  steps: string[],
  reason?: string,
  content?: string,
  clientId: string | number = 'agent',
  options: { kind?: 'restore'; restoredFrom?: number } = {},
): Promise<DocumentResult> {
  const accepted = transformSteps(live.doc, steps);
  const [blocks, previous] = [documentBlocks(accepted), documentBlocks(live.doc)];
  const { checkLinkedBlocks } = await import('./databaseLinked');
  await checkLinkedBlocks(ctx, me, blocks, previous);
  // A restore puts back what the page showed before, which was checked when it was written.
  if (options.kind !== 'restore') {
    const { checkFileLinks } = await import('./filesAccess');
    await checkFileLinks(ctx, row._id, blocks, previous);
  }
  if (content !== undefined && JSON.stringify(accepted.toJSON()) !== JSON.stringify(parseDocument(content).toJSON()))
    fail('bad_request', 'Content does not match submitted steps');
  if (!steps.length) return resultFor(live.doc, row.revision ?? 0, live.version);
  const result = await ctx.runMutation(components.prosemirrorSync.lib.submitSteps, {
    id: row._id,
    version: live.version,
    steps,
    clientId,
  });
  if (result.status !== 'synced') fail('conflict', 'Document changed; read it again before editing');
  const version = live.version + steps.length;
  await snapshot(ctx, row._id, { doc: accepted, version });
  // A page written before revisions existed keeps its prior content as revision 1.
  if (!row.revision) await recordDocument(ctx, row._id, row.updatedBy, 'Before tracked edits', live.doc);
  const revision = await recordDocument(ctx, row._id, me._id, reason ?? 'agent edit', accepted, {
    kind: options.kind ?? 'edit',
    restoredFrom: options.restoredFrom,
  });
  return resultFor(accepted, revision, version);
}

/** Source imports call this from their final authorized metadata transaction. */
export async function commitPreparedDocument(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: {
    docId: Id<'docs'>;
    content: string;
    expectedRevision?: number;
    baseVersion?: number;
    reason?: string;
    kind?: 'restore';
  },
): Promise<DocumentResult> {
  if (a.expectedRevision === undefined && a.baseVersion === undefined)
    fail('bad_request', 'Replacement requires expectedRevision or baseVersion');
  await settleEdits(ctx, a.docId);
  const row = await ctx.db.get('docs', a.docId);
  const member = await ctx.db.get('members', me._id);
  if (!row || row.archived || !member || member.removed || member.workspaceId !== row.workspaceId)
    fail('not_found', 'No such doc');
  const ac = reach(ctx, member);
  if (!atLeast((await ac.at(await ac.docPlace(row))).docs, 'edit')) fail('forbidden', 'You cannot edit this doc');
  const live = await liveDocument(ctx, row._id);
  expectCurrent(row, live.version, a.expectedRevision, a.baseVersion);
  const incoming = parseDocument(a.content);
  const transform = new Transform(live.doc).replaceWith(
    1,
    1 + live.doc.firstChild!.content.size,
    incoming.firstChild!.content,
  );
  return await acceptSteps(
    ctx,
    row,
    member,
    live,
    transform.steps.map((step) => JSON.stringify(step.toJSON())),
    a.reason,
    undefined,
    'agent',
    { kind: a.kind },
  );
}

/** A delayed seed preserves an import or editor state that already exists. */
export async function initializeDocument(
  ctx: MutationCtx,
  docId: Id<'docs'>,
  createdBy: Id<'members'>,
  content: string,
  reason = 'created',
  kind: 'created' | 'restore' = 'created',
): Promise<DocumentResult> {
  const row = await ctx.db.get('docs', docId);
  if (!row) fail('not_found', 'No such doc');
  const version = await ctx.runQuery(components.prosemirrorSync.lib.latestVersion, { id: docId });
  if (version !== null) {
    const live = await liveDocument(ctx, docId);
    return resultFor(
      live.doc,
      row.revision || (await recordDocument(ctx, docId, createdBy, reason, live.doc, { kind })),
      live.version,
    );
  }
  if ((row.revision ?? 0) !== 0) fail('conflict', 'Document already has content history');
  const accepted = parseDocument(content);
  const { checkLinkedBlocks } = await import('./databaseLinked');
  const creator = await ctx.db.get('members', createdBy);
  if (!creator) fail('not_found', 'No such member');
  const blocks = documentBlocks(accepted);
  await checkLinkedBlocks(ctx, creator, blocks);
  // A restore puts back what the page showed before, which was checked when it was written.
  if (kind !== 'restore') {
    const { checkFileLinks } = await import('./filesAccess');
    await checkFileLinks(ctx, docId, blocks);
  }
  await ctx.runMutation(components.prosemirrorSync.lib.submitSnapshot, {
    id: docId,
    version: 1,
    content: JSON.stringify(accepted.toJSON()),
  });
  return resultFor(accepted, await recordDocument(ctx, docId, createdBy, reason, accepted, { kind }), 1);
}

const sync = prosemirrorSync.syncApi<DataModel>({
  checkRead: async (ctx, id) => {
    await documentAccess(ctx, id);
  },
  checkWrite: async (ctx, id) => {
    await documentAccess(ctx, id, true);
  },
});
export const { getSnapshot, latestVersion, getSteps } = sync;

// The server snapshots a page when it records typing (settleEdits) and on every other write, so a
// client's snapshot would only write the whole page again. It is checked and not stored.
export const submitSnapshot = mutation({
  args: { id: v.string(), version: v.number(), content: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await documentAccess(ctx, args.id, true);
    const live = await liveDocument(ctx, args.id);
    if (
      args.version !== live.version ||
      JSON.stringify(parseDocument(args.content).toJSON()) !== JSON.stringify(live.doc.toJSON())
    )
      fail('conflict', 'Snapshot does not match the live document');
    return null;
  },
});
export const submitSteps = mutation({
  args: { id: v.string(), version: v.number(), clientId: v.union(v.string(), v.number()), steps: v.array(v.string()) },
  returns: v.union(
    v.object({ status: v.literal('synced') }),
    v.object({
      status: v.literal('needs-rebase'),
      steps: v.array(v.string()),
      clientIds: v.array(v.union(v.string(), v.number())),
    }),
  ),
  handler: async (ctx, args) => {
    const { doc, me } = await documentAccess(ctx, args.id, true);
    validVersion(args.version);
    const live = await liveDocument(ctx, args.id);
    if (args.version < 1 || args.version > live.version) fail('conflict', 'Invalid document step version');
    if (args.version < live.version) {
      const changes = await ctx.runQuery(components.prosemirrorSync.lib.getSteps, {
        id: args.id,
        version: args.version,
      });
      return { status: 'needs-rebase' as const, steps: changes.steps, clientIds: changes.clientIds };
    }
    await acceptTyping(ctx, doc, me, live, args.steps, args.clientId);
    return { status: 'synced' as const };
  },
});
export const authorizeDocument = internalMutation({
  args: { docId: v.id('docs'), ...documentCaller, edit: v.optional(v.boolean()) },
  returns: v.object({
    doc: schema.doc('docs'),
    revision: v.number(),
    baseVersion: v.number(),
    markdown: v.string(),
    blocks: v.array(v.any()),
    content: v.string(),
  }),
  handler: async (ctx, a) => {
    const access = await documentAccess(ctx, a.docId, a.edit, a.tokenHash, a.agent, a.mcpTokenHash, false, a.grantTokenHash);
    // A reader gets the revision of what it reads, typing included.
    const doc = (await settleEdits(ctx, a.docId)) ? (await ctx.db.get('docs', a.docId))! : access.doc;
    const live = await liveDocument(ctx, a.docId);
    return { doc, ...resultFor(live.doc, doc.revision ?? 0, live.version), content: JSON.stringify(live.doc.toJSON()) };
  },
});
export const commitDocument = internalMutation({
  args: {
    docId: v.id('docs'),
    ...documentCaller,
    expectedRevision: v.optional(v.number()),
    baseVersion: v.number(),
    steps: v.array(v.string()),
    content: v.string(),
    reason: v.optional(v.string()),
    kind: v.optional(v.literal('restore')),
    restoredFrom: v.optional(v.number()),
  },
  returns: documentResultValidator,
  handler: async (ctx, a): Promise<DocumentResult> => {
    const { me } = await documentAccess(ctx, a.docId, true, a.tokenHash, a.agent, a.mcpTokenHash, true, a.grantTokenHash);
    // Typing not yet recorded advances the revision first, so a stale guard fails.
    await settleEdits(ctx, a.docId);
    const doc = (await ctx.db.get('docs', a.docId))!;
    const live = await liveDocument(ctx, a.docId);
    expectCurrent(doc, live.version, a.expectedRevision, a.baseVersion);
    return await acceptSteps(ctx, doc, me, live, a.steps, a.reason, a.content, 'agent', {
      kind: a.kind,
      restoredFrom: a.restoredFrom,
    });
  },
});
export const initialize = internalMutation({
  args: { docId: v.id('docs'), content: v.string() },
  returns: v.union(v.null(), documentResultValidator),
  handler: async (ctx, a) => {
    const doc = await ctx.db.get('docs', a.docId);
    if (!doc) return null;
    return await initializeDocument(ctx, a.docId, doc.createdBy, a.content);
  },
});
