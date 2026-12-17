// Rich document operations for device and scoped cloud clients. Conversion happens
// in actions; every final write re-resolves the caller in its own transaction.
import { v, ConvexError } from 'convex/values';
import { internalAction, internalMutation, internalQuery } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { MAX_DOCUMENT_LENGTH } from '../shared/markdownLength';
import { agentFor, callerFor, docFor, projectFor, folderFor } from './agentApi';
import { access, assertCanAt, fail, REVOKED_CONNECTION } from './lib/access';
import { agentGrantLive, principalFor } from './mcpOAuth';
import { createDoc } from './docs';
import { initializeDocument } from './prosemirror';
import { blocksNode, documentMarkdown } from './lib/document';
import { archiveOriginMatches } from './lib/knowledge';
import { exportPageFor, importDocumentFor, pageFor, type KnowledgeCaller } from './knowledge';
import { revisionContent } from './lib/revisions';

const callerArgs = {
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  mcpTokenHash: v.optional(v.string()),
};
const requestArgs = { ...callerArgs, grantTokenHash: v.optional(v.string()), action: v.string(), args: v.any() };
type RequestArgs = KnowledgeCaller & { action: string; args: unknown; grantTokenHash?: string };
type Args = Record<string, unknown>;
export const RICH_ACTIONS = new Set([
  'doc_read',
  'doc_write',
  'doc_restore',
  'knowledge_import',
  'knowledge_export',
  'knowledge_restore',
]);
const writes = new Set(['doc_write', 'doc_restore', 'knowledge_import', 'knowledge_restore']);
function object(value: unknown): Args {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) fail('bad_request', 'args must be an object');
  return value as Args;
}
function text(a: Args, key: string, max = 500): string | undefined {
  const value = a[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) fail('bad_request', `Invalid ${key}`);
  return value;
}
function version(a: Args, key: string) {
  const value = a[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('bad_request', `Invalid ${key}`);
  return value;
}
/** Documents per export page. One is the default: a rich document can fill most of a serverless response
 *  by itself, so a caller asks for more only when it knows its documents are small. A limit is the most a
 *  page holds, so one above the maximum is served at the maximum: installed device kits ask for 50. */
const EXPORT_PAGE = 1;
export const EXPORT_PAGE_MAX = 10;
function exportLimit(a: Args) {
  const value = a.limit ?? EXPORT_PAGE;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) fail('bad_request', 'limit must be a whole number, 1 or more');
  return Math.min(value, EXPORT_PAGE_MAX);
}
function explicitCreation(a: Args) {
  if (a.create !== undefined && typeof a.create !== 'boolean') fail('bad_request', 'create must be a boolean');
  if (a.create !== true) return false;
  if (a.id !== undefined || a.expectedRevision !== undefined || a.baseVersion !== undefined)
    fail('bad_request', 'Explicit creation requires a title without id, expectedRevision or baseVersion');
  if (!text(a, 'title', 200)?.trim()) fail('bad_request', 'A title is required for a new document');
  return true;
}
/** The page title is shown above the content, so a leading "# Title" line would repeat it. */
export function withoutTitleHeading(markdown: string, title: string | undefined): string {
  if (!title?.trim()) return markdown;
  const match = /^\s*#[ \t]+(.+?)[ \t#]*(?:\r?\n|$)/.exec(markdown);
  return match && match[1].trim().toLowerCase() === title.trim().toLowerCase()
    ? markdown.slice(match[0].length).replace(/^\s*\n/, '')
    : markdown;
}
function input(a: Args): { markdown?: string; blocks?: unknown[] } {
  const markdown = a.markdown;
  if (markdown !== undefined && (typeof markdown !== 'string' || markdown.length > MAX_DOCUMENT_LENGTH))
    fail('bad_request', 'Invalid markdown');
  if (a.blocks !== undefined && !Array.isArray(a.blocks)) fail('bad_request', 'blocks must be an array');
  if ((markdown === undefined) === (a.blocks === undefined))
    fail('bad_request', 'Provide exactly one of markdown or blocks');
  return { markdown, blocks: a.blocks as unknown[] | undefined };
}

/** Recovery snapshots carry stable file references, never expiring caller capabilities. */
function archiveBlocks(blocks: unknown[], attachments: { storageId: string; url: string }[]) {
  const files = new Map(attachments.map((file) => [file.storageId, new URL(file.url)]));
  const url = (value: string) => {
    let parsed: URL;
    try {
      parsed = new URL(value, 'https://archive.invalid');
    } catch {
      return value;
    }
    const storageId = parsed.searchParams.get('storageId');
    const file = storageId && files.get(storageId);
    if (!file || parsed.pathname !== file.pathname || !archiveOriginMatches(value, parsed, file)) return value;
    return `atlas://file/${storageId}`;
  };
  const inline = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(inline);
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>,
      copy = { ...node };
    if (node.type === 'link' && typeof node.href === 'string') copy.href = url(node.href);
    for (const key of ['content', 'rows', 'cells']) if (node[key] !== undefined) copy[key] = inline(node[key]);
    return copy;
  };
  const block = (value: unknown): unknown => {
    const node = value as Record<string, unknown>,
      copy = { ...node };
    if (node.content !== undefined) copy.content = inline(node.content);
    if (Array.isArray(node.children)) copy.children = node.children.map(block);
    if (
      ['image', 'file', 'audio', 'video'].includes(String(node.type)) &&
      node.props &&
      typeof node.props === 'object'
    ) {
      const props = { ...(node.props as Record<string, unknown>) };
      if (typeof props.url === 'string') props.url = url(props.url);
      copy.props = props;
    }
    return copy;
  };
  return blocks.map(block);
}
async function member(ctx: QueryCtx | MutationCtx, req: RequestArgs, recordAction = false) {
  if (!RICH_ACTIONS.has(req.action)) fail('bad_request', 'Unknown document operation');
  if (req.mcpTokenHash !== undefined) {
    if (
      !req.mcpTokenHash ||
      req.tokenHash !== undefined ||
      req.agent !== undefined ||
      req.action === 'knowledge_restore'
    )
      fail('forbidden', 'This operation is unavailable to cloud clients');
    const p = await principalFor(ctx, req.mcpTokenHash);
    if (!p || (writes.has(req.action) && p.scope !== 'write'))
      fail('forbidden', 'The connection does not allow this operation');
    return p.member;
  }
  if (!req.tokenHash) fail('unauthorized', 'A device key is required');
  if (req.grantTokenHash !== undefined && !(await agentGrantLive(ctx, req.grantTokenHash, req.tokenHash))) fail('forbidden', REVOKED_CONNECTION);
  return recordAction
    ? (await agentFor(ctx as MutationCtx, req.tokenHash, req.agent ?? '')).me
    : (await callerFor(ctx, req.tokenHash, req.agent ?? '')).me;
}
function caller(req: RequestArgs, me: Doc<'members'>): KnowledgeCaller {
  return req.mcpTokenHash ? { mcpTokenHash: req.mcpTokenHash } : { tokenHash: req.tokenHash, agent: me.name };
}

function workspace(a: Args, me: Doc<'members'>) {
  const supplied = text(a, 'workspaceId', 200);
  if (supplied !== undefined && supplied !== me.workspaceId) fail('not_found', 'No such workspace');
}

// Only first use of a valid local name needs a mutation. Repeated reads never
// touch the key heartbeat or mark a run as having changed something in Atlas.
export const initializeCaller = internalMutation({
  args: requestArgs,
  returns: v.null(),
  handler: async (ctx, req) => {
    if (!(await member(ctx, req))) await member(ctx, req, true);
    return null;
  },
});

export const context = internalQuery({
  args: requestArgs,
  handler: async (ctx, req) => {
    const me = await member(ctx, req);
    if (!me) return { needsMember: true as const };
    const a = object(req.args);
    workspace(a, me);
    const newPage = req.action === 'doc_write' && explicitCreation(a);
    // These resolvers perform no mutations unless project creation is requested.
    const project = await projectFor(ctx as MutationCtx, me, text(a, 'project'));
    const folder = await folderFor(access(ctx, me), project, text(a, 'folder'));
    let doc: Doc<'docs'> | null = null;
    let historic: Doc<'docRevisions'> | null = null;
    if (!newPage && ['doc_read', 'doc_write', 'doc_restore'].includes(req.action)) {
      const ref = text(a, 'id') ?? text(a, 'title', 200);
      if (!ref) fail('bad_request', 'Give a document id or title');
      try {
        doc = await docFor(ctx as MutationCtx, me, { ...a, id: ref }, { creating: req.action === 'doc_write' });
      } catch (e) {
        if (
          req.action !== 'doc_write' ||
          a.id !== undefined ||
          !(e instanceof ConvexError) ||
          (e.data as { code?: string }).code !== 'not_found'
        )
          throw e;
      }
      if (doc && writes.has(req.action))
        await assertCanAt(ctx, me, await access(ctx, me).docPlace(doc), 'docs', 'edit', 'document');
      if (req.action === 'doc_restore') {
        const revision = version(a, 'revision');
        if (revision === undefined) fail('bad_request', 'revision is required');
        historic = await ctx.db
          .query('docRevisions')
          .withIndex('by_docId_and_revision', (q) => q.eq('docId', doc!._id).eq('revision', revision))
          .unique();
        if (!historic) fail('not_found', 'No such document revision');
      }
    }
    let page = null;
    if (req.action === 'knowledge_export') {
      let archive = { stage: 0, cursor: null as string | null };
      const cursor = text(a, 'cursor', 36_000);
      if (cursor) {
        try {
          const parsed = JSON.parse(cursor);
          if (
            parsed.version !== 1 ||
            ![0, 1].includes(parsed.stage) ||
            (parsed.cursor !== null && typeof parsed.cursor !== 'string')
          )
            throw new Error();
          archive = { stage: parsed.stage, cursor: parsed.cursor };
        } catch {
          fail('bad_request', 'Invalid export cursor');
        }
      }
      const scanned = await pageFor(ctx, me, {
        workspaceId: me.workspaceId,
        projectId: project?._id,
        archived: archive.stage === 1,
        ...(folder ? { folderId: folder._id } : {}),
        paginationOpts: { numItems: exportLimit(a), cursor: archive.cursor },
      });
      const isDone = scanned.isDone && archive.stage === 1;
      page = {
        ...scanned,
        isDone,
        continueCursor: isDone
          ? ''
          : JSON.stringify({
              version: 1,
              stage: scanned.isDone ? 1 : archive.stage,
              cursor: scanned.isDone ? null : scanned.continueCursor,
            }),
      };
    }
    return { needsMember: false as const, me, doc, historic, projectId: project?._id, folderId: folder?._id, page };
  },
});

export const createWrite = internalMutation({
  args: { ...requestArgs, content: v.string() },
  handler: async (ctx, req) => {
    const me = (await member(ctx, req, true))!;
    const a = object(req.args);
    workspace(a, me);
    const newPage = explicitCreation(a);
    if (a.id !== undefined || version(a, 'expectedRevision') !== undefined || version(a, 'baseVersion') !== undefined)
      fail('conflict', 'Read the existing document before replacing it');
    const title = text(a, 'title', 200)?.trim();
    if (!title) fail('bad_request', 'A title is required for a new document');
    const project = await projectFor(ctx, me, text(a, 'project'));
    const folder = await folderFor(access(ctx, me), project, text(a, 'folder'));
    if (!newPage) {
      try {
        await docFor(ctx, me, { id: title, project: project?._id }, { creating: true });
        fail('conflict', 'That document was created; read it before replacing it');
      } catch (e) {
        if (!(e instanceof ConvexError) || (e.data as { code?: string }).code !== 'not_found') throw e;
      }
    }
    const docId = await createDoc(ctx, me, { title, projectId: project?._id, folderId: folder?._id }, { seed: false });
    const result = await initializeDocument(ctx, docId, me._id, req.content, 'Agent document creation');
    return { ...result, id: docId, documentId: docId, created: true };
  },
});

/** Writes return the new guards, not the document: agents read it again only when needed. */
function written(id: Id<'docs'>, result: { revision: number; baseVersion: number }, created: boolean) {
  return { id, documentId: id, created, revision: result.revision, baseVersion: result.baseVersion };
}

export const call = internalAction({
  args: requestArgs,
  handler: async (ctx, req): Promise<unknown> => {
    const a = object(req.args);
    let c = await ctx.runQuery(internal.knowledgeTransport.context, req);
    if (c.needsMember) {
      await ctx.runMutation(internal.knowledgeTransport.initializeCaller, req);
      c = await ctx.runQuery(internal.knowledgeTransport.context, req);
      if (c.needsMember) fail('unauthorized', 'The device caller is unavailable');
    }
    const auth = caller(req, c.me);
    if (req.action === 'knowledge_restore') {
      const restoreArgs = { ...a };
      delete restoreArgs.workspaceId;
      return ctx.runAction(internal.knowledgeRestore.call, { ...restoreArgs, ...auth } as never);
    }
    if (req.action === 'doc_read') {
      const format = text(a, 'format', 20) ?? 'markdown';
      if (!['markdown', 'blocks'].includes(format)) fail('bad_request', 'format must be markdown or blocks');
      const live = await ctx.runAction(internal.docsNode.readDocument, { docId: c.doc!._id, ...auth });
      return {
        id: live.doc._id,
        title: live.doc.title,
        revision: live.revision,
        baseVersion: live.baseVersion,
        ...(format === 'blocks' ? { blocks: live.blocks } : { markdown: live.markdown }),
      };
    }
    if (req.action === 'doc_write' || req.action === 'doc_restore') {
      const mode = text(a, 'mode', 20) ?? 'replace';
      if (!['replace', 'append'].includes(mode)) fail('bad_request', 'mode must be replace or append');
      const content =
        req.action === 'doc_restore'
          ? c.historic!.blocks
            ? { blocks: c.historic!.blocks as unknown[] }
            : { markdown: revisionContent(c.historic!).markdown }
          : input(a);
      // Not for append: there the heading starts a new section, wherever it lands.
      if (req.action === 'doc_write' && content.markdown !== undefined && (!c.doc || mode === 'replace'))
        content.markdown = withoutTitleHeading(content.markdown, c.doc?.title ?? text(a, 'title', 200));
      if (!c.doc) {
        const prepared = await ctx.runAction(internal.docsNode.prepareDocument, content);
        const made = await ctx.runMutation(internal.knowledgeTransport.createWrite, {
          ...req,
          content: prepared.content,
        });
        return written(made.id, made, true);
      }
      const result = await ctx.runAction(internal.docsNode.writeDocument, {
        docId: c.doc._id,
        ...auth,
        ...(req.grantTokenHash !== undefined ? { grantTokenHash: req.grantTokenHash } : {}),
        ...content,
        mode: req.action === 'doc_restore' ? 'replace' : (mode as 'replace' | 'append'),
        expectedRevision: version(a, 'expectedRevision'),
        baseVersion: version(a, 'baseVersion'),
        reason: req.action === 'doc_restore' ? `Restore revision ${c.historic!.revision}` : 'Agent document edit',
        ...(req.action === 'doc_restore' ? { kind: 'restore' as const, restoredFrom: c.historic!.revision } : {}),
      });
      return written(c.doc._id, result, false);
    }
    if (req.action === 'knowledge_import') {
      const sourceId = text(a, 'sourceId'),
        sourceHash = text(a, 'sourceHash'),
        title = text(a, 'title', 200);
      if (!sourceId || !sourceHash || !title) fail('bad_request', 'sourceId, sourceHash and title are required');
      const result = await importDocumentFor(
        ctx,
        c.me,
        {
          workspaceId: c.me.workspaceId,
          projectId: c.projectId,
          folderId: c.folderId,
          sourceId,
          sourceHash,
          title,
          ...input(a),
          ...(typeof a.markdown === 'string' ? { markdown: withoutTitleHeading(a.markdown, title) } : {}),
          sourceUrl: text(a, 'sourceUrl', 4000),
          expectedRevision: version(a, 'expectedRevision'),
          baseVersion: version(a, 'baseVersion'),
        },
        auth,
      );
      return { ...result, id: result.docId, documentId: result.docId };
    }
    if (req.action === 'knowledge_export') {
      const documents = [];
      for (const d of c.page!.page) {
        const e = await exportPageFor(ctx, c.me, { docId: d._id }, auth);
        if (!e.linksComplete) fail('bad_request', 'Document has too many links for complete recovery');
        const attachments = [];
        for (const file of e.attachments) {
          const info = await ctx.runQuery(internal.knowledgeTransport.fileInfo, { ...auth, storageId: file.storageId });
          attachments.push(info);
        }
        const blocks = archiveBlocks(e.blocks, attachments);
        documents.push({
          ...e.doc,
          id: e.doc._id,
          documentId: e.doc._id,
          markdown: documentMarkdown(blocksNode(blocks)),
          blocks,
          revision: e.revision,
          baseVersion: e.baseVersion,
          links: e.links.map((d) => ({ id: d._id })),
          attachments: attachments.map((file) => ({ ...file, url: `atlas://file/${file.storageId}` })),
        });
      }
      return { documents, nextCursor: c.page!.isDone ? null : c.page!.continueCursor, isDone: c.page!.isDone };
    }
    fail('bad_request', 'Unknown document operation');
  },
});

// Kept internal so public callers cannot assert a credential hash.
export const fileInfo = internalQuery({
  args: { ...callerArgs, storageId: v.id('_storage') },
  handler: async (ctx, a) => {
    const me = await member(ctx, { ...a, action: 'knowledge_export', args: {} });
    if (!me) fail('unauthorized', 'Check in before reading files');
    const { readFileFor } = await import('./filesAccess');
    return readFileFor(ctx, me, { storageId: a.storageId });
  },
});
