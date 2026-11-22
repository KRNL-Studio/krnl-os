import { v, type Infer } from 'convex/values';
import { internal } from './_generated/api';
import { internalAction, internalMutation, type MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { agentFor, folderFor, projectFor } from './agentApi';
import { createDoc } from './docs';
import { access, assertCanAt, atLeast, fail } from './lib/access';
import { blocksNode, documentBlocks, parseDocument } from './lib/document';
import { archiveOriginMatches, MAX_DOCUMENT_DEPTH, MAX_LINKS, reviewDate, tags } from './lib/knowledge';
import { claimsOf } from './lib/media';
import { moveFor, updateMetadataFor } from './knowledge';
import { commitPreparedDocument, initializeDocument } from './prosemirror';
import { publicOrigin } from '../server/files';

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
  attachments?: { storageId: string; url?: string; size?: number; contentType?: string; sha256?: string }[];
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
          (file.contentType !== undefined && typeof file.contentType !== 'string') ||
          (file.sha256 !== undefined && !attachmentDigest(file.sha256)),
      ))
  )
    fail('bad_request', 'Invalid archive attachments');
  return d;
}

async function visibleDoc(ctx: MutationCtx, me: Doc<'members'>, ref: string, edit = false, archivedFrom?: { id: string; workspaceId?: string }) {
  const id = ctx.db.normalizeId('docs', ref);
  const doc = id && (await ctx.db.get('docs', id));
  const copied = archivedFrom && doc && doc.restoreProvenance?.documentId === archivedFrom.id &&
    doc.restoreProvenance?.workspaceId === archivedFrom.workspaceId;
  if (!doc || (doc.archived && !copied) || doc.workspaceId !== me.workspaceId) fail('not_found', 'No such restore document');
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

function restoreDestination(value: string, origin: URL) {
  if (value.startsWith('atlas://doc/') || value.startsWith('atlas://file/')) return true;
  try {
    return archiveOriginMatches(value, new URL(value, origin), origin);
  } catch {
    return false;
  }
}

function attachmentDigest(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^[a-f0-9]{64}$/i.test(value)) return value.toLowerCase();
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    const digest = Buffer.from(value, 'base64');
    if (digest.toString('base64') === value) return digest.toString('hex');
  }
  return undefined;
}
function decoded(value: string, query: boolean) {
  try {
    return decodeURIComponent(query ? value.replace(/\+/g, ' ') : value);
  } catch {
    return fail('bad_request', 'Invalid managed reference URL');
  }
}
function oldId(value: string, query = false) {
  const id = decoded(value, query);
  if (id && !/[/\\?#]/.test(id) && !id.includes('\0')) return id;
  return fail('bad_request', 'Invalid managed reference URL');
}

type ManagedUrl = { kind: 'doc'; id: string; suffix: string; atlas: boolean } | { kind: 'file'; id: string };
function managedUrl(value: string): ManagedUrl | undefined {
  const end = value.search(/[?#]/);
  const path = end === -1 ? value : value.slice(0, end);
  const suffix = end === -1 ? '' : value.slice(end);
  if (path.startsWith('atlas://doc/')) return { kind: 'doc', id: oldId(path.slice(12)), suffix, atlas: true };
  if (path.startsWith('atlas://file/')) return { kind: 'file', id: oldId(path.slice(13)) };
  const normalized = path.replace(/\\/g, '/').replace(/[\t\r\n]/g, '');
  const absolute = /^(?:([a-z][a-z0-9+.-]*):)?\/\/+[^/]*/i.exec(normalized);
  if (absolute?.[1] && !/^https?$/i.test(absolute[1])) return undefined;
  const raw = (absolute ? normalized.slice(absolute[0].length) : normalized).replace(/^\/+/, '');
  const parts: Array<{ raw: string; name: string }> = [];
  for (const part of raw.split('/')) {
    let name = part;
    try {
      name = decodeURIComponent(part);
    } catch {
      // Unrelated routes keep their original destination.
    }
    if (name === '..') parts.pop();
    else if (name !== '.') parts.push({ raw: part, name: name.toLowerCase() });
  }
  const at = (i: number, word: string) => parts[i]?.name === word;
  if (at(0, 'api') && at(1, 'storage') && parts.length >= 3) {
    const query = suffix.startsWith('?') ? suffix.slice(1).split('#', 1)[0] : '';
    for (const pair of query.split('&')) {
      const equal = pair.indexOf('=');
      if (equal >= 0 && decoded(pair.slice(0, equal), true) === 'storageId')
        return { kind: 'file', id: oldId(pair.slice(equal + 1), true) };
    }
    fail('bad_request', 'Invalid managed reference URL');
  }
  const docs = at(0, 'docs') ? 0 : at(0, 'w') && at(2, 'docs') ? 2
    : at(0, 'w') && at(2, 'p') && at(4, 'docs') ? 4 : -1;
  const id = docs >= 0 && parts[docs + 1]?.raw;
  return id && parts.slice(docs + 2).every((part) => !part.raw)
    ? { kind: 'doc', id: oldId(id), suffix, atlas: false }
    : undefined;
}

export async function restoredAttachmentMetadata(
  ctx: MutationCtx,
  storageId: Id<'_storage'> | null,
  target: Id<'docs'>,
  workspaceId: Id<'workspaces'>,
) {
  const claims = storageId && (await claimsOf(ctx, storageId));
  const claim = claims && claims.docMedia[0];
  if (
    !storageId || !claims || claims.count !== 1 || !claim ||
    claim.removedAt !== undefined || claim.docId !== target || claim.workspaceId !== workspaceId
  )
    fail('forbidden', 'Mapped attachment does not belong to the restored document');
  const meta = await ctx.db.system.get('_storage', storageId);
  if (!meta || !('workspaceId' in meta) || meta.workspaceId !== workspaceId)
    fail('forbidden', 'Mapped attachment does not belong to the restored document');
  return { meta, storageId };
}

async function remap(ctx: MutationCtx, a: RestoreArgs, s: Awaited<ReturnType<typeof state>>, blocks: unknown[]) {
  const target = s.target!;
  const docs = new Map<string, Doc<'docs'>>();
  const mappedDoc = async (old: string) => {
    if (docs.has(old)) return docs.get(old)!;
    const ref = own(a.idMap, old) ?? fail('bad_request', `Missing document mapping for ${old}`);
    const doc = await visibleDoc(ctx, s.me, ref, false, { id: old, workspaceId: s.d.workspaceId });
    docs.set(old, doc);
    return doc;
  };
  const files = new Map<string, string>();
  const origin = new URL(publicOrigin());
  const attachmentUrls = new Map((s.d.attachments ?? []).filter((f) => f.url).map((f) => [f.url!, f.storageId]));
  const mappedFile = async (old: string) => {
    if (files.has(old)) return files.get(old)!;
    const mapping = own(a.storageMap, old) ?? fail('bad_request', `Missing attachment mapping for ${old}`);
    const normalized = ctx.db.system.normalizeId('_storage', mapping.storageId);
    const { meta, storageId } = await restoredAttachmentMetadata(ctx, normalized, target._id, s.me.workspaceId);
    const digest = attachmentDigest(meta.sha256);
    if (!digest) fail('bad_request', 'Mapped attachment checksum is unavailable');
    const archived = s.d.attachments?.find((f) => f.storageId === old);
    if (
      archived &&
      ((archived.size !== undefined && archived.size !== meta.size) ||
        (archived.contentType !== undefined &&
          archived.contentType !== (meta.contentType ?? 'application/octet-stream')) ||
        (archived.sha256 !== undefined && attachmentDigest(archived.sha256) !== digest))
    )
      fail('bad_request', 'Mapped attachment metadata differs from the archive');
    // The upload URL must address this stored object, never an arbitrary replacement URL.
    let url: URL;
    try {
      url = new URL(mapping.url);
    } catch {
      fail('bad_request', 'Invalid mapped attachment URL');
    }
    const current = await ctx.storage.getUrl(storageId);
    const path = 'path' in meta && typeof meta.path === 'string' ? meta.path : '';
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== `/api/storage/${encodeURIComponent(path)}` ||
      url.searchParams.get('storageId') !== storageId ||
      (!current || new URL(current).origin !== url.origin)
    )
      fail('bad_request', 'Mapped attachment URL does not address the uploaded file');
    // Stored content keeps the stable file reference; download links are short-lived and
    // carry the uploader's signed context, so they are minted per reader instead.
    const reference = `atlas://file/${storageId}`;
    files.set(old, reference);
    return reference;
  };
  const url = async (value: string) => {
    if (!restoreDestination(value, origin)) return value;
    const attached = attachmentUrls.get(value);
    if (attached) return await mappedFile(attached);
    const linked = managedUrl(value);
    if (linked?.kind === 'doc') {
      const doc = await mappedDoc(linked.id);
      return linked.atlas
        ? `atlas://doc/${doc._id}${linked.suffix}`
        : `/w/${s.me.workspaceId}/${doc.projectId ? `p/${doc.projectId}/` : ''}docs/${doc._id}${linked.suffix}`;
    }
    return linked?.kind === 'file' ? await mappedFile(linked.id) : value;
  };
  for (const link of s.d.links ?? []) await mappedDoc((link.id ?? link._id)!);
  for (const file of s.d.attachments ?? []) await mappedFile(file.storageId);
  const supersededBy = s.d.supersededBy ? (await mappedDoc(s.d.supersededBy))._id : undefined;
  const sourceUrl = s.d.sourceUrl && (await url(s.d.sourceUrl));
  const mapped = await mapBlocks(blocks, url, async (id) => {
    await mappedFile(id);
    return own(a.storageMap, id)!.storageId;
  });
  return { blocks: mapped, supersededBy, sourceUrl };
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
    const placeholder = contentPlaceholder(s.d);
    const source = documentBlocks(parseDocument(a.content));
    const blocks = await mapBlocks(source, (value) => Promise.resolve(placeholder(value)), () => Promise.resolve(undefined));
    const content = JSON.stringify(blocks) === JSON.stringify(source) ? a.content : JSON.stringify(blocksNode(blocks).toJSON());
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
          content,
          expectedRevision: a.expectedRevision,
          baseVersion: a.baseVersion,
          reason: 'Archive content restore',
          kind: 'restore',
        })
      : await initializeDocument(ctx, id, s.me._id, content, 'Archive content restore', 'restore');
    await ctx.db.patch('docs', id, {
      title: s.d.title.trim(),
      icon: s.d.icon,
      docType: s.d.docType ?? 'note',
      tags: tags(s.d.tags),
      reviewDueAt: reviewDate(s.d.reviewDueAt),
      sourceUrl: s.d.sourceUrl && placeholder(s.d.sourceUrl),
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

function contentPlaceholder(document: ArchiveDocument) {
  const origin = new URL(publicOrigin());
  const attachmentUrls = new Set((document.attachments ?? []).map((file) => file.url));
  return (value: string) => {
    if (!restoreDestination(value, origin)) return value;
    if (attachmentUrls.has(value)) return '#attachment-unavailable';
    const linked = managedUrl(value);
    if (linked?.kind === 'doc') return '#document-unavailable';
    return linked?.kind === 'file' ? '#attachment-unavailable' : value;
  };
}

async function mapBlocks(
  blocks: unknown[],
  url: (value: string) => Promise<string>,
  storageId: (value: string) => Promise<string | undefined>,
) {
  // Visit BlockNote destinations in order so an inaccessible mapping takes priority.
  const each = async (values: unknown[], visit: (value: unknown) => Promise<unknown>) => {
    const mapped: unknown[] = [];
    for (const value of values) mapped.push(await visit(value));
    return mapped;
  };
  const inline = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) return each(value, inline);
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    const copy = { ...node };
    if (node.type === 'link' && typeof node.href === 'string') copy.href = await url(node.href);
    for (const key of ['content', 'rows', 'cells']) if (node[key] !== undefined) copy[key] = await inline(node[key]);
    return copy;
  };
  const block = async (value: unknown): Promise<unknown> => {
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    const copy = { ...node };
    if (node.content !== undefined) copy.content = await inline(node.content);
    if (Array.isArray(node.children)) copy.children = await each(node.children, block);
    if (mediaTypes.has(String(node.type)) && node.props && typeof node.props === 'object') {
      const props = { ...(node.props as Record<string, unknown>) };
      if (typeof props.url === 'string') props.url = await url(props.url);
      if (typeof props.storageId === 'string') {
        const id = await storageId(props.storageId);
        if (id === undefined) {
          delete props.storageId;
          props.url = '#attachment-unavailable';
        } else props.storageId = id;
      }
      copy.props = props;
    }
    return copy;
  };
  return each(blocks, block);
}
