import { v } from 'convex/values';
import { internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, assertCanAt, atLeast, fail, memberOf, permsAt, requireMember } from './lib/access';
import { visibleFolder } from './folders';
import { takeVisible } from './lib/scan';
import { claimsOf } from './lib/media';
import { mintUploadUrl } from '../server/engine/runtime';
import {
  assertBoardDepth,
  BAD_PLACE_BOARD,
  BAD_PLACE_OP,
  BOARD_OP_TYPES,
  MAX_BOARD,
  MAX_OP,
  parseBoardJson,
  parseBoardSnapshot,
  placesAreNumbers,
} from './lib/boardOps';

function starter(name: string) {
  return JSON.stringify({ id: 'b' + Math.random().toString(36).slice(2, 10), name, theme: 'paper', links: [], arrows: [], cards: [] });
}

async function readable(ctx: QueryCtx, boardId: Id<'boards'>) {
  const board = await ctx.db.get('boards', boardId);
  if (!board || board.archived) return null;
  const me = await memberOf(ctx, board.workspaceId);
  if (!me) return null;
  const perms = await permsAt(ctx, me, board);
  return atLeast(perms.boards, 'view') ? { board, me, canEdit: atLeast(perms.boards, 'edit') } : null;
}

/** Kept internal so a preview action can check edit access before fetching a URL. */
export const canPreview = internalQuery({
  args: { boardId: v.id('boards') },
  returns: v.boolean(),
  handler: async (ctx, { boardId }) => (await readable(ctx, boardId))?.canEdit ?? false,
});

async function editable(ctx: MutationCtx, boardId: Id<'boards'>) {
  const board = await ctx.db.get('boards', boardId);
  if (!board || board.archived) fail('not_found', 'No such board');
  const me = await requireMember(ctx, board.workspaceId);
  await assertCanAt(ctx, me, board, 'boards', 'edit', 'board');
  return { board, me };
}

const meta = v.object({
  _id: v.id('boards'),
  key: v.string(), // the id inside board.json, which board-link cards point at
  folderId: v.optional(v.id('folders')),
  name: v.string(),
  theme: v.string(),
  updatedAt: v.number(),
  updatedBy: v.string(),
  cards: v.number(),
  preview: v.array(v.object({ x: v.number(), y: v.number(), w: v.number(), h: v.number(), label: v.string() })),
});

export const list = query({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')) },
  returns: v.union(v.null(), v.object({ boards: v.array(meta), canEdit: v.boolean() })),
  handler: async (ctx, { workspaceId, projectId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return null;
    const ac = access(ctx, me);
    const perms = await ac.perms(projectId);
    if (!atLeast(perms.boards, 'view')) return null;
    // Active boards only, selected by the index: archived boards, and boards in folders I cannot open, must not use up the 500.
    const { rows } = await takeVisible(
      ctx.db.query('boards').withIndex('by_workspaceId_and_projectId_and_archived', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId).eq('archived', false)),
      500,
      (b) => ac.open(b.folderId),
    );
    const out = [];
    for (const b of rows) {
      const who = await ctx.db.get('members', b.updatedBy);
      let cards = 0;
      let key = '';
      let preview: { x: number; y: number; w: number; h: number; label: string }[] = [];
      try {
        const parsed = parseBoardSnapshot(b.board, 'Board is not valid JSON');
        cards = (parsed.cards ?? []).length;
        key = parsed.id ?? '';
        preview = (parsed.cards ?? []).slice(0, 24).filter((c: { x?: unknown; y?: unknown }) =>
          Number.isFinite(c.x) && Number.isFinite(c.y)).map((c: {
            x: number; y: number; width?: { value?: number }; height?: { value?: number };
            components?: { text?: string; title?: string }[];
          }) => ({
            x: c.x, y: c.y,
            w: Math.max(100, Math.min(760, c.width?.value ?? 380)),
            h: Math.max(80, Math.min(500, c.height?.value ?? 180)),
            label: (c.components?.[0]?.text ?? c.components?.[0]?.title ?? '').slice(0, 36),
          }));
      } catch { /* a board mid-migration */ }
      out.push({ _id: b._id, key, folderId: b.folderId, name: b.name, theme: b.theme, updatedAt: b.updatedAt, updatedBy: who?.name ?? 'someone', cards, preview });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return { boards: out, canEdit: atLeast(perms.boards, 'edit') };
  },
});

/** A project's archived boards, for its Archive page, last changed first. */
export const archived = query({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')) },
  returns: v.array(
    v.object({ _id: v.id('boards'), name: v.string(), updatedAt: v.number(), createdBy: v.id('members'), canEdit: v.boolean() }),
  ),
  handler: async (ctx, { workspaceId, projectId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const ac = access(ctx, me);
    const { rows } = await takeVisible(
      ctx.db
        .query('boards')
        .withIndex('by_workspaceId_and_projectId_and_archived', (q) =>
          q.eq('workspaceId', workspaceId).eq('projectId', projectId).eq('archived', true),
        ),
      200,
      (b) => ac.can(b, 'boards', 'view'),
    );
    const out = [];
    for (const b of rows)
      out.push({ _id: b._id, name: b.name, updatedAt: b.updatedAt, createdBy: b.createdBy, canEdit: await ac.can(b, 'boards', 'edit') });
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  },
});

export async function createBoard(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: { projectId?: Id<'projects'>; folderId?: Id<'folders'>; name?: string; board?: string; theme?: string },
) {
  if (a.projectId) {
    const p = await ctx.db.get('projects', a.projectId);
    if (!p || p.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  }
  if (a.folderId) {
    if (!a.projectId) fail('bad_request', 'Only things in a project go in its folders');
    await visibleFolder(access(ctx, me), a.folderId, a.projectId);
  }
  await assertCanAt(ctx, me, { projectId: a.projectId, folderId: a.folderId }, 'boards', 'edit', 'folder');
  const name = (a.name ?? '').trim().slice(0, 120) || 'Untitled board';
  const board = a.board ?? starter(name);
  if (board.length > MAX_BOARD) fail('bad_request', 'That board is too large');
  assertBoardDepth(board);
  let theme: string;
  try { theme = a.theme ?? JSON.parse(board).theme ?? 'paper'; } catch { fail('bad_request', 'Board is not valid JSON'); }
  if (a.board !== undefined && !placesAreNumbers(parseBoardSnapshot(board, 'Board is not valid JSON'))) fail('bad_request', BAD_PLACE_BOARD);
  return await ctx.db.insert('boards', {
    workspaceId: me.workspaceId,
    projectId: a.projectId,
    folderId: a.folderId,
    name,
    theme,
    board,
    snapshotAt: 0,
    createdBy: me._id,
    updatedBy: me._id,
    updatedAt: Date.now(),
    archived: false,
  });
}

export const create = mutation({
  args: { workspaceId: v.id('workspaces'), projectId: v.optional(v.id('projects')), folderId: v.optional(v.id('folders')), name: v.optional(v.string()), board: v.optional(v.string()) },
  returns: v.id('boards'),
  handler: async (ctx, { workspaceId, ...a }) => {
    const me = await requireMember(ctx, workspaceId);
    return await createBoard(ctx, me, a);
  },
});

/** What a canvas needs to open: the snapshot, and who may edit. The ops after
 *  the snapshot come from `ops`. */
export const load = query({
  args: { boardId: v.id('boards') },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id('boards'),
      name: v.string(),
      theme: v.string(),
      projectId: v.optional(v.id('projects')),
      board: v.string(),
      snapshotAt: v.number(),
      canEdit: v.boolean(),
      me: v.id('members'),
    }),
  ),
  handler: async (ctx, { boardId }) => {
    const r = await readable(ctx, boardId);
    if (!r) return null;
    return { _id: r.board._id, name: r.board.name, theme: r.board.theme, projectId: r.board.projectId, board: r.board.board, snapshotAt: r.board.snapshotAt, canEdit: r.canEdit, me: r.me._id };
  },
});

/** The group a stored change shares with the rest of its step (the canvas's groupOf). */
const stepOf = (hid: string) => (hid.includes('~') ? hid.slice(0, hid.indexOf('~')) : null);

/** The changes already in the snapshot, newest 300, oldest first. A board opens with
 *  these as its history, so undo and the History tab survive a reload. */
export const history = query({
  args: { boardId: v.id('boards'), at: v.number() },
  returns: v.array(v.object({ _creationTime: v.number(), hid: v.string(), by: v.id('members'), label: v.string(), op: v.string(), inv: v.string() })),
  handler: async (ctx, { boardId, at }) => {
    if (!(await readable(ctx, boardId))) return [];
    const rows = await ctx.db
      .query('boardOps')
      .withIndex('by_boardId', (q) => q.eq('boardId', boardId).lte('_creationTime', at))
      .order('desc')
      .take(301);
    // One call or batch is one step: a step the limit cuts through is left out whole.
    if (rows.length > 300) {
      const cut = stepOf(rows.pop()!.hid);
      while (cut && rows.length && stepOf(rows[rows.length - 1].hid) === cut) rows.pop();
    }
    return rows.reverse().map(({ _creationTime, hid, by, label, op, inv }) => ({ _creationTime, hid, by, label, op, inv }));
  },
});

/** Ops after a point, oldest first. The page subscribes and feeds new ones to the canvas. */
export const ops = query({
  args: { boardId: v.id('boards'), after: v.number() },
  returns: v.array(v.object({ _id: v.id('boardOps'), _creationTime: v.number(), hid: v.string(), by: v.id('members'), label: v.string(), op: v.string(), inv: v.string() })),
  handler: async (ctx, { boardId, after }) => {
    if (!(await readable(ctx, boardId))) return [];
    const rows = await ctx.db
      .query('boardOps')
      .withIndex('by_boardId', (q) => q.eq('boardId', boardId).gt('_creationTime', after))
      .take(1000);
    return rows.map(({ boardId: _b, ...r }) => r);
  },
});

/** Every op type the canvas applies (lib/boardOps.ts mirrors its OPS table). Anything else would be
 *  stored, then fail to replay for every viewer, so it is refused at the door. */
function checkOpJson(text: string) {
  const parsed: unknown = parseBoardJson(text, 'That change is not valid JSON');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !BOARD_OP_TYPES.has((parsed as { type?: unknown }).type as string)) {
    fail('bad_request', 'That change is not a board operation');
  }
  if (!placesAreNumbers(parsed)) fail('bad_request', BAD_PLACE_OP);
}

export const appendOps = mutation({
  args: { boardId: v.id('boards'), ops: v.array(v.object({ hid: v.string(), label: v.string(), op: v.string(), inv: v.string() })) },
  returns: v.null(),
  handler: async (ctx, { boardId, ops }) => {
    const { me } = await editable(ctx, boardId);
    if (ops.length > 200) fail('bad_request', 'Too many ops at once');
    // Checked before anything is written, so one bad entry rejects the whole batch.
    for (const o of ops) {
      if (o.op.length + o.inv.length > MAX_OP) fail('bad_request', 'That change is too large');
      checkOpJson(o.op);
      checkOpJson(o.inv);
    }
    for (const o of ops) {
      // A resend (a retry after a lost reply, or an outbox drained twice) must not apply an op twice.
      const hid = o.hid.slice(0, 80);
      const sent = await ctx.db.query('boardOps').withIndex('by_boardId_and_hid', (q) => q.eq('boardId', boardId).eq('hid', hid)).first();
      if (sent) continue;
      await ctx.db.insert('boardOps', { boardId, hid, by: me._id, label: o.label.slice(0, 80), op: o.op, inv: o.inv });
    }
    await ctx.db.patch('boards', boardId, { updatedAt: Date.now(), updatedBy: me._id });
    return null;
  },
});

/** Fold the ops up to `at` into the snapshot. The caller has seen every op up
 *  to `at` and has none of its own still unconfirmed. */
export const saveSnapshot = mutation({
  args: { boardId: v.id('boards'), board: v.string(), at: v.number() },
  returns: v.null(),
  handler: async (ctx, { boardId, board, at }) => {
    const { board: b } = await editable(ctx, boardId);
    if (at < b.snapshotAt) return null; // someone saved a later one already
    if (board.length > MAX_BOARD) fail('bad_request', 'That board is too large');
    assertBoardDepth(board, b.board);
    let theme = b.theme;
    let parsed: unknown;
    try {
      parsed = JSON.parse(board);
      theme = (parsed as { theme?: string }).theme ?? theme;
    } catch { fail('bad_request', 'Board is not valid JSON'); }
    if (!placesAreNumbers(parsed)) fail('bad_request', BAD_PLACE_BOARD);
    await ctx.db.patch('boards', boardId, { board, snapshotAt: at, theme });
    return null;
  },
});

export const update = mutation({
  args: { boardId: v.id('boards'), name: v.optional(v.string()), archived: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { boardId, ...change }) => {
    const board = await ctx.db.get('boards', boardId);
    if (!board) fail('not_found', 'No such board');
    await updateBoard(ctx, await requireMember(ctx, board.workspaceId), board, change);
    return null;
  },
});

/** Rename, archive or restore a board, as the app and the agent API both do it: with edit access to boards there. */
export async function updateBoard(
  ctx: MutationCtx,
  me: Doc<'members'>,
  board: Doc<'boards'>,
  { name, archived }: { name?: string; archived?: boolean },
) {
  await assertCanAt(ctx, me, board, 'boards', 'edit', 'board');
  const patch: Partial<Doc<'boards'>> = { updatedAt: Date.now(), updatedBy: me._id };
  if (name !== undefined) patch.name = name.trim().slice(0, 120) || 'Untitled board';
  if (archived !== undefined) patch.archived = archived;
  await ctx.db.patch('boards', board._id, patch);
}

// ------------------------------------------------------------ media

/** A one-use link to upload an image to this board. It is useless for any other board or member. */
export const uploadUrl = mutation({
  args: { boardId: v.id('boards') },
  returns: v.string(),
  handler: async (ctx, { boardId }) => {
    const { me } = await editable(ctx, boardId);
    return await mintUploadUrl({ target: boardId, owner: me._id, workspace: me.workspaceId });
  },
});

export const addMedia = mutation({
  args: { boardId: v.id('boards'), name: v.string(), storageId: v.id('_storage') },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { boardId, name, storageId }) => {
    const { me } = await editable(ctx, boardId);
    const claims = await claimsOf(ctx, storageId);
    const boardClaim = claims.boardMedia[0];
    if (claims.count !== claims.boardMedia.length || (boardClaim && (boardClaim.boardId !== boardId || boardClaim.name !== name))) fail('forbidden', 'This file belongs to another attachment');
    if (!/^[a-f0-9]{16,64}\.(png|jpe?g|gif|webp)$/.test(name)) fail('bad_request', 'Only images, named by their hash');
    const meta = await ctx.db.system.get('_storage', storageId);
    if (!meta || !/^image\/(png|jpeg|gif|webp)$/.test(meta.contentType ?? '')) {
      await ctx.storage.delete(storageId);
      fail('bad_request', 'That is not an image');
    }
    const grant = (meta as { grant?: { target: string; owner: string; workspace: string } }).grant;
    if (!grant || grant.target !== boardId || grant.owner !== me._id || grant.workspace !== me.workspaceId) fail('forbidden', 'This upload was not made for this board');
    const existing = await ctx.db.query('boardMedia').withIndex('by_boardId_and_name', (q) => q.eq('boardId', boardId).eq('name', name)).unique();
    if (existing && existing.storageId !== storageId) await ctx.storage.delete(storageId);
    else if (!existing && !boardClaim) await ctx.db.insert('boardMedia', { boardId, name, storageId });
    return await ctx.storage.getUrl(existing?.storageId ?? storageId);
  },
});

export const media = query({
  args: { boardId: v.id('boards') },
  returns: v.record(v.string(), v.string()),
  handler: async (ctx, { boardId }) => {
    if (!(await readable(ctx, boardId))) return {};
    const rows = await ctx.db.query('boardMedia').withIndex('by_boardId_and_name', (q) => q.eq('boardId', boardId)).take(1000);
    const out: Record<string, string> = {};
    for (const r of rows) {
      const url = await ctx.storage.getUrl(r.storageId);
      if (url) out[r.name] = url;
    }
    return out;
  },
});
