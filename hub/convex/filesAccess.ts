// Downloads follow the attachment's current ACL. Only internal calls accept credential hashes.
import { takeVisible } from './lib/scan';
import { ConvexError, v } from 'convex/values';
import { internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, atLeast, docPlace, fail, isAdmin, memberOf, partiesOf, REVOKED_CONNECTION, sealedRun, type Place } from './lib/access';
import { CHAT_NO_FILES } from './lib/runPolicy';
import { readAgentMember } from './agentApi';
import { agentGrantLive, principalFor } from './mcpOAuth';
import { claimsOf } from './lib/media';
import { blockAmbiguousFile, copyStoredFiles } from '../server/engine/runtime';
import { MAX_PASTED_FILES, TOO_MANY_PASTED_FILES } from '../shared/fileCopy';
import { publicOrigin } from '../server/files';
import { markdownToBlocks } from './lib/blocknote';

type Ctx = MutationCtx | QueryCtx;
// grant: an agent's OAuth connection, when it came from one. Its key alone is not enough once the connection is revoked.
export type FileCredential = { tokenHash: string; agent: string; mcp?: boolean; grant?: string };
const credentialV = v.object({ tokenHash: v.string(), agent: v.string(), mcp: v.optional(v.boolean()), grant: v.optional(v.string()) });
const metadataV = v.object({ storageId: v.id('_storage'), url: v.string(), name: v.string(), size: v.number(), contentType: v.string() });

export async function fileMember(ctx: Ctx, workspaceId: Id<'workspaces'>, credential?: FileCredential, edit = false): Promise<Doc<'members'>> {
  let me: Doc<'members'> | null;
  if (credential?.mcp) {
    const p = await principalFor(ctx, credential.tokenHash);
    if (!p || (edit && p.scope !== 'write')) fail('forbidden', 'This connection cannot access that file');
    me = p.member;
  } else if (credential) {
    if (credential.grant !== undefined && !(await agentGrantLive(ctx, credential.grant, credential.tokenHash))) fail('forbidden', REVOKED_CONNECTION);
    me = await readAgentMember(ctx, credential.tokenHash, credential.agent);
  } else {
    me = await memberOf(ctx, workspaceId);
  }
  if (!me || me.removed || me.workspaceId !== workspaceId) fail('forbidden', 'No access to that workspace');
  return me;
}

export async function uploadTarget(ctx: Ctx, docId: Id<'docs'>, credential?: FileCredential) {
  const doc = await ctx.db.get('docs', docId);
  if (!doc || doc.archived) fail('not_found', 'No such document');
  const me = await fileMember(ctx, doc.workspaceId, credential, true);
  // A chat run has no files of its device to upload (KOB-11).
  if (sealedRun(ctx, me)?.level === 'chat') fail('forbidden', CHAT_NO_FILES);
  const ac = access(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(doc))).docs, 'edit')) fail('forbidden', 'No edit access to that document');
  return { doc, me };
}

async function attachmentFor(ctx: Ctx, storageId: Id<'_storage'>, member?: Doc<'members'>, credential?: FileCredential) {
  const { docMedia: docs, boardMedia: boards, issueMedia: issues, count } = await claimsOf(ctx, storageId);
  // Ambiguous historical claims fail closed rather than widening a private file's audience.
  if (count !== 1) return null;
  const stored = await ctx.db.system.get('_storage', storageId) as { ambiguousClaims?: boolean } | null;
  if (!stored || stored.ambiguousClaims) return null;
  if (issues.length) {
    const a = issues[0]; const issue = await ctx.db.get('issues', a.issueId);
    if (!issue || issue.workspaceId !== a.workspaceId) return null;
    const me = member ?? await fileMember(ctx, issue.workspaceId, credential);
    if (me.removed || me.workspaceId !== issue.workspaceId) return null;
    if (!(await access(ctx, me).can(issue, 'issues', 'view'))) return null;
    return { name: a.name, workspaceId: issue.workspaceId };
  }
  if (docs.length) {
    const a = docs[0]; const doc = await ctx.db.get('docs', a.docId);
    if (!doc || doc.workspaceId !== a.workspaceId) return null;
    const me = member ?? await fileMember(ctx, doc.workspaceId, credential);
    if (me.removed || me.workspaceId !== doc.workspaceId) return null;
    const ac = access(ctx, me);
    const retained = a.retainedPlace;
    if (!atLeast((await ac.at((retained as Place | undefined) ?? await ac.docPlace(doc))).docs, 'view')) return null;
    if (retained?.restrictedTo && [me, ...await partiesOf(ctx, me)].some(m => !m || !(isAdmin(m) || retained.restrictedTo!.includes(m._id)))) return null;
    return { name: a.name, workspaceId: doc.workspaceId };
  }
  const a = boards[0]; const board = await ctx.db.get('boards', a.boardId);
  if (!board || board.archived) return null;
  const me = member ?? await fileMember(ctx, board.workspaceId, credential);
  if (me.removed || me.workspaceId !== board.workspaceId) return null;
  if (!atLeast((await access(ctx, me).at(board)).boards, 'view')) return null;
  return { name: a.name, workspaceId: board.workspaceId };
}

export async function readFileFor(ctx: Ctx, me: Doc<'members'>, a: { storageId: Id<'_storage'> }) {
  const attachment = await attachmentFor(ctx, a.storageId, me);
  if (!attachment) fail('forbidden', 'No access to that file');
  const meta = await ctx.db.system.get('_storage', a.storageId);
  const url = meta && await ctx.storage.getUrl(a.storageId);
  if (!meta || !url) fail('not_found', 'No such file');
  return { storageId: a.storageId, url, name: attachment.name, size: meta.size, contentType: meta.contentType ?? 'application/octet-stream' };
}

export async function listForMember(ctx: Ctx, me: Doc<'members'>, docId: Id<'docs'>) {
  const doc = await ctx.db.get('docs', docId);
  if (!doc || doc.workspaceId !== me.workspaceId || me.removed) fail('forbidden', 'No access to that document');
  const ac = access(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(doc))).docs, 'view')) fail('forbidden', 'No access to that document');
  const { rows, truncated } = await takeVisible(ctx.db.query('docMedia').withIndex('by_docId', q => q.eq('docId', docId)), 500, a => !a.removedAt);
  if (truncated) fail('bad_request', 'Document attachment limit exceeded');
  return Promise.all(rows.map(a => readFileFor(ctx, me, { storageId: a.storageId })));
}

export function attachmentName(name: string): string {
  return Array.from(name).map(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || '/\\'.includes(c) ? '_' : c).join('').trim().slice(0, 240) || 'attachment';
}

export async function attachFile(ctx: MutationCtx, me: Doc<'members'>, a: { docId: Id<'docs'>; storageId: Id<'_storage'>; name: string }) {
  const doc = await ctx.db.get('docs', a.docId);
  if (!doc || doc.archived || doc.workspaceId !== me.workspaceId || me.removed) fail('forbidden', 'No access to that document');
  const ac = access(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(doc))).docs, 'edit')) fail('forbidden', 'No edit access to that document');
  const meta = await ctx.db.system.get('_storage', a.storageId);
  if (!meta || meta.size > 100 * 1024 * 1024 || Date.now() - meta._creationTime > 60 * 60_000) fail('bad_request', 'No valid recent upload');
  const { docMedia: claims, count } = await claimsOf(ctx, a.storageId);
  // The same page again gives the attachment it has, without a second claim.
  if (count === claims.length && claims.length === 1 && claims[0].docId === doc._id) return await readFileFor(ctx, me, { storageId: a.storageId });
  // Only the person who uploaded it may claim an upload, and only in its own workspace: a storage id
  // alone must not bring another workspace's file under this page's access (KOB-407). Someone else's
  // upload is answered the same whether or not it is attached somewhere (KOB-440).
  const stored = meta as typeof meta & { workspaceId?: string; owner?: string };
  if (stored.workspaceId !== doc.workspaceId || stored.owner !== me._id) fail('bad_request', 'No valid recent upload');
  if (count) fail('forbidden', 'This file belongs to another attachment');
  const { rows: existing } = await takeVisible(ctx.db.query('docMedia').withIndex('by_docId', q => q.eq('docId', doc._id)), 500, a => !a.removedAt);
  if (existing.length >= 500) fail('bad_request', 'Document has too many attachments');
  const name = attachmentName(a.name);
  await ctx.db.insert('docMedia', { docId: doc._id, workspaceId: me.workspaceId, storageId: a.storageId, createdBy: me._id, name, size: meta.size, contentType: meta.contentType ?? 'application/octet-stream' });
  await ctx.db.patch('docs', doc._id, { updatedAt: Date.now(), updatedBy: me._id });
  return await readFileFor(ctx, me, { storageId: a.storageId });
}

export const canUpload = internalQuery({
  args: { docId: v.id('docs'), credential: v.optional(credentialV) }, returns: v.object({ workspaceId: v.id('workspaces'), memberId: v.id('members') }),
  handler: async (ctx, a) => { const { doc, me } = await uploadTarget(ctx, a.docId, a.credential); return { workspaceId: doc.workspaceId, memberId: me._id }; },
});

/** Only the server can carry a signed caller into this read. It does not mint a new URL. */
export const authorize = internalQuery({
  args: { storageId: v.id('_storage'), credential: v.optional(credentialV) }, returns: v.union(v.null(), v.object({ name: v.string(), size: v.number(), contentType: v.string() })),
  handler: async (ctx, a) => {
    const attachment = await attachmentFor(ctx, a.storageId, undefined, a.credential);
    if (!attachment) return null;
    const meta = await ctx.db.system.get('_storage', a.storageId);
    if (!meta) return null;
    return { name: attachment.name, size: meta.size, contentType: meta.contentType ?? 'application/octet-stream' };
  },
});

export const read = query({
  args: { storageId: v.id('_storage') }, returns: v.union(v.null(), metadataV),
  handler: async (ctx, a) => {
    const claims = await claimsOf(ctx, a.storageId);
    const board = claims.boardMedia[0] && await ctx.db.get('boards', claims.boardMedia[0].boardId);
    const workspaceId = claims.docMedia[0]?.workspaceId ?? claims.issueMedia[0]?.workspaceId ?? board?.workspaceId;
    if (!workspaceId) return null;
    const me = await memberOf(ctx, workspaceId);
    if (!me) return null;
    const allowed = await attachmentFor(ctx, a.storageId, me);
    return allowed ? await readFileFor(ctx, me, a) : null;
  },
});

export const list = query({
  args: { docId: v.id('docs') }, returns: v.array(metadataV),
  handler: async (ctx, a) => { const doc = await ctx.db.get('docs', a.docId); const me = doc && await memberOf(ctx, doc.workspaceId); return me ? await listForMember(ctx, me, a.docId) : []; },
});

/** Whether a page's saved content points at a file: an image, file block or link to it. */
function contentUses(doc: Doc<'docs'>, storageId: Id<'_storage'>) {
  return shows(doc.markdown, doc.blocks, storageId);
}

// Plain text without URL markers, escapes or URL whitespace cannot carry a file destination.
function mayContainFileLink(markdown: string) {
  return markdown.includes('atlas://file/') || markdown.includes('storageId') || /[%&\\\t\r\n]/.test(markdown);
}

function shows(markdown: string, blocks: unknown[] | undefined, storageId: Id<'_storage'>) {
  let found = false;
  const check = (id: string) => { found ||= id === storageId; };
  visitFileReferences(blocks, check);
  if (!found && mayContainFileLink(markdown))
    visitFileReferences(markdownToBlocks(markdown), check);
  return found;
}

const REVISIONS_CHECKED = 2000;
/** Past this many other pages and revisions read, a file is kept rather than risk one not read. */
const OTHER_PAGES_CHECKED = 2000;

/** Whether a kept revision of the page shows the file, so restoring or reading it still needs it. */
async function revisionUses(ctx: Ctx, docId: Id<'docs'>, storageId: Id<'_storage'>) {
  let read = 0;
  for await (const r of ctx.db.query('docRevisions').withIndex('by_docId_and_revision', q => q.eq('docId', docId))) {
    if (shows(r.markdown ?? '', r.blocks, storageId)) return true;
    // Past the cap, keep the file rather than risk breaking a revision not looked at.
    if (++read >= REVISIONS_CHECKED) return true;
  }
  return false;
}

/**
 * Whether another page in the workspace, a kept revision of one, or typing on one not yet recorded, shows
 * the file. Such a page reads it through this page's claim, so the claim and the bytes must stay (KOB-406).
 */
async function elsewhereUses(ctx: MutationCtx, doc: Doc<'docs'>, storageId: Id<'_storage'>) {
  let read = 0;
  for await (const other of ctx.db.query('docs').withIndex('by_workspaceId', q => q.eq('workspaceId', doc.workspaceId))) {
    if (other._id === doc._id) continue;
    const atCap = () => ++read >= OTHER_PAGES_CHECKED;
    if (atCap() || await existingPageUse(ctx, other, storageId, atCap)) return true;
  }
  return false;
}

/** The files content points at: an image, file block or link to one. */
function fileIdsIn(blocks: unknown[]) {
  const ids = new Set<string>();
  visitFileReferences(blocks, id => { ids.add(id); });
  return ids;
}

/**
 * A page shows only files attached to it (KOB-406). A file another page claims is read through that page's
 * access and goes when it is taken off there, so content that newly shows one is refused: upload the file to
 * this page instead. A file the page already showed keeps its place, so older pages stay editable.
 */
export async function checkFileLinks(ctx: MutationCtx, docId: Id<'docs'>, blocks: unknown[], previous: unknown[] = []) {
  const old = fileIdsIn(previous);
  for (const id of fileIdsIn(blocks)) {
    if (old.has(id)) continue;
    const storageId = ctx.db.system.normalizeId('_storage', id);
    if (!storageId) continue;
    const claims = await ctx.db.query('docMedia').withIndex('by_storageId', q => q.eq('storageId', storageId)).take(2);
    if (claims.some(c => c.docId !== docId)) fail('forbidden', 'That file is attached to another page. Upload it to this page instead.');
  }
}

/**
 * Takes a file off a page. A file the page still shows is kept: remove it from the page first. A file
 * an older revision or another page shows leaves the attachment list but stays readable, so that
 * revision still opens and restores whole and that page still shows it. Otherwise its bytes are deleted.
 */
export async function detachFile(ctx: MutationCtx, me: Doc<'members'>, a: { docId: Id<'docs'>; storageId: Id<'_storage'> }) {
  const found = await ctx.db.get('docs', a.docId);
  if (!found || found.archived || found.workspaceId !== me.workspaceId || me.removed) fail('forbidden', 'No access to that document');
  const ac = access(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(found))).docs, 'edit')) fail('forbidden', 'No edit access to that document');
  // Typing not yet in the page row may show the file: record it first, as every guard does.
  const { settleEdits } = await import('./prosemirror');
  const doc = (await settleEdits(ctx, found._id)) ? (await ctx.db.get('docs', found._id))! : found;
  const { docMedia: claims, count } = await claimsOf(ctx, a.storageId);
  const claim = claims.find(c => c.docId === doc._id);
  if (!claim || claim.removedAt) fail('not_found', 'That file is not attached to this page');
  if (contentUses(doc, a.storageId)) fail('conflict', 'The page still shows this file. Remove it from the page first.');
  if (doc.databaseRowId) {
    const row = await ctx.db.get('databaseRows', doc.databaseRowId);
    if (row?.pageId === doc._id) {
      const database = await ctx.db.get('databases', row.databaseId);
      if (database?.properties.some((p) => {
        const value = row.values[p.id];
        return p.type === 'files' && Array.isArray(value) && value.includes(a.storageId);
      })) fail('bad_request', 'A Files property of this row still lists that file. Remove it there first.');
    }
  }
  if ((await revisionUses(ctx, doc._id, a.storageId)) || (await elsewhereUses(ctx, doc, a.storageId))) {
    await ctx.db.patch('docMedia', claim._id, { removedAt: Date.now() });
    await ctx.db.patch('docs', doc._id, { updatedAt: Date.now(), updatedBy: me._id });
    return null;
  }
  if (count > 1) await blockAmbiguousFile(a.storageId);
  await ctx.db.delete('docMedia', claim._id);
  // The claim was the only way to read the file, so its bytes go too.
  if (count === 1 && (await ctx.db.system.get('_storage', a.storageId))) await ctx.storage.delete(a.storageId);
  await ctx.db.patch('docs', doc._id, { updatedAt: Date.now(), updatedBy: me._id });
  return null;
}

export const detach = mutation({
  args: { docId: v.id('docs'), storageId: v.id('_storage') }, returns: v.null(),
  handler: async (ctx, a) => { const { me } = await uploadTarget(ctx, a.docId); return detachFile(ctx, me, a); },
});

export const attach = mutation({
  args: { docId: v.id('docs'), storageId: v.id('_storage'), name: v.string() }, returns: metadataV,
  handler: async (ctx, a) => { const { me } = await uploadTarget(ctx, a.docId); return attachFile(ctx, me, a); },
});

/** Pasting a file into another page gives the new page its own attachment. */
export const copy = mutation({
  args: { docId: v.id('docs'), storageId: v.id('_storage') }, returns: v.id('_storage'),
  handler: async (ctx, a) => (await copyAttachments(ctx, a.docId, [a.storageId]))[0],
});

export const copyBatch = mutation({
  args: { docId: v.id('docs'), storageIds: v.array(v.id('_storage')) }, returns: v.array(v.id('_storage')),
  handler: async (ctx, a) => {
    if (!a.storageIds.length || a.storageIds.length > MAX_PASTED_FILES) fail('bad_request', TOO_MANY_PASTED_FILES);
    return copyAttachments(ctx, a.docId, a.storageIds);
  },
});

async function copyAttachments(ctx: MutationCtx, docId: Id<'docs'>, storageIds: Id<'_storage'>[]) {
  const { me } = await uploadTarget(ctx, docId);
  const sources: { storageId: Id<'_storage'>; name: string }[] = [];
  for (const storageId of new Set(storageIds)) {
    const source = await readFileFor(ctx, me, { storageId });
    const claims = await claimsOf(ctx, storageId);
    if (claims.docMedia[0]?.docId === docId) continue;
    if (source.size > 100 * 1024 * 1024) fail('bad_request', 'No valid recent upload');
    sources.push(source);
  }
  if (!sources.length) return storageIds;
  const { rows: existing } = await takeVisible(ctx.db.query('docMedia').withIndex('by_docId', q => q.eq('docId', docId)), 500, a => !a.removedAt);
  if (existing.length + sources.length > 500) fail('bad_request', 'Document has too many attachments');
  const copies = new Map<Id<'_storage'>, Id<'_storage'>>();
  const copied = await copyStoredFiles(sources.map(source => source.storageId), { workspaceId: me.workspaceId, owner: me._id });
  for (const [index, source] of sources.entries()) {
    const storageId = copied[index] as Id<'_storage'>;
    await attachFile(ctx, me, { docId, storageId, name: source.name });
    copies.set(source.storageId, storageId);
  }
  return storageIds.map(storageId => copies.get(storageId) ?? storageId);
}

/** The editor's private file URLs. Compare the whole URL against the configured storage origin. */
function fileReference(url: string, origin: string) {
  const canonical = /^atlas:\/\/file\/([A-Za-z0-9_-]+)$/.exec(url);
  if (canonical) return canonical[1];
  try {
    const base = new URL(origin);
    const parsed = new URL(url, base);
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith('/api/storage/')) return;
    const id = parsed.searchParams.get('storageId');
    if (id && /^[A-Za-z0-9_-]+$/.test(id)) return id;
  } catch {
    // Invalid URLs do not identify a stored file.
  }
}

/** BlockNote URLs and ProseMirror link marks use url or href. A visitor may replace the whole URL. */
export function visitFileReferences(value: unknown, visit: (storageId: string) => string | void) {
  const origin = publicOrigin();
  function walk(node: unknown) {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
    } else if (node && typeof node === 'object') {
      const row = node as Record<string, unknown>;
      for (const [key, child] of Object.entries(row)) {
        if ((key === 'url' || key === 'href') && typeof child === 'string') {
          const id = fileReference(child, origin);
          const replacement = id && visit(id);
          if (replacement) row[key] = replacement;
        } else walk(child);
      }
    }
  }
  walk(value);
}

type RetainedPlace = NonNullable<Doc<'docMedia'>['retainedPlace']>;

/** Carry a removed folder's restriction on claims and pending row purges scoped through it. */
export async function rebaseRetainedFiles(ctx: MutationCtx, folder: Doc<'folders'>, all: Map<Id<'folders'>, Doc<'folders'>>) {
  const affected = new Set<Id<'folders'>>();
  const rebase = <T extends RetainedPlace>(place: T, folderId: Id<'folders'>): T => {
    const retained = place.restrictedTo;
    const restrictedTo = retained && folder.restrictedTo
      ? retained.filter(member => folder.restrictedTo!.includes(member))
      : retained ?? folder.restrictedTo;
    return { ...place, folderId: folderId === folder._id ? folder.parentId : folderId, restrictedTo };
  };
  for (const id of all.keys()) {
    if (id !== folder._id) {
      if (!folder.restrictedTo) continue;
      let ancestor = all.get(id)?.parentId;
      for (let depth = 0; ancestor && ancestor !== folder._id && depth < 32; depth++) ancestor = all.get(ancestor)?.parentId;
      if (ancestor !== folder._id) continue;
    }
    affected.add(id);
    for await (const claim of ctx.db.query('docMedia').withIndex('by_retained_folder', q => q.eq('workspaceId', folder.workspaceId).eq('retainedPlace.folderId', id)))
      await ctx.db.patch('docMedia', claim._id, { retainedPlace: rebase(claim.retainedPlace!, id) });
  }
  for await (const log of ctx.db.query('deletions').withIndex('by_workspaceId', q => q.eq('workspaceId', folder.workspaceId))) {
    const place = log.rowPlace;
    if (place?.folderId && affected.has(place.folderId))
      await ctx.db.patch('deletions', log._id, { rowPlace: rebase(place, place.folderId) });
  }
}

/** A page without a resolved row or template cannot authorise a download. */
async function claimPlace(ctx: Ctx, claim: Doc<'docMedia'>, doc: Doc<'docs'>, rowPlace?: RetainedPlace) {
  if (claim.workspaceId !== doc.workspaceId) return null;
  if (claim.retainedPlace) return claim.retainedPlace;
  if (rowPlace && rowPlace.projectId === doc.projectId) return rowPlace;
  try {
    const { projectId, folderId } = await docPlace(ctx, doc);
    return { projectId, folderId };
  } catch (err) {
    if (err instanceof ConvexError && (err.data as { code?: string })?.code === 'not_found') return null;
    throw err;
  }
}

/** Move the sole claim to a page that already refers to it, keeping its original access scope. */
export async function retainPageFile(ctx: MutationCtx, claim: Doc<'docMedia'>, purging: { table: string; id: string }[], rowPlace?: RetainedPlace) {
  if (purging.some(f => f.table === 'workspaces' && f.id === claim.workspaceId)) return false;
  if ((await claimsOf(ctx, claim.storageId)).count !== 1) return false;
  if (!(await ctx.db.system.get('_storage', claim.storageId))) return false;
  const source = await ctx.db.get('docs', claim.docId);
  const place = source && await claimPlace(ctx, claim, source, rowPlace);
  if (!place || purging.some(f => f.table === 'projects' && f.id === place.projectId)) return false;
  if (place.projectId) {
    const project = await ctx.db.get('projects', place.projectId);
    if (project?.workspaceId !== claim.workspaceId || project?.deletingAt) return false;
  }
  for await (const other of ctx.db.query('docs').withIndex('by_workspaceId', q => q.eq('workspaceId', claim.workspaceId))) {
    if (other._id === claim.docId || purging.some(f => f.table === 'docs' && f.id === other._id)) continue;
    if (!(await existingPageUse(ctx, other, claim.storageId))) continue;
    await ctx.db.patch('docMedia', claim._id, { docId: other._id, removedAt: claim.removedAt ?? Date.now(), retainedPlace: place });
    return true;
  }
  return false;
}

async function existingPageUse(ctx: MutationCtx, doc: Doc<'docs'>, storageId: Id<'_storage'>, atCap?: () => boolean) {
  if (contentUses(doc, storageId)) return true;
  if (await ctx.db.query('docEdits').withIndex('by_docId', q => q.eq('docId', doc._id)).first()) {
    const { liveDocument } = await import('./prosemirror');
    const { documentBlocks } = await import('./lib/document');
    if (shows('', documentBlocks((await liveDocument(ctx, doc._id)).doc), storageId)) return true;
  }
  for await (const r of ctx.db.query('docRevisions').withIndex('by_docId_and_revision', q => q.eq('docId', doc._id))) {
    if (r.workspaceId !== doc.workspaceId) continue;
    const markdown = r.markdown ?? '';
    if (!r.blocks?.length && !mayContainFileLink(markdown)) continue;
    if (shows(markdown, r.blocks, storageId) || atCap?.()) return true;
  }
  return false;
}

/** The workspace reached by an existing unambiguous claim, independent of storage ownership. */
export async function claimedFileWorkspace(ctx: MutationCtx, storageId: Id<'_storage'>) {
  const claims = await claimsOf(ctx, storageId);
  if (claims.count !== 1) return null;
  const stored = await ctx.db.system.get('_storage', storageId) as { ambiguousClaims?: boolean } | null;
  if (stored?.ambiguousClaims) return null;
  const [page] = claims.docMedia;
  if (page) {
    const doc = await ctx.db.get('docs', page.docId);
    return doc && await claimPlace(ctx, page, doc) ? doc.workspaceId : null;
  }
  const [shot] = claims.issueMedia;
  if (shot) {
    const issue = await ctx.db.get('issues', shot.issueId);
    return issue?.workspaceId === shot.workspaceId ? issue.workspaceId : null;
  }
  const board = await ctx.db.get('boards', claims.boardMedia[0].boardId);
  return board?.workspaceId ?? null;
}
