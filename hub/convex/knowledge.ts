import { ConvexError, v, type Infer } from 'convex/values';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { takeVisible } from './lib/scan';
import type { ActionCtx, MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { MAX_DOCUMENT_LENGTH } from '../shared/markdownLength';
import {
  access,
  assertCanAt,
  atLeast,
  audienceOf,
  fail,
  isAdmin,
  requireMember,
  sameAudience,
  UNRESOLVED,
  type Access,
} from './lib/access';
import {
  boardText,
  internalDocTargets,
  markdownText,
  matchesWords,
  MAX_DOCUMENT_DEPTH,
  MAX_LINKS,
  MAX_RELATIONS,
  pageSize,
  relevance,
  reviewDate,
  richText,
  searchWords,
  snippet,
  tags,
} from './lib/knowledge';
import { createDoc } from './docs';
import { revisionContent } from './lib/revisions';
import { shownStatus } from '../shared/knowledgeStatus';

type Ctx = QueryCtx | MutationCtx;
const paginationOpts = v.object({
  numItems: v.number(),
  cursor: v.union(v.string(), v.null()),
  endCursor: v.optional(v.union(v.string(), v.null())),
  id: v.optional(v.number()),
  maximumRowsRead: v.optional(v.number()),
  maximumBytesRead: v.optional(v.number()),
});
const docType = v.union(
  v.literal('note'),
  v.literal('brief'),
  v.literal('decision'),
  v.literal('procedure'),
  v.literal('reference'),
);
const status = v.union(v.literal('draft'), v.literal('in_review'), v.literal('approved'), v.literal('superseded'));
const callerArgs = {
  tokenHash: v.optional(v.string()),
  agent: v.optional(v.string()),
  mcpTokenHash: v.optional(v.string()),
};
export type KnowledgeCaller = { tokenHash?: string; agent?: string; mcpTokenHash?: string };
const metadataArgs = {
  expectedRevision: v.optional(v.number()),
  // The details version the caller last read. Metadata saves do not advance the content revision,
  // so this is what stops a stale form from overwriting another editor's details.
  expectedMetadataVersion: v.optional(v.number()),
  docType: v.optional(docType),
  status: v.optional(status),
  tags: v.optional(v.array(v.string())),
  reviewDueAt: v.optional(v.union(v.number(), v.null())),
  supersededBy: v.optional(v.union(v.id('docs'), v.null())),
  sourceUrl: v.optional(v.union(v.string(), v.null())),
};
const pageArgs = {
  workspaceId: v.id('workspaces'),
  projectId: v.optional(v.id('projects')),
  paginationOpts,
  docType: v.optional(docType),
  status: v.optional(status),
  tag: v.optional(v.string()),
  archived: v.optional(v.boolean()),
  folderId: v.optional(v.union(v.id('folders'), v.null())),
  folderIds: v.optional(v.array(v.id('folders'))),
};
type PageArgs = Infer<ReturnType<typeof pageValidator>>;
function pageValidator() {
  return v.object(pageArgs);
}

async function human(ctx: Ctx, workspaceId: Id<'workspaces'>) {
  const me = await requireMember(ctx, workspaceId);
  if (me.kind !== 'human') fail('forbidden', 'Human membership required');
  return me;
}

/** Re-resolve the caller in the final transaction, including run narrowing/OAuth revocation. */
async function memberFor(ctx: Ctx, workspaceId: Id<'workspaces'>, caller: KnowledgeCaller, edit = false) {
  if (
    (caller.tokenHash !== undefined || caller.agent !== undefined) &&
    (!caller.tokenHash || !caller.agent || caller.mcpTokenHash !== undefined)
  ) {
    fail('bad_request', 'Use exactly one complete knowledge caller');
  }
  if (caller.mcpTokenHash !== undefined && !caller.mcpTokenHash) fail('unauthorized', 'Invalid OAuth token');
  if (caller.mcpTokenHash) {
    const { principalFor } = await import('./mcpOAuth');
    const principal = await principalFor(ctx, caller.mcpTokenHash);
    if (!principal || principal.workspaceId !== workspaceId || (edit && principal.scope !== 'write')) {
      fail('forbidden', 'OAuth grant does not allow this knowledge operation');
    }
    return principal.member;
  }
  if (caller.tokenHash || caller.agent) {
    if (!caller.tokenHash || !caller.agent) fail('unauthorized', 'Supply the agent and its key together');
    const { readAgentMember, agentFor } = await import('./agentApi');
    const me = edit
      ? (await agentFor(ctx as MutationCtx, caller.tokenHash, caller.agent)).me
      : await readAgentMember(ctx, caller.tokenHash, caller.agent);
    if (!me || me.workspaceId !== workspaceId) fail('forbidden', 'You are not in this workspace');
    return me;
  }
  return human(ctx, workspaceId);
}

async function visible(ctx: Ctx, me: Doc<'members'>, id: Id<'docs'>, ac = access(ctx, me)) {
  const doc = await ctx.db.get('docs', id);
  if (!doc || doc.workspaceId !== me.workspaceId) return null;
  return atLeast((await ac.at(await ac.docPlace(doc))).docs, 'view') ? doc : null;
}

async function editable(ctx: MutationCtx, me: Doc<'members'>, id: Id<'docs'>) {
  const ac = access(ctx, me);
  const doc = await visible(ctx, me, id, ac);
  if (!doc || doc.archived) fail('not_found', 'No such document');
  await assertCanAt(ctx, me, await ac.docPlace(doc), 'docs', 'edit', 'document');
  return doc;
}

async function docHuman(ctx: Ctx, id: Id<'docs'>) {
  const doc = await ctx.db.get('docs', id);
  if (!doc) fail('not_found', 'No such document');
  return human(ctx, doc.workspaceId);
}

/** Cursor filters are bound to their endpoint/member, so reusing one cannot skip another query. */
function decodeCursor<T>(cursor: string | null, scope: string, validate: (value: unknown) => value is T): T | null {
  if (!cursor) return null;
  if (cursor.length > 32_000) fail('bad_request', 'Invalid knowledge cursor');
  try {
    const parsed = JSON.parse(cursor) as { version?: number; scope?: string; position?: unknown };
    if (parsed.version !== 1 || parsed.scope !== scope || !validate(parsed.position)) throw new Error();
    return parsed.position;
  } catch {
    fail('bad_request', 'Invalid knowledge cursor');
  }
}
function encodeCursor(scope: string, position: unknown) {
  return JSON.stringify({ version: 1, scope, position });
}

/** A keyset position in the creation-time walk: every row newer than `creationTime`, and the first
 *  `skip` rows created at exactly `creationTime`, have been read. */
type WalkPosition = { creationTime: number; skip: number };
function isWalkPosition(p: unknown): p is WalkPosition {
  if (!p || typeof p !== 'object') return false;
  const { creationTime, skip } = p as WalkPosition;
  return Number.isFinite(creationTime) && Number.isSafeInteger(skip) && skip >= 0;
}
/** Rows read per call at most: a library page costs bounded work even when filters match little. */
const PAGE_ROWS_READ = 1000;
const PAGE_BATCH = 64;

export async function pageFor(ctx: Ctx, me: Doc<'members'>, args: PageArgs) {
  pageSize(args.paginationOpts.numItems);
  if (args.workspaceId !== me.workspaceId) fail('not_found', 'No such workspace');
  if (args.folderIds && args.folderIds.length > 2000) fail('bad_request', 'Too many folder filters');
  const scope = JSON.stringify([
    'page',
    me.workspaceId,
    me._id,
    args.projectId ?? null,
    args.docType ?? null,
    args.status ?? null,
    args.tag ?? null,
    !!args.archived,
    args.folderId ?? null,
    args.folderId === undefined,
    [...(args.folderIds ?? [])].sort(),
  ]);
  const cursor = decodeCursor(args.paginationOpts.cursor, scope, isWalkPosition);
  const ac = access(ctx, me);
  const names = new Map<string, string>();
  const page = [];
  // Filters run while walking the index, so every page is filled with matching documents before
  // its cursor advances. Project scope is an index range rather than a post-filter.
  const pos: WalkPosition = cursor ?? { creationTime: Number.POSITIVE_INFINITY, skip: 0 };
  const matchingPlace = async (doc: Doc<'docs'>, known: Map<string, Doc<'docs'>>) => {
    if (doc.databaseRowId || doc.databaseTemplateId) return null;
    if (args.projectId !== undefined && doc.projectId !== args.projectId) return null;
    if (
      !!doc.archived !== !!args.archived ||
      (args.docType && (doc.docType ?? 'note') !== args.docType) ||
      (args.status && (doc.status ?? 'draft') !== args.status) ||
      (args.tag && !doc.tags?.includes(args.tag))
    )
      return null;
    const place = await ac.listPlace(doc, known);
    if (args.folderId !== undefined && place.folderId !== (args.folderId ?? undefined)) return null;
    if (args.folderIds && (!place.folderId || !args.folderIds.includes(place.folderId))) return null;
    if (!atLeast((await ac.at(place)).docs, 'view')) return null;
    return place;
  };
  let read = 0;
  let isDone = false;
  walk: while (page.length < args.paginationOpts.numItems) {
    const batchSize = pos.skip + PAGE_BATCH;
    const bound = Number.isFinite(pos.creationTime) ? pos.creationTime : Number.MAX_SAFE_INTEGER;
    const rows =
      args.projectId !== undefined
        ? await ctx.db
            .query('docs')
            .withIndex('by_workspaceId_and_projectId', (q) =>
              q.eq('workspaceId', me.workspaceId).eq('projectId', args.projectId).lte('_creationTime', bound),
            )
            .order('desc')
            .take(batchSize)
        : await ctx.db
            .query('docs')
            .withIndex('by_workspaceId', (q) => q.eq('workspaceId', me.workspaceId).lte('_creationTime', bound))
            .order('desc')
            .take(batchSize);
    const known = new Map(rows.map((doc) => [doc._id, doc]));
    // Rows already read at the cursor's creation time come first; skip exactly those.
    let toSkip = pos.skip;
    const skipAt = pos.creationTime;
    for (const doc of rows) {
      if (toSkip > 0 && doc._creationTime === skipAt) {
        toSkip--;
        continue;
      }
      read++;
      if (doc._creationTime === pos.creationTime) pos.skip++;
      else {
        pos.creationTime = doc._creationTime;
        pos.skip = 1;
      }
      const place = await matchingPlace(doc, known);
      if (place) {
        if (!names.has(doc.updatedBy))
          names.set(doc.updatedBy, (await ctx.db.get('members', doc.updatedBy))?.name ?? 'Someone');
        const { markdown, blocks: _blocks, ...metadata } = doc;
        page.push({
          ...(await projectDocSuccessor(ctx, me, metadata, ac)),
          docType: doc.docType ?? 'note',
          status: doc.status ?? 'draft',
          shownStatus: shownStatus(doc, Date.now()),
          effectiveFolderId: place.folderId,
          excerpt: markdownText(doc.blocks ? richText(doc.blocks) : markdown).slice(0, 160),
          updatedByLabel: names.get(doc.updatedBy)!,
        });
        if (page.length >= args.paginationOpts.numItems) break walk;
      }
      if (read >= PAGE_ROWS_READ) break walk;
    }
    if (rows.length < batchSize) {
      isDone = true;
      break;
    }
  }
  return {
    page,
    isDone,
    continueCursor: isDone ? '' : encodeCursor(scope, { creationTime: pos.creationTime, skip: pos.skip }),
  };
}
export const page = query({
  args: pageArgs,
  returns: v.any(),
  handler: async (ctx, a) => pageFor(ctx, await human(ctx, a.workspaceId), a),
});

const searchArgs = {
  workspaceId: v.id('workspaces'),
  // Search is scoped to one project. Searching every project of the workspace is explicit: `workspace: true`.
  projectId: v.optional(v.id('projects')),
  workspace: v.optional(v.boolean()),
  q: v.string(),
  paginationOpts,
  type: v.optional(v.union(v.literal('doc'), v.literal('message'), v.literal('issue'), v.literal('board'), v.literal('row'))),
};
type SearchArgs = Infer<ReturnType<typeof searchValidator>>;
function searchValidator() {
  return v.object(searchArgs);
}
const searchTypes = ['doc', 'message', 'issue', 'board', 'row'] as const;
type SearchType = (typeof searchTypes)[number];
export type SearchHit = {
  type: SearchType;
  id: string;
  title: string;
  snippet: string;
  url: string;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  docId?: Id<'docs'>;
  revision?: number;
  status?: string;
  docType?: string;
  updatedAt: number;
  citation: { id: string; url: string; title: string; revision?: number };
};
function resourceUrl(workspaceId: Id<'workspaces'>, projectId: Id<'projects'> | undefined, kind: string, id: string) {
  return `/w/${workspaceId}/${projectId ? `p/${projectId}/` : ''}${kind}/${id}`;
}

/** Candidate pools per call. Full-text indexes reach older content; recent scans cover
 *  fields those indexes do not hold (issue descriptions, tags, board cards). */
const SEARCH_INDEX_TAKE = 256;
/** The engine returns at most 1024 ranked rows; a kind whose pools fill up gets one wider pass. */
const SEARCH_WIDE_TAKE = 1024;
const RECENT_DOCS = 200;
const RECENT_ISSUES = 300;
const RECENT_BOARDS = 100;
const MAX_SEARCH_HITS = 500;

type Described = {
  type: SearchType;
  id: string;
  title: string;
  /** Everything that is matched: title, tags and body. */
  text: string;
  /** The content alone, which snippets quote. */
  body: string;
  url: string;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  docId?: Id<'docs'>;
  revision?: number;
  status?: string;
  docType?: string;
  updatedAt: number;
};

/** Channels read once per search: many hits share a few channels. */
const channelCache = new WeakMap<Access, Map<string, Promise<Doc<'channels'> | null>>>();

const databaseCache = new WeakMap<Access, Map<string, Promise<Doc<'databases'> | null>>>();
async function describeRow(ctx: Ctx, ac: Access, candidate: Doc<'databaseRows'> | Doc<'docs'>): Promise<Described | null> {
  if (!('databaseId' in candidate) && !candidate.databaseRowId) return null;
  const row = 'databaseRowId' in candidate ? await ctx.db.get('databaseRows', candidate.databaseRowId!) : candidate as Doc<'databaseRows'>;
  if (!row || row.archived || row.workspaceId !== ac.me.workspaceId) return null;
  const cache = databaseCache.get(ac) ?? new Map<string, Promise<Doc<'databases'> | null>>();
  databaseCache.set(ac, cache);
  if (!cache.has(row.databaseId)) cache.set(row.databaseId, ctx.db.get('databases', row.databaseId));
  const database = await cache.get(row.databaseId)!;
  if (!database || database.archived || database.workspaceId !== ac.me.workspaceId || !atLeast((await ac.at(database)).docs, 'view')) return null;
  const titleProperty = database.properties.find((p) => p.type === 'title')!;
  const title = String(row.values[titleProperty.id] ?? 'Untitled');
  const page = row.pageId ? await ctx.db.get('docs', row.pageId) : null;
  const doc = page && !page.archived && page.workspaceId === row.workspaceId && page.databaseRowId === row._id ? page : null;
  const body = doc ? docBody(doc) : '';
  return { type: 'row', id: row._id, title, text: `${row.searchText}\n${body}`, body: [withoutTitle(row.searchText, title), body].join('\n'),
    url: resourceUrl(row.workspaceId, database.projectId, `databases/${database._id}/rows`, row._id), projectId: database.projectId,
    folderId: database.folderId, docId: doc?._id, revision: doc?.revision, updatedAt: Math.max(row.editedAt, doc?.updatedAt ?? 0) };
}

/** A row the member may view, as searchable text. Anything they cannot view is null. */
async function describe(ctx: Ctx, ac: Access, type: SearchType, row: unknown): Promise<Described | null> {
  if (!row || typeof row !== 'object') return null;
  const data = row as Doc<'docs'> & Doc<'messages'> & Doc<'issues'> & Doc<'boards'>;
  if (data.workspaceId !== ac.me.workspaceId) return null;
  if (type === 'row') return describeRow(ctx, ac, row as Doc<'databaseRows'> | Doc<'docs'>);
  if (type === 'doc' && (data.databaseRowId || data.databaseTemplateId)) return null;
  let place: { projectId?: Id<'projects'>; folderId?: Id<'folders'> } = data;
  let feature: 'docs' | 'chat' | 'issues' | 'boards';
  let channel: Doc<'channels'> | null = null;
  if (type === 'doc') {
    if (data.archived) return null;
    place = await ac.listPlace(data);
    feature = 'docs';
  } else if (type === 'message') {
    const cache = channelCache.get(ac) ?? new Map<string, Promise<Doc<'channels'> | null>>();
    channelCache.set(ac, cache);
    if (!cache.has(data.channelId)) cache.set(data.channelId, ctx.db.get('channels', data.channelId));
    channel = await cache.get(data.channelId)!;
    if (!channel || channel.workspaceId !== ac.me.workspaceId || channel.archivedAt) return null;
    place = channel;
    feature = 'chat';
  } else if (type === 'issue') feature = 'issues';
  else {
    if (data.archived) return null;
    feature = 'boards';
  }
  if (!atLeast((await ac.at(place))[feature], 'view')) return null;
  const ws = ac.me.workspaceId;
  if (type === 'doc')
    return {
      type,
      id: data._id,
      title: data.title,
      text: [data.title, ...(data.tags ?? []), docBody(data)].join('\n'),
      body: pagePreview(data),
      url: resourceUrl(ws, data.projectId, 'docs', data._id),
      projectId: data.projectId,
      folderId: place.folderId === UNRESOLVED ? undefined : place.folderId,
      docId: data._id,
      revision: data.revision ?? 0,
      // An approval past its review date is not shown as approved, to people or agents.
      status: shownStatus(data, Date.now()),
      docType: data.docType ?? 'note',
      updatedAt: data.updatedAt ?? data._creationTime,
    };
  if (type === 'message')
    return {
      type,
      id: data._id,
      title: `#${channel!.name}`,
      text: [channel!.name, markdownText(data.body)].join('\n'),
      body: markdownText(data.body),
      url: resourceUrl(ws, channel!.projectId, 'chat', channel!._id) + `?m=${data.parentId ?? data._id}`,
      projectId: channel!.projectId,
      folderId: channel!.folderId,
      updatedAt: data._creationTime,
    };
  if (type === 'issue')
    return {
      type,
      id: data._id,
      title: data.title,
      text: [data.title, markdownText(data.description ?? ''), ...(data.labels ?? [])].join('\n'),
      body: [markdownText(data.description ?? ''), ...(data.labels ?? [])].join('\n'),
      url: resourceUrl(ws, data.projectId, 'issues', data._id),
      projectId: data.projectId,
      folderId: data.folderId,
      updatedAt: (data as { updatedAt?: number }).updatedAt ?? data._creationTime,
    };
  const pending = await ctx.db
    .query('boardOps')
    .withIndex('by_boardId', (q) => q.eq('boardId', data._id).gt('_creationTime', data.snapshotAt))
    .take(501);
  if (pending.length > 500) return null;
  const contents = boardText(
    data.board,
    pending.map((op) => op.op),
  );
  return {
    type,
    id: data._id,
    title: data.name,
    text: `${data.name}\n${contents}`,
    body: withoutTitle(contents, data.name),
    url: resourceUrl(ws, data.projectId, 'boards', data._id),
    projectId: data.projectId,
    folderId: data.folderId,
    updatedAt: data._creationTime,
  };
}

function docBody(doc: Doc<'docs'>) {
  return doc.blocks ? richText(doc.blocks) : markdownText(doc.markdown);
}
/** Check the whole first heading while we can still tell it from the opening sentence. */
function pagePreview(doc: Doc<'docs'>) {
  const title = doc.title.trim().toLowerCase();
  if (Array.isArray(doc.blocks)) {
    const first = doc.blocks[0];
    if (first?.type === 'heading' && richText(first.content).trim().toLowerCase() === title)
      return richText([first.children, ...doc.blocks.slice(1)]);
  } else if (!doc.blocks) {
    const heading = /^ {0,3}#{1,6}[ \t]+([^\r\n]+)\r?(?:\n|$)/.exec(doc.markdown);
    if (heading && heading[1].trim().toLowerCase() === title)
      return markdownText(doc.markdown.slice(heading[0].length));
  }
  return docBody(doc);
}

function withoutTitle(body: string, title: string) {
  const trimmed = body.trimStart();
  return trimmed.toLowerCase().startsWith(title.toLowerCase()) ? trimmed.slice(title.length) : body;
}

/** Curated, current knowledge ranks above chat; a title match above a passing mention; and among
 *  otherwise equal hits, the one whose text is most about the words. */
function score(hit: Described, words: string[], now: number) {
  let value = { doc: 3, row: 2, issue: 1, board: 1, message: 0 }[hit.type];
  if (matchesWords(hit.title, words)) value += 4;
  else if (words.some((word) => matchesWords(hit.title, [word]))) value += 1;
  if (hit.status === 'approved') value += 3;
  else if (hit.status === 'in_review' || hit.status === 'review_overdue') value += 1;
  else if (hit.status === 'superseded') value -= 3;
  return value + relevance(hit.text, words) + Math.max(0, 2 - (now - hit.updatedAt) / (90 * 86400_000));
}

type SearchTable = 'docs' | 'messages' | 'issues' | 'boards' | 'databaseRows';

/** The pools for one kind, each handed to `visit` as it is read, so one pool at a time is held in memory.
 *  `wide` reads the widest pools the engine returns, for a second pass. Returns whether a pool came back at
 *  its limit, so older matches may sit beyond it. */
async function searchCandidates(
  ctx: Ctx,
  me: Doc<'members'>,
  type: SearchType,
  q: string,
  wide: boolean,
  visit: (table: SearchTable, rows: { _id: string }[]) => Promise<void>,
): Promise<boolean> {
  const ws = me.workspaceId;
  let full = false;
  const size = (base: number) => (wide ? SEARCH_WIDE_TAKE : base);
  const pool = async (table: SearchTable, rows: { _id: string }[], base: number) => {
    if (rows.length >= size(base)) full = true;
    await visit(table, rows);
  };
  if (type === 'row') {
    await pool(
      'databaseRows',
      await ctx.db
        .query('databaseRows')
        .withSearchIndex('search_text', (s) => s.search('searchText', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
    await pool(
      'docs',
      await ctx.db
        .query('docs')
        .withSearchIndex('search_markdown', (s) => s.search('markdown', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
  } else if (type === 'doc') {
    await pool(
      'docs',
      await ctx.db
        .query('docs')
        .withSearchIndex('search_title', (s) => s.search('title', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
    await pool(
      'docs',
      await ctx.db
        .query('docs')
        .withSearchIndex('search_markdown', (s) => s.search('markdown', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
    // Only pages longer than the engine indexes have a tail, so this pool is small.
    await pool(
      'docs',
      await ctx.db
        .query('docs')
        .withSearchIndex('search_tail', (s) => s.search('searchTail', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
    await pool(
      'docs',
      await ctx.db
        .query('docs')
        .withIndex('by_workspaceId', (i) => i.eq('workspaceId', ws))
        .order('desc')
        .take(size(RECENT_DOCS)),
      RECENT_DOCS,
    );
  } else if (type === 'message') {
    await pool(
      'messages',
      await ctx.db
        .query('messages')
        .withSearchIndex('search_body', (s) => s.search('body', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
  } else if (type === 'issue') {
    await pool(
      'issues',
      await ctx.db
        .query('issues')
        .withSearchIndex('search_title', (s) => s.search('title', q).eq('workspaceId', ws))
        .take(size(SEARCH_INDEX_TAKE)),
      SEARCH_INDEX_TAKE,
    );
    await pool(
      'issues',
      await ctx.db
        .query('issues')
        .withIndex('by_workspaceId', (i) => i.eq('workspaceId', ws))
        .order('desc')
        .take(size(RECENT_ISSUES)),
      RECENT_ISSUES,
    );
  } else {
    await pool(
      'boards',
      await ctx.db
        .query('boards')
        .withIndex('by_workspaceId', (i) => i.eq('workspaceId', ws))
        .order('desc')
        .take(size(RECENT_BOARDS)),
      RECENT_BOARDS,
    );
  }
  return full;
}

/** A candidate that matched and can be shown. Only what ranking and paging need is kept: the document is
 *  read again for the hits on the page, so a long list of matches holds no document text. */
type Ranked = { type: SearchType; table: SearchTable; rowId: string; score: number; updatedAt: number };

/** One ranked list across every kind the member can view; the cursor is an offset into it. */
export async function searchFor(ctx: Ctx, me: Doc<'members'>, args: SearchArgs) {
  const limit = pageSize(args.paginationOpts.numItems);
  if (args.workspaceId !== me.workspaceId) fail('not_found', 'No such workspace');
  if (args.projectId === undefined && args.workspace !== true)
    fail('bad_request', 'Search a project, or pass workspace: true to search the whole workspace');
  if (args.projectId !== undefined && args.workspace === true)
    fail('bad_request', 'Search one project or the whole workspace, not both');
  const words = searchWords(args.q);
  if (args.paginationOpts.endCursor)
    fail('bad_request', 'Knowledge search uses offset cursors; continue with cursor and numItems');
  const scope = JSON.stringify(['search', me.workspaceId, me._id, args.q, args.projectId ?? null, args.type ?? null]);
  const offset =
    decodeCursor(args.paginationOpts.cursor, scope, (p): p is number => Number.isSafeInteger(p) && Number(p) >= 0) ?? 0;
  if (!words.length) return { page: [] as SearchHit[], isDone: true, continueCursor: '' };
  const ac = access(ctx, me);
  const now = Date.now();
  const hits: Ranked[] = [];
  // Restricted matches can fill a pool, hiding readable older ones. When a kind's pools are full
  // and the page is still short, that kind is read again with the widest pools.
  const need = offset + limit;
  // A kind that stopped with a full pool before its wide pass may hold more matches: the next page reads them.
  let unread = false;
  // A wide pass that still fills a pool has reached what the engine returns: matches past it cannot be listed.
  let truncated = false;
  for (const type of args.type ? [args.type] : searchTypes) {
    // A candidate is described once, however many pools and passes return it; a hit is kept once.
    const examined = new Set<string>();
    const kept = new Set<string>();
    for (let wide = false; ; wide = true) {
      const full = await searchCandidates(ctx, me, type, args.q, wide, async (table, rows) => {
        for (const row of rows) {
          if (examined.has(row._id)) continue;
          examined.add(row._id);
          if (
            args.projectId !== undefined &&
            (row as { projectId?: string }).projectId !== args.projectId &&
            type !== 'message' &&
            type !== 'row'
          )
            continue;
          const hit = await describe(ctx, ac, type, row);
          if (!hit || (args.projectId !== undefined && hit.projectId !== args.projectId) || !matchesWords(hit.text, words))
            continue;
          // A row can arrive through its own pool and through its page's pool: one hit.
          if (kept.has(hit.id)) continue;
          kept.add(hit.id);
          hits.push({ type, table, rowId: row._id, score: score(hit, words, now), updatedAt: hit.updatedAt });
        }
      });
      if (full && wide) truncated = true;
      if (full && !wide && hits.length >= need) unread = true;
      if (!full || wide || hits.length >= need) break;
    }
  }
  hits.sort((x, y) => y.score - x.score || y.updatedAt - x.updatedAt);
  if (hits.length > MAX_SEARCH_HITS) truncated = true;
  const ranked = hits.slice(0, MAX_SEARCH_HITS);
  // Only the page is read in full: each of its hits is loaded and described again, in ranking order.
  const page: SearchHit[] = [];
  for (const r of ranked.slice(offset, offset + limit)) {
    const row = await ctx.db.get(r.table, r.rowId as never);
    const hit = row ? await describe(ctx, ac, r.type, row) : null;
    if (!hit) continue;
    const { body, text, ...shown } = hit;
    const matches = (value: string) => words.some((word) => matchesWords(value, [word]));
    let quoted = body;
    if (!matches(body)) {
      if (shown.type === 'row' || shown.type === 'board') quoted = text;
      if (shown.type === 'doc' && row && 'tags' in row) quoted = row.tags?.find(matches) ?? body;
    }
    page.push({
      ...shown,
      snippet: snippet(quoted, words),
      citation: { id: shown.id, url: shown.url, title: shown.title, revision: shown.revision },
    });
  }
  const isDone = offset + limit >= ranked.length && (!unread || ranked.length >= MAX_SEARCH_HITS);
  return { page, isDone, truncated, continueCursor: isDone ? '' : encodeCursor(scope, offset + limit) };
}

/** The full text of one search result, for clients that search then fetch (ChatGPT). */
export async function fetchFor(ctx: Ctx, me: Doc<'members'>, args: { id: string }) {
  const [kind, raw] = args.id.includes(':') ? args.id.split(':', 2) : ['doc', args.id];
  const type = searchTypes.find((t) => t === kind);
  const table = type && ({ doc: 'docs', message: 'messages', issue: 'issues', board: 'boards', row: 'databaseRows' } as const)[type];
  const id = table && ctx.db.normalizeId(table, raw);
  const row = id ? await ctx.db.get(table, id as never) : null;
  const hit = row ? await describe(ctx, access(ctx, me), type!, row) : null;
  if (!hit) fail('not_found', 'No such result, or it is not visible to you');
  const { body: _body, ...rest } = hit;
  // A page reads best as its Markdown, which keeps tables, lists and links intact.
  return type === 'doc' ? { ...rest, text: `# ${hit.title}\n\n${(row as Doc<'docs'>).markdown}` } : rest;
}
export const search = query({
  args: searchArgs,
  returns: v.any(),
  handler: async (ctx, a) => searchFor(ctx, await human(ctx, a.workspaceId), a),
});

type DocReference = Omit<Doc<'docs'>, 'markdown' | 'blocks'>;
function reference(doc: Doc<'docs'> | null): DocReference | null {
  if (!doc) return null;
  const { markdown: _markdown, blocks: _blocks, ...metadata } = doc;
  return metadata;
}
async function relations(ctx: Ctx, me: Doc<'members'>, ids: Id<'docs'>[], ac: Access) {
  const out: DocReference[] = [];
  for (const id of new Set(ids)) {
    const doc = await visible(ctx, me, id, ac);
    if (doc && !doc.archived) out.push(reference(await projectDocSuccessor(ctx, me, doc, ac))!);
  }
  return out;
}
export async function detailsFor(ctx: Ctx, me: Doc<'members'>, args: { docId: Id<'docs'> }) {
  const ac = access(ctx, me);
  const doc = await visible(ctx, me, args.docId, ac);
  if (!doc) return null;
  const children = await ctx.db
    .query('docs')
    .withIndex('by_parentId', (q) => q.eq('parentId', doc._id))
    .take(MAX_RELATIONS + 1);
  const forward = await ctx.db
    .query('docLinks')
    .withIndex('by_fromId', (q) => q.eq('fromId', doc._id))
    .take(MAX_RELATIONS + 1);
  const backward = await ctx.db
    .query('docLinks')
    .withIndex('by_toId', (q) => q.eq('toId', doc._id))
    .take(MAX_RELATIONS + 1);
  const { rows: media } = await takeVisible(
    ctx.db.query('docMedia').withIndex('by_docId', (q) => q.eq('docId', doc._id)),
    MAX_LINKS + 1,
    (m) => !m.removedAt,
  );
  const childrenComplete = children.length <= MAX_RELATIONS;
  const outgoingComplete = forward.length <= MAX_RELATIONS;
  const backlinksComplete = backward.length <= MAX_RELATIONS;
  return {
    doc: await projectDocSuccessor(ctx, me, doc, ac),
    canEdit: atLeast((await ac.at(await ac.docPlace(doc))).docs, 'edit'),
    parent: await projectedReference(ctx, me, doc.parentId, ac),
    successor: await projectedReference(ctx, me, doc.supersededBy, ac),
    children: await relations(
      ctx,
      me,
      children.slice(0, MAX_RELATIONS).map((child) => child._id),
      ac,
    ),
    links: await relations(
      ctx,
      me,
      forward.slice(0, MAX_RELATIONS).map((link) => link.toId),
      ac,
    ),
    backlinks: await relations(
      ctx,
      me,
      backward.slice(0, MAX_RELATIONS).map((link) => link.fromId),
      ac,
    ),
    attachments: media.slice(0, MAX_LINKS).filter((item) => item.workspaceId === me.workspaceId),
    childrenComplete,
    outgoingComplete,
    backlinksComplete,
    linksComplete: childrenComplete && outgoingComplete && backlinksComplete,
    attachmentsComplete: media.length <= MAX_LINKS,
  };
}
export const details = query({
  args: { docId: v.id('docs') },
  returns: v.any(),
  handler: async (ctx, a) => detailsFor(ctx, await docHuman(ctx, a.docId), a),
});

type MetadataArgs = Infer<ReturnType<typeof metadataValidator>>;
function metadataValidator() {
  return v.object({ docId: v.id('docs'), ...metadataArgs });
}
export async function updateMetadataFor(ctx: MutationCtx, me: Doc<'members'>, args: MetadataArgs) {
  await editable(ctx, me, args.docId);
  // Typing not yet recorded is recorded first, so the revision guard covers it. The person who typed
  // it has seen it: their view from just before still counts as current.
  const { settleEdits } = await import('./prosemirror');
  const settled = await settleEdits(ctx, args.docId);
  const doc = await editable(ctx, me, args.docId);
  if (args.expectedRevision !== undefined) {
    if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0)
      fail('bad_request', 'Invalid document revision');
    const ownTyping = settled?.by === me._id && args.expectedRevision === settled.before;
    if (args.expectedRevision !== (doc.revision ?? 0) && !ownTyping)
      fail('conflict', 'Document changed; review its current content before updating metadata');
  }
  if (args.expectedMetadataVersion !== undefined) {
    if (!Number.isSafeInteger(args.expectedMetadataVersion) || args.expectedMetadataVersion < 0)
      fail('bad_request', 'Invalid metadata version');
    if (args.expectedMetadataVersion !== (doc.metadataVersion ?? 0))
      fail('conflict', 'These details changed since you opened them; review the current details before saving');
  }
  const metadataVersion = (doc.metadataVersion ?? 0) + 1;
  const patch: Partial<Doc<'docs'>> = { updatedAt: Date.now(), updatedBy: me._id, metadataVersion };
  if (args.docType !== undefined) patch.docType = args.docType;
  if (args.tags !== undefined) patch.tags = tags(args.tags);
  if (args.reviewDueAt !== undefined) patch.reviewDueAt = reviewDate(args.reviewDueAt);
  if (args.sourceUrl !== undefined) {
    if (args.sourceUrl && args.sourceUrl.length > 4000) fail('bad_request', 'Source URL is too long');
    patch.sourceUrl = args.sourceUrl ?? undefined;
  }
  let successorId = args.supersededBy === undefined ? doc.supersededBy : (args.supersededBy ?? undefined);
  const successor = successorId && (args.supersededBy !== undefined || args.status === 'superseded') ? await visibleSuccessor(ctx, me, successorId, access(ctx, me)) : null;
  if (args.supersededBy === undefined && args.status === 'superseded' && !successor) successorId = undefined;
  if (successorId && (args.supersededBy !== undefined || args.status === 'superseded')) {
    if (successorId === doc._id || !successor || successor.archived) fail('bad_request', 'Invalid successor document');
    const seen = new Set<string>([doc._id]);
    let node: Doc<'docs'> | null = successor;
    for (let depth = 0; node; depth++) {
      if (seen.has(node._id) || depth >= MAX_DOCUMENT_DEPTH) fail('bad_request', 'Successor links cannot form a cycle');
      seen.add(node._id);
      if (!node.supersededBy) break;
      node = await visible(ctx, me, node.supersededBy);
      if (!node) fail('bad_request', 'Invalid successor document');
    }
  }
  if (args.supersededBy !== undefined) patch.supersededBy = successorId;
  const old = doc.status ?? 'draft';
  const next = args.status ?? old;
  const allowed = {
    draft: ['draft', 'in_review'],
    in_review: ['draft', 'in_review', 'approved'],
    approved: ['approved', 'draft', 'superseded'],
    superseded: ['superseded', 'draft'],
  };
  if (!allowed[old].includes(next)) fail('bad_request', 'Invalid review transition');
  if (next === 'superseded' && !successorId) fail('bad_request', 'Choose a successor document');
  if (args.status !== undefined) {
    if (next === 'approved' && me.kind !== 'human') fail('forbidden', 'A person must approve a document');
    // Approving, or approving again once the review date has passed, vouches for one revision: the one the
    // person read. Without it, content replaced after they looked would be approved unseen.
    const now = Date.now();
    if (next === 'approved' && (old !== 'approved' || shownStatus(doc, now) === 'review_overdue')) {
      if (args.expectedRevision === undefined)
        fail('bad_request', 'Approve the revision you reviewed: pass expectedRevision');
      patch.reviewedAt = now;
      patch.reviewedBy = me._id;
      // A review date already passed is met by this approval, unless a new one is set with it.
      if (args.reviewDueAt === undefined && doc.reviewDueAt !== undefined && doc.reviewDueAt <= now)
        patch.reviewDueAt = undefined;
    }
    if (next === 'draft' || next === 'in_review') {
      patch.reviewedAt = undefined;
      patch.reviewedBy = undefined;
    }
    patch.status = next;
  }
  if (next !== old) {
    const { recordDocument } = await import('./prosemirror');
    await recordDocument(ctx, doc._id, me._id, `Status: ${old} → ${next}`, undefined, { kind: 'status' });
  }
  await ctx.db.patch('docs', doc._id, patch);
  return { metadataVersion };
}
export const updateMetadata = mutation({
  args: { docId: v.id('docs'), ...metadataArgs },
  returns: v.object({ metadataVersion: v.number() }),
  handler: async (ctx, a) => updateMetadataFor(ctx, await docHuman(ctx, a.docId), a),
});

type MoveArgs = { docId: Id<'docs'>; parentId: Id<'docs'> | null; folderId?: Id<'folders'> | null };
export async function moveFor(ctx: MutationCtx, me: Doc<'members'>, args: MoveArgs) {
  const doc = await editable(ctx, me, args.docId);
  if (doc.databaseRowId || doc.databaseTemplateId) fail('bad_request', 'A database page stays in its database');
  const ac = access(ctx, me);
  const origin = await ac.docPlace(doc);
  let folderId = args.folderId ?? undefined;
  let parentDepth = 0;
  if (args.parentId) {
    if (args.folderId) fail('bad_request', 'A child inherits its parent folder');
    const parent = await visible(ctx, me, args.parentId, ac);
    if (!parent || parent.archived || parent.projectId !== doc.projectId)
      fail('bad_request', 'Invalid parent document');
    if (parent.databaseRowId || parent.databaseTemplateId) fail('bad_request', 'A database page cannot have child pages');
    let node: Doc<'docs'> | null = parent;
    const seen = new Set<string>([doc._id]);
    while (node) {
      if (seen.has(node._id) || ++parentDepth >= MAX_DOCUMENT_DEPTH)
        fail('bad_request', 'Cannot move a page inside itself or beyond the nesting limit');
      if (node.workspaceId !== me.workspaceId || node.projectId !== doc.projectId)
        fail('bad_request', 'Invalid parent document');
      seen.add(node._id);
      const parentId: Id<'docs'> | undefined = node.parentId;
      node = parentId ? await ctx.db.get('docs', parentId) : null;
      if (parentId && !node) fail('bad_request', 'Invalid parent document');
    }
    folderId = (await ac.docPlace(parent)).folderId;
  }
  if (folderId) {
    const folder = await ctx.db.get('folders', folderId);
    if (!folder || folder.workspaceId !== me.workspaceId || folder.projectId !== doc.projectId)
      fail('bad_request', 'Invalid folder');
  }
  await assertCanAt(ctx, me, { projectId: doc.projectId, folderId }, 'docs', 'edit', 'destination');
  const folders = await ac.folders();
  if (!isAdmin(me) && !sameAudience(audienceOf(folders, origin.folderId), audienceOf(folders, folderId))) {
    fail('forbidden', 'Ask an owner or admin to move a page between different audiences');
  }
  // Check the whole subtree before changing its inherited location/depth. The cap is explicit.
  const queue = [{ id: doc._id, depth: parentDepth }];
  const seen = new Set<string>();
  while (queue.length) {
    const entry = queue.shift()!;
    if (seen.has(entry.id)) fail('bad_request', 'The document hierarchy contains a cycle');
    seen.add(entry.id);
    if (seen.size > 1000) fail('bad_request', 'This subtree is too large to move at once');
    const children = await ctx.db
      .query('docs')
      .withIndex('by_parentId', (q) => q.eq('parentId', entry.id))
      .take(1001);
    if (children.length > 1000) fail('bad_request', 'This subtree is too large to move at once');
    for (const child of children) {
      if (child.workspaceId !== me.workspaceId || child.projectId !== doc.projectId)
        fail('bad_request', 'Invalid document hierarchy');
      if (entry.depth + 1 >= MAX_DOCUMENT_DEPTH) fail('bad_request', 'The subtree would exceed the nesting limit');
      queue.push({ id: child._id, depth: entry.depth + 1 });
    }
  }
  await ctx.db.patch('docs', doc._id, {
    parentId: args.parentId ?? undefined,
    folderId: args.parentId ? undefined : folderId,
    updatedAt: Date.now(),
    updatedBy: me._id,
  });
  return null;
}
export const move = mutation({
  args: {
    docId: v.id('docs'),
    parentId: v.union(v.id('docs'), v.null()),
    folderId: v.optional(v.union(v.id('folders'), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, a) => moveFor(ctx, await docHuman(ctx, a.docId), a),
});

export type RevisionEntry = Omit<Doc<'docRevisions'>, 'markdown' | 'blocks'> & {
  excerpt: string;
  blockCount: number;
  createdByLabel: string;
  markdown?: string;
  blocks?: Doc<'docRevisions'>['blocks'];
};
type RevisionPage = { page: RevisionEntry[]; isDone: boolean; continueCursor: string };
export async function revisionsFor(
  ctx: Ctx,
  me: Doc<'members'>,
  args: { docId: Id<'docs'>; paginationOpts: Infer<typeof paginationOpts>; revision?: number },
): Promise<RevisionPage> {
  pageSize(args.paginationOpts.numItems);
  if (!(await visible(ctx, me, args.docId))) fail('not_found', 'No such document');
  const labels = new Map<string, string>();
  const summary = async (snapshot: Doc<'docRevisions'>): Promise<RevisionEntry> => {
    if (!labels.has(snapshot.createdBy))
      labels.set(snapshot.createdBy, (await ctx.db.get('members', snapshot.createdBy))?.name ?? 'Former member');
    const { markdown, blocks, ...metadata } = snapshot;
    return {
      ...metadata,
      excerpt: markdownText(blocks ? richText(blocks) : (markdown ?? '')).slice(0, 260),
      blockCount: Array.isArray(blocks) ? blocks.length : 0,
      createdByLabel: labels.get(snapshot.createdBy)!,
    };
  };
  if (args.revision !== undefined) {
    if (!Number.isSafeInteger(args.revision) || args.revision < 1) fail('bad_request', 'Invalid revision');
    const snapshot = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', args.docId).eq('revision', args.revision!))
      .unique();
    if (!snapshot) fail('not_found', 'No such revision');
    return { page: [{ ...revisionContent(snapshot), ...(await summary(snapshot)) }], isDone: true, continueCursor: '' };
  }
  const rows = await ctx.db
    .query('docRevisions')
    .withIndex('by_docId_and_revision', (q) => q.eq('docId', args.docId))
    .order('desc')
    .paginate(args.paginationOpts);
  const page: RevisionEntry[] = [];
  for (const snapshot of rows.page) page.push(await summary(snapshot));
  return { ...rows, page };
}
export const revisions = query({
  args: { docId: v.id('docs'), paginationOpts, revision: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, a) => revisionsFor(ctx, await docHuman(ctx, a.docId), a),
});

/** Accepted PM commits replace outgoing links in their own revision transaction. */
export async function refreshLinksFor(ctx: MutationCtx, docId: Id<'docs'>, markdown: string, blocks?: unknown[]) {
  const doc = await ctx.db.get('docs', docId);
  if (!doc) fail('not_found', 'No such document');
  const targets = internalDocTargets(markdown, blocks);
  const old = await ctx.db
    .query('docLinks')
    .withIndex('by_fromId', (q) => q.eq('fromId', docId))
    .take(MAX_LINKS + 1);
  if (old.length > MAX_LINKS) fail('bad_request', 'Too many existing document links to update safely');
  const wanted = new Set<Id<'docs'>>();
  for (const target of targets) {
    const id = ctx.db.normalizeId('docs', target);
    if (!id) continue;
    const linked = await ctx.db.get('docs', id);
    if (!linked || linked.workspaceId !== doc.workspaceId) continue;
    wanted.add(id);
  }
  const kept = new Set<Id<'docs'>>();
  for (const link of old) {
    if (wanted.has(link.toId) && !kept.has(link.toId)) kept.add(link.toId);
    else await ctx.db.delete('docLinks', link._id);
  }
  for (const id of wanted)
    if (!kept.has(id)) await ctx.db.insert('docLinks', { workspaceId: doc.workspaceId, fromId: docId, toId: id });
}

export const exportMetadata = internalQuery({
  args: { docId: v.id('docs'), ...callerArgs },
  returns: v.any(),
  handler: async (ctx, a) => {
    const doc = await ctx.db.get('docs', a.docId);
    if (!doc) fail('not_found', 'No such document');
    const me = await memberFor(ctx, doc.workspaceId, a);
    const result = await detailsFor(ctx, me, a);
    if (!result) fail('not_found', 'No such document');
    if (!result.attachmentsComplete) fail('bad_request', 'Too many attachments to export safely');
    // The panel previews 100 relationships. Export retains every allowed outgoing
    // link up to the document's actual 500-link write limit, with an explicit failure.
    const forward = await ctx.db
      .query('docLinks')
      .withIndex('by_fromId', (q) => q.eq('fromId', doc._id))
      .take(MAX_LINKS + 1);
    if (forward.length > MAX_LINKS) fail('bad_request', 'Too many document links to export safely');
    return {
      ...result,
      links: await relations(
        ctx,
        me,
        forward.map((link) => link.toId),
        access(ctx, me),
      ),
      outgoingComplete: true,
    };
  },
});

type ExportResult = {
  doc: Doc<'docs'>;
  markdown: string;
  blocks: unknown[];
  revision: number;
  baseVersion: number;
  links: DocReference[];
  linksComplete: boolean;
  attachments: Doc<'docMedia'>[];
  relationships: {
    parentId?: Id<'docs'>;
    parent: DocReference | null;
    children: DocReference[];
    successor: DocReference | null;
    backlinks: DocReference[];
    childrenComplete: boolean;
    backlinksComplete: boolean;
  };
  attachmentCoverage: { binaryFilesIncluded: false; referencesComplete: true };
};
async function exportForCaller(
  ctx: ActionCtx,
  args: { docId: Id<'docs'> },
  caller: KnowledgeCaller,
): Promise<ExportResult> {
  const live = await ctx.runAction(internal.docsNode.readDocument, { ...args, ...caller });
  const metadata = await ctx.runQuery(internal.knowledge.exportMetadata, { ...args, ...caller });
  return {
    doc: { ...live.doc, supersededBy: metadata.doc.supersededBy, markdown: live.markdown, blocks: live.blocks },
    markdown: live.markdown,
    blocks: live.blocks,
    revision: live.revision,
    baseVersion: live.baseVersion,
    links: metadata.links,
    linksComplete: metadata.outgoingComplete,
    attachments: metadata.attachments,
    relationships: {
      parentId: live.doc.parentId,
      parent: metadata.parent,
      children: metadata.children,
      successor: metadata.successor,
      backlinks: metadata.backlinks,
      childrenComplete: metadata.childrenComplete,
      backlinksComplete: metadata.backlinksComplete,
    },
    attachmentCoverage: { binaryFilesIncluded: false, referencesComplete: true },
  };
}
export async function exportPageFor(
  ctx: ActionCtx,
  me: Doc<'members'>,
  args: { docId: Id<'docs'> },
  caller: KnowledgeCaller = {},
) {
  const result = await exportForCaller(ctx, args, caller);
  if (result.doc.workspaceId !== me.workspaceId) fail('not_found', 'No such document');
  return result;
}
export const exportPage = action({
  args: { docId: v.id('docs') },
  returns: v.any(),
  handler: async (ctx, a): Promise<ExportResult> => exportForCaller(ctx, a, {}),
});

const importArgs = {
  workspaceId: v.id('workspaces'),
  projectId: v.optional(v.id('projects')),
  folderId: v.optional(v.id('folders')),
  parentId: v.optional(v.id('docs')),
  title: v.string(),
  markdown: v.optional(v.string()),
  blocks: v.optional(v.array(v.any())),
  sourceId: v.string(),
  sourceHash: v.string(),
  sourceUrl: v.optional(v.string()),
  docType: v.optional(docType),
  tags: v.optional(v.array(v.string())),
  reviewDueAt: v.optional(v.union(v.number(), v.null())),
  expectedRevision: v.optional(v.number()),
  baseVersion: v.optional(v.number()),
};
export type ImportArgs = Infer<ReturnType<typeof importValidator>>;
function importValidator() {
  return v.object(importArgs);
}
export type ImportResult = { docId: Id<'docs'>; changed: boolean; revision: number; baseVersion: number };
function importValid(args: ImportArgs) {
  if (!args.sourceId.trim() || !args.sourceHash.trim() || args.sourceId.length > 500 || args.sourceHash.length > 500) {
    fail('bad_request', 'Invalid import source');
  }
  if ((args.markdown === undefined) === (args.blocks === undefined))
    fail('bad_request', 'Provide exactly one of markdown or blocks');
  if ((args.markdown?.length ?? 0) > MAX_DOCUMENT_LENGTH || (args.blocks && JSON.stringify(args.blocks).length > MAX_DOCUMENT_LENGTH)) {
    fail('bad_request', 'Imported document exceeds 900,000 characters');
  }
  if (args.title.length > 200 || !args.title.trim())
    fail('bad_request', 'Use a nonempty title of at most 200 characters');
  if (args.sourceUrl && args.sourceUrl.length > 4000) fail('bad_request', 'Source URL is too long');
  for (const version of [args.expectedRevision, args.baseVersion]) {
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
      fail('bad_request', 'Invalid document version');
  }
  tags(args.tags);
  reviewDate(args.reviewDueAt);
}
function importConflict(doc: Doc<'docs'>, message: string): never {
  throw new ConvexError({ code: 'conflict', message, docId: doc._id, revision: doc.revision ?? 0 });
}
export const importCommit = internalMutation({
  args: { ...importArgs, ...callerArgs, content: v.string() },
  returns: v.object({ docId: v.id('docs'), changed: v.boolean(), revision: v.number(), baseVersion: v.number() }),
  handler: async (ctx, a): Promise<ImportResult> => {
    importValid(a);
    const me = await memberFor(ctx, a.workspaceId, a, true);
    const { commitPreparedDocument, initializeDocument, liveDocument, settleEdits } = await import('./prosemirror');
    let doc = await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_sourceId', (q) => q.eq('workspaceId', me.workspaceId).eq('sourceId', a.sourceId))
      .unique();
    // Typing on the page counts as an edit of the import before the baseline is compared.
    if (doc && (await settleEdits(ctx, doc._id))) doc = await ctx.db.get('docs', doc._id);
    let result: { revision: number; baseVersion: number; markdown: string; blocks: unknown[] };
    if (doc) {
      // A source the caller cannot see fails as a page they cannot read does, with no title, id or revision.
      doc = await editable(ctx, me, doc._id);
      const explicit = a.expectedRevision !== undefined || a.baseVersion !== undefined;
      if (doc.sourceHash === a.sourceHash) {
        // Unchanged only when the page still sits at the source's own baseline; a human edit
        // falls through to the guarded replacement path, which checks the caller's fresh versions.
        const liveVersion = (await liveDocument(ctx, doc._id)).version;
        if (doc.sourceRevision === doc.revision && doc.sourceBaseVersion === liveVersion) {
          return { docId: doc._id, changed: false, revision: doc.revision ?? 0, baseVersion: liveVersion ?? 0 };
        }
        if (!explicit) importConflict(doc, 'The imported document was edited; read it before replacing the source');
      } else if (!explicit) {
        importConflict(doc, 'The source already exists; read its current revision before replacing it');
      }
      result = await commitPreparedDocument(ctx, me, {
        docId: doc._id,
        content: a.content,
        expectedRevision: a.expectedRevision,
        baseVersion: a.baseVersion,
        reason: 'Source import',
      });
    } else {
      if (a.expectedRevision !== undefined || a.baseVersion !== undefined)
        fail('conflict', 'The source no longer exists; import it as a new document');
      const id = await createDoc(ctx, me, a, { seed: false });
      doc = (await ctx.db.get('docs', id))!;
      result = await initializeDocument(ctx, id, me._id, a.content, 'Source import');
    }
    await ctx.db.patch('docs', doc._id, {
      title: a.title.trim(),
      sourceId: a.sourceId,
      sourceHash: a.sourceHash,
      sourceUrl: a.sourceUrl ?? doc.sourceUrl,
      sourceRevision: result.revision,
      sourceBaseVersion: result.baseVersion,
      docType: a.docType ?? doc.docType ?? 'note',
      tags: tags(a.tags) ?? doc.tags,
      reviewDueAt: a.reviewDueAt === undefined ? doc.reviewDueAt : reviewDate(a.reviewDueAt),
      status: 'draft',
      reviewedAt: undefined,
      reviewedBy: undefined,
      supersededBy: undefined,
      updatedAt: Date.now(),
      updatedBy: me._id,
    });
    return { docId: doc._id, changed: true, revision: result.revision, baseVersion: result.baseVersion };
  },
});
async function importForCaller(ctx: ActionCtx, args: ImportArgs, caller: KnowledgeCaller): Promise<ImportResult> {
  importValid(args);
  const prepared = await ctx.runAction(internal.docsNode.prepareDocument, {
    markdown: args.markdown,
    blocks: args.blocks,
  });
  return ctx.runMutation(internal.knowledge.importCommit, { ...args, ...caller, content: prepared.content });
}
export async function importDocumentFor(
  ctx: ActionCtx,
  me: Doc<'members'>,
  args: ImportArgs,
  caller: KnowledgeCaller = {},
) {
  if (me.workspaceId !== args.workspaceId) fail('not_found', 'No such workspace');
  return importForCaller(ctx, args, caller);
}
export const importDocument = action({
  args: importArgs,
  returns: v.object({ docId: v.id('docs'), changed: v.boolean(), revision: v.number(), baseVersion: v.number() }),
  handler: async (ctx, a): Promise<ImportResult> => importForCaller(ctx, a, {}),
});

async function visibleSuccessor(ctx: Ctx, me: Doc<'members'>, id: Id<'docs'>, ac: Access) {
  const doc = await ctx.db.get('docs', id);
  return doc && doc.workspaceId === me.workspaceId && (await ac.can(await ac.listPlace(doc), 'docs', 'view')) ? doc : null;
}

/** Keep the page's content and metadata, but name its successor only when the caller can see it. */
export async function projectDocSuccessor<T extends { supersededBy?: Id<'docs'> }>(ctx: Ctx, me: Doc<'members'>, doc: T, ac: Access) {
  if (!doc.supersededBy || (await visibleSuccessor(ctx, me, doc.supersededBy, ac))) return doc;
  const shown = { ...doc };
  delete shown.supersededBy;
  return shown;
}

async function projectedReference(ctx: Ctx, me: Doc<'members'>, id: Id<'docs'> | undefined, ac: Access) {
  const doc = id ? await visibleSuccessor(ctx, me, id, ac) : null;
  return doc ? reference(await projectDocSuccessor(ctx, me, doc, ac)) : null;
}

type AgentDocFields = Partial<Pick<Doc<'docs'>, 'markdown' | 'blocks' | 'searchTail' | 'supersededBy'>>;

/** Agent metadata is already projected by pageFor and detailsFor. Keep its content out too. */
function agentDocProjection<T extends AgentDocFields>(doc: T) {
  const { markdown: _markdown, blocks: _blocks, searchTail: _tail, ...metadata } = doc;
  return metadata;
}

export async function agentPageFor(ctx: Ctx, me: Doc<'members'>, args: PageArgs) {
  const result = await pageFor(ctx, me, args);
  return { ...result, page: result.page.map(agentDocProjection) };
}

export function projectAgentDetails(result: NonNullable<Awaited<ReturnType<typeof detailsFor>>>) {
  const ref = (doc: DocReference | null) => doc ? agentDocProjection(doc) : null;
  const refs = (docs: DocReference[]) => docs.map(agentDocProjection);
  return {
    ...result,
    doc: agentDocProjection(result.doc),
    parent: ref(result.parent),
    successor: ref(result.successor),
    children: refs(result.children),
    links: refs(result.links),
    backlinks: refs(result.backlinks),
  };
}
