import { v, type Infer } from 'convex/values';
import { internal } from './_generated/api';
import { internalAction, internalMutation, type MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { agentFor, folderFor, projectFor } from './agentApi';
import { createDoc } from './docs';
import { access, assertCanAt, atLeast, fail } from './lib/access';
import { blocksNode, documentBlocks, parseDocument } from './lib/document';
import { MAX_DOCUMENT_DEPTH, MAX_LINKS, reviewDate, tags } from './lib/knowledge';
import { moveFor, updateMetadataFor } from './knowledge';
import { commitPreparedDocument, initializeDocument } from './prosemirror';

const args = {
  document: v.any(),
  mode: v.union(v.literal('copy'), v.literal('update')),
  phase: v.union(v.literal('content'), v.literal('links')),
  expectedRevision: v.optional(v.number()),
  baseVersion: v.optional(v.number()),
  project: v.optional(v.string()),
  folder: v.optional(v.string()),
  idMap: v.optional(v.record(v.string(), v.string())),
  storageMap: v.optional(v.record(v.string(), v.object({ storageId: v.string(), url: v.string() }))),
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  mcpTokenHash: v.optional(v.string()),
};
type RestoreArgs = Infer<ReturnType<typeof _validator>>;
function _validator() {
  return v.object(args);
}
type ArchiveDocument = {
  _id: string;
  workspaceId?: string;
  projectId?: string;
  folderId?: string;
  parentId?: string;
  archived?: boolean;
  title: string;
  markdown?: string;
  blocks?: unknown[];
  icon?: string;
  docType?: Doc<'docs'>['docType'];
  sourceUrl?: string;
  sourceId?: string;
  sourceHash?: string;
  tags?: string[];
  reviewDueAt?: number;
  supersededBy?: string;
  restoreProvenance?: {
    documentId: string;
    workspaceId?: string;
    sourceId?: string;
    sourceHash?: string;
    restoredAt: number;
  };
  links?: { id?: string; _id?: string }[];
  attachments?: { storageId: string; url?: string; size?: number; contentType?: string }[];
};
type RestoreResult = { documentId: Id<'docs'>; revision: number; baseVersion: number };
const result = v.object({ documentId: v.id('docs'), revision: v.number(), baseVersion: v.number() });
const mediaTypes = new Set(['image', 'file', 'audio', 'video']);
const own = <T>(map: Record<string, T> | undefined, key: string): T | undefined =>
  map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;

function archive(a: RestoreArgs): ArchiveDocument {
  const d = a.document as ArchiveDocument;
  if (!d || typeof d !== 'object' || Array.isArray(d) || JSON.stringify(d).length > 2_000_000)
    fail('bad_request', 'Invalid or oversized archive document');
  for (const key of ['_id', 'workspaceId', 'projectId', 'folderId', 'parentId', 'supersededBy'] as const) {
    if (d[key] !== undefined && (typeof d[key] !== 'string' || !d[key] || d[key].length > 200))
      fail('bad_request', 'Invalid archive document ID');
  }
  if (!d._id || typeof d.title !== 'string' || !d.title.trim() || d.title.length > 200)
    fail('bad_request', 'Use a nonempty archive title of at most 200 characters');
  if (d.archived !== undefined && typeof d.archived !== 'boolean') fail('bad_request', 'Invalid archive state');
  if (d.blocks !== undefined && !Array.isArray(d.blocks)) fail('bad_request', 'Invalid archive blocks');
  if (d.blocks === undefined && typeof d.markdown !== 'string') fail('bad_request', 'Archive content is missing');
  if (d.icon !== undefined && (typeof d.icon !== 'string' || d.icon.length > 200))
    fail('bad_request', 'Invalid archive icon');
  if (d.sourceUrl !== undefined && (typeof d.sourceUrl !== 'string' || d.sourceUrl.length > 4000))
    fail('bad_request', 'Invalid archive source URL');
  for (const value of [d.sourceId, d.sourceHash, d.restoreProvenance?.sourceId, d.restoreProvenance?.sourceHash])
    if (value !== undefined && (typeof value !== 'string' || value.length > 500))
      fail('bad_request', 'Invalid archive source provenance');
  if (
    d.restoreProvenance !== undefined &&
    (!d.restoreProvenance ||
      typeof d.restoreProvenance !== 'object' ||
      typeof d.restoreProvenance.documentId !== 'string' ||
      !d.restoreProvenance.documentId ||
      d.restoreProvenance.documentId.length > 200 ||
      (d.restoreProvenance.workspaceId !== undefined &&
        (typeof d.restoreProvenance.workspaceId !== 'string' || d.restoreProvenance.workspaceId.length > 200)))
  )
    fail('bad_request', 'Invalid archive restore provenance');
  if (d.docType !== undefined && !['note', 'brief', 'decision', 'procedure', 'reference'].includes(d.docType))
    fail('bad_request', 'Invalid archive document type');
  if (d.tags !== undefined && (!Array.isArray(d.tags) || d.tags.some((t) => typeof t !== 'string')))
    fail('bad_request', 'Invalid archive tags');
  tags(d.tags);
  reviewDate(d.reviewDueAt);
  for (const version of [a.expectedRevision, a.baseVersion])
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
      fail('bad_request', 'Invalid restore version');
  if ((a.mode === 'update' || a.phase === 'links') && a.expectedRevision === undefined && a.baseVersion === undefined)
    fail('bad_request', 'Archive replacement requires expectedRevision or baseVersion');
  if (a.mode === 'copy' && a.phase === 'content' && (a.expectedRevision !== undefined || a.baseVersion !== undefined))
    fail('bad_request', 'A new archive copy has no current revision');
  if (Object.keys(a.idMap ?? {}).length > 10_000 || Object.keys(a.storageMap ?? {}).length > 10_000)
    fail('bad_request', 'Archive mapping is too large');
  if (
    d.links !== undefined &&
    (!Array.isArray(d.links) ||
      d.links.length > MAX_LINKS ||
      d.links.some((link) => !link || typeof link !== 'object' || typeof (link.id ?? link._id) !== 'string'))
  )
    fail('bad_request', 'Invalid archive links');
  if (
    d.attachments !== undefined &&
    (!Array.isArray(d.attachments) ||
      d.attachments.length > MAX_LINKS ||
      d.attachments.some(
        (file) =>
          !file ||
          typeof file !== 'object' ||
          typeof file.storageId !== 'string' ||
          !file.storageId ||
          (file.url !== undefined && typeof file.url !== 'string') ||
          (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0)) ||
          (file.contentType !== undefined && typeof file.contentType !== 'string'),
      ))
  )
    fail('bad_request', 'Invalid archive attachments');
  return d;
}

async function visibleDoc(ctx: MutationCtx, me: Doc<'members'>, ref: string, edit = false) {
  const id = ctx.db.normalizeId('docs', ref);
  const doc = id && (await ctx.db.get('docs', id));
  if (!doc || doc.archived || doc.workspaceId !== me.workspaceId) fail('not_found', 'No such restore document');
  const ac = access(ctx, me);
  if (!atLeast((await ac.at(await ac.docPlace(doc))).docs, edit ? 'edit' : 'view'))
    fail('not_found', 'No such restore document');
  return doc;
}

/** No archived identity, workspace, review authority, or source baseline is trusted. */
async function state(ctx: MutationCtx, a: RestoreArgs) {
  const d = archive(a);
  if (a.mcpTokenHash !== undefined || !a.tokenHash || !a.agent)
    fail('forbidden', 'Archive restore requires a local device caller');
  const { me } = await agentFor(ctx, a.tokenHash, a.agent);
  const ac = access(ctx, me);
  const mappedTarget = own(a.idMap, d._id);
  const target =
    a.phase === 'links' || a.mode === 'update'
      ? await visibleDoc(
          ctx,
          me,
          a.phase === 'links'
            ? (mappedTarget ?? fail('bad_request', 'Map the restored document ID'))
            : (mappedTarget ?? d._id),
          true,
        )
      : undefined;
  // Content copies accept the already mapped parent sent by the parent-first importer.
  const parentRef =
    d.parentId &&
    (a.phase === 'links'
      ? (own(a.idMap, d.parentId) ?? fail('bad_request', 'Missing parent document mapping'))
      : (own(a.idMap, d.parentId) ?? d.parentId));
  const parent = parentRef ? await visibleDoc(ctx, me, parentRef) : undefined;
  const projectRef =
    a.project ?? target?.projectId ?? parent?.projectId ?? (d.workspaceId === me.workspaceId ? d.projectId : undefined);
  const project = await projectFor(ctx, me, projectRef);
  const origin = target && (await ac.docPlace(target));
  const inherited = parent && (await ac.docPlace(parent));
  const folderRef =
    a.folder ??
    origin?.folderId ??
    inherited?.folderId ??
    (a.project === undefined && d.workspaceId === me.workspaceId ? d.folderId : undefined);
  const folder = await folderFor(ac, project, folderRef);
  if (target && (target.projectId !== project?._id || origin?.folderId !== folder?._id))
    fail('not_found', 'The restore target is outside the selected project or folder');
  if (parent && (parent.projectId !== project?._id || inherited?.folderId !== folder?._id))
    fail('bad_request', 'The restored parent is outside the selected project or folder');
  await assertCanAt(ctx, me, { projectId: project?._id, folderId: folder?._id }, 'docs', 'edit', 'restore destination');
  if (parent) {
    let node: Doc<'docs'> | null = parent;
    const seen = new Set<string>(target ? [target._id] : []);
    let depth = 0;
    while (node) {
      if (
        seen.has(node._id) ||
        ++depth >= MAX_DOCUMENT_DEPTH ||
        node.workspaceId !== me.workspaceId ||
        node.projectId !== project?._id
      )
        fail('bad_request', 'Invalid restored document hierarchy');
      seen.add(node._id);
      const parentId: Id<'docs'> | undefined = node.parentId;
      node = parentId ? await ctx.db.get('docs', parentId) : null;
      if (parentId && !node) fail('bad_request', 'Invalid restored document hierarchy');
    }
  }
  return { d, me, target, parent, project, folder };
}

export const authorize = internalMutation({
  args,
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, a) => {
    const { target } = await state(ctx, a);
    return target ? (target.metadataVersion ?? 0) : null;
  },
});

function docUrl(value: string): { id: string; suffix: string; atlas: boolean } | null {
  const atlas = /^atlas:\/\/doc\/([^/?#]+)([?#].*)?$/.exec(value);
  if (atlas) return { id: atlas[1], suffix: atlas[2] ?? '', atlas: true };
  const path = /^(?:https?:\/\/[^/]+)?\/(?:w\/[^/]+\/(?:p\/[^/]+\/)?)?docs\/([^/?#]+)([?#].*)?$/.exec(value);
  return path ? { id: path[1], suffix: path[2] ?? '', atlas: false } : null;
}
export function fileId(value: string): string | undefined {
  const atlas = /^atlas:\/\/file\/([^/?#]+)(?:[?#].*)?$/.exec(value);
  if (atlas) return atlas[1];
  try {
    const parsed = new URL(value, 'https://archive.invalid');
    return parsed.pathname.startsWith('/api/storage/')
      ? (parsed.searchParams.get('storageId') ?? undefined)
      : undefined;
  } catch {
    return undefined;
  }
}

async function remap(ctx: MutationCtx, a: RestoreArgs, s: Awaited<ReturnType<typeof state>>, blocks: unknown[]) {
  const target = s.target!;
  const docs = new Map<string, Doc<'docs'>>();
  const mappedDoc = async (old: string) => {
    if (docs.has(old)) return docs.get(old)!;
    const ref = own(a.idMap, old) ?? fail('bad_request', `Missing document mapping for ${old}`);
    const doc = await visibleDoc(ctx, s.me, ref);
    docs.set(old, doc);
    return doc;
  };
  const files = new Map<string, string>();
  const attachmentUrls = new Map((s.d.attachments ?? []).filter((f) => f.url).map((f) => [f.url!, f.storageId]));
  const mappedFile = async (old: string) => {
    if (files.has(old)) return files.get(old)!;
    const mapping = own(a.storageMap, old) ?? fail('bad_request', `Missing attachment mapping for ${old}`);
    const storageId = ctx.db.system.normalizeId('_storage', mapping.storageId);
    const rows =
      storageId &&
      (await ctx.db
        .query('docMedia')
        .withIndex('by_storageId', (q) => q.eq('storageId', storageId))
        .take(2));
    const board =
      storageId &&
      (await ctx.db
        .query('boardMedia')
        .withIndex('by_storageId', (q) => q.eq('storageId', storageId))
        .first());
    const meta = storageId && (await ctx.db.system.get('_storage', storageId));
    if (
      !rows ||
      rows.length !== 1 ||
      rows[0].docId !== target._id ||
      rows[0].workspaceId !== s.me.workspaceId ||
      board ||
      !meta
    )
      fail('forbidden', 'Mapped attachment does not belong to the restored document');
    const archived = s.d.attachments?.find((f) => f.storageId === old);
    if (
      archived &&
      ((archived.size !== undefined && archived.size !== meta.size) ||
        (archived.contentType !== undefined &&
          archived.contentType !== (meta.contentType ?? 'application/octet-stream')))
    )
      fail('bad_request', 'Mapped attachment metadata differs from the archive');
    // The upload URL must address this stored object, never an arbitrary replacement URL.
    const raw = meta as typeof meta & { path?: string };
    let url: URL;
    try {
      url = new URL(mapping.url);
    } catch {
      fail('bad_request', 'Invalid mapped attachment URL');
    }
    const current = await ctx.storage.getUrl(storageId);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== `/api/storage/${encodeURIComponent(raw.path ?? '')}` ||
      url.searchParams.get('storageId') !== storageId ||
      (current && new URL(current).origin !== url.origin)
    )
      fail('bad_request', 'Mapped attachment URL does not address the uploaded file');
    // Stored content keeps the stable file reference; download links are short-lived and
    // carry the uploader's signed context, so they are minted per reader instead.
    const reference = `atlas://file/${storageId}`;
    files.set(old, reference);
    return reference;
  };
  const url = async (value: string) => {
    const linked = docUrl(value);
    if (linked) {
      const doc = await mappedDoc(linked.id);
      return linked.atlas
        ? `atlas://doc/${doc._id}${linked.suffix}`
        : `/w/${s.me.workspaceId}/${doc.projectId ? `p/${doc.projectId}/` : ''}docs/${doc._id}${linked.suffix}`;
    }
    const storageId = attachmentUrls.get(value) ?? fileId(value);
    return storageId ? await mappedFile(storageId) : value;
  };
  // Visit only BlockNote link destinations and media props, including nested/table content.
  const inline = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map(inline));
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    const copy = { ...node };
    if (node.type === 'link' && typeof node.href === 'string') copy.href = await url(node.href);
    for (const key of ['content', 'rows', 'cells']) if (node[key] !== undefined) copy[key] = await inline(node[key]);
    return copy;
  };
  const block = async (value: unknown): Promise<unknown> => {
    const node = value as Record<string, unknown>;
    const copy = { ...node };
    if (node.content !== undefined) copy.content = await inline(node.content);
    if (Array.isArray(node.children)) copy.children = await Promise.all(node.children.map(block));
    if (mediaTypes.has(String(node.type)) && node.props && typeof node.props === 'object') {
      const props = { ...(node.props as Record<string, unknown>) };
      if (typeof props.url === 'string') props.url = await url(props.url);
      if (typeof props.storageId === 'string') {
        await mappedFile(props.storageId);
        props.storageId = own(a.storageMap, props.storageId)!.storageId;
      }
      copy.props = props;
    }
    return copy;
  };
  for (const link of s.d.links ?? []) await mappedDoc((link.id ?? link._id)!);
  for (const file of s.d.attachments ?? []) await mappedFile(file.storageId);
  const supersededBy = s.d.supersededBy ? (await mappedDoc(s.d.supersededBy))._id : undefined;
  const sourceUrl = s.d.sourceUrl && (await url(s.d.sourceUrl));
  return { blocks: await Promise.all(blocks.map(block)), supersededBy, sourceUrl };
}

/** Authorization, current scope, version checks, mappings, and writes share this transaction. */
export const commit = internalMutation({
  args: { ...args, content: v.string(), expectedMetadataVersion: v.optional(v.number()) },
  returns: result,
  handler: async (ctx, a): Promise<RestoreResult> => {
    const s = await state(ctx, a);
    const metadataVersion = s.target && (s.target.metadataVersion ?? 0);
    if (a.expectedMetadataVersion !== undefined && a.expectedMetadataVersion !== metadataVersion)
      fail('conflict', 'These details changed since you opened them; review the current details before saving');
    if (a.phase === 'links') {
      const mapped = await remap(ctx, a, s, documentBlocks(parseDocument(a.content)));
      const written = await commitPreparedDocument(ctx, s.me, {
        docId: s.target!._id,
        content: JSON.stringify(blocksNode(mapped.blocks).toJSON()),
        expectedRevision: a.expectedRevision,
        baseVersion: a.baseVersion,
        reason: 'Archive link restore',
        kind: 'restore',
      });
      await moveFor(ctx, s.me, {
        docId: s.target!._id,
        parentId: s.parent?._id ?? null,
        folderId: s.parent ? undefined : s.folder?._id,
      });
      await updateMetadataFor(ctx, s.me, {
        docId: s.target!._id,
        status: 'draft',
        supersededBy: mapped.supersededBy ?? null,
      });
      await ctx.db.patch('docs', s.target!._id, {
        sourceUrl: mapped.sourceUrl,
        sourceHash: undefined,
        sourceRevision: undefined,
        sourceBaseVersion: undefined,
        ...(a.mode === 'copy' ? { archived: s.d.archived ?? false } : {}),
      });
      return { documentId: s.target!._id, revision: written.revision, baseVersion: written.baseVersion };
    }
    const id =
      s.target?._id ??
      (await createDoc(
        ctx,
        s.me,
        {
          title: s.d.title,
          icon: s.d.icon,
          projectId: s.project?._id,
          folderId: s.folder?._id,
          parentId: s.parent?._id,
        },
        { seed: false },
      ));
    const written = s.target
      ? await commitPreparedDocument(ctx, s.me, {
          docId: id,
          content: a.content,
          expectedRevision: a.expectedRevision,
          baseVersion: a.baseVersion,
          reason: 'Archive content restore',
          kind: 'restore',
        })
      : await initializeDocument(ctx, id, s.me._id, a.content, 'Archive content restore', 'restore');
    await ctx.db.patch('docs', id, {
      title: s.d.title.trim(),
      icon: s.d.icon,
      docType: s.d.docType ?? 'note',
      tags: tags(s.d.tags),
      reviewDueAt: reviewDate(s.d.reviewDueAt),
      sourceUrl: s.d.sourceUrl,
      restoreProvenance: {
        documentId: s.d._id,
        workspaceId: s.d.workspaceId,
        sourceId: s.d.sourceId ?? s.d.restoreProvenance?.sourceId,
        sourceHash: s.d.sourceHash ?? s.d.restoreProvenance?.sourceHash,
        restoredAt: Date.now(),
      },
      status: 'draft',
      reviewedAt: undefined,
      reviewedBy: undefined,
      supersededBy: undefined,
      sourceHash: undefined,
      sourceRevision: undefined,
      sourceBaseVersion: undefined,
      updatedAt: Date.now(),
      updatedBy: s.me._id,
      metadataVersion: metadataVersion === undefined ? undefined : metadataVersion + 1,
    });
    return { documentId: id, revision: written.revision, baseVersion: written.baseVersion };
  },
});

export const call = internalAction({
  args,
  returns: result,
  handler: async (ctx, a): Promise<RestoreResult> => {
    const d = archive(a);
    const expectedMetadataVersion = await ctx.runMutation(internal.knowledgeRestore.authorize, a);
    const prepared = await ctx.runAction(
      internal.docsNode.prepareDocument,
      d.blocks !== undefined ? { blocks: d.blocks } : { markdown: d.markdown! },
    );
    return await ctx.runMutation(internal.knowledgeRestore.commit, { ...a, content: prepared.content, expectedMetadataVersion: expectedMetadataVersion ?? undefined });
  },
});
