/* Atlas — sharing: everything that is not I/O.
 *
 * This file is imported unchanged by BOTH the Deno edge function
 * (share/function/index.ts) and the zero-dependency Node dev server
 * (share/dev-server.mjs), so validation, authorisation, rate limiting and the
 * shapes of every response are literally the same code in development, in the
 * test suite and in production. The two callers differ only in how they reach
 * Postgres and object storage, which they hand in as a small `store` object.
 *
 * Plain ESM. No TypeScript syntax, no npm imports, no Deno or Node globals
 * beyond `crypto` and `atob`, both of which exist in each runtime.
 *
 * The store interface (every method async unless noted):
 *
 *   owners()                                  -> [{ id, name, keyHash }]
 *   getShare(token)                           -> share | null
 *   findShareByRef(ownerId, ref)              -> share | null
 *   upsertShare({token,ownerId,kind,ref,title,payload}) -> share
 *   deleteShare(token)                        -> void   (comments/updates cascade)
 *   listMedia(token)                          -> [name]
 *   putMedia(token, name, bytes, mime)        -> void
 *   deleteMedia(token)                        -> void   (every object under token/)
 *   mediaBase(token)                          -> string (sync; public URL prefix, no trailing slash)
 *   comments(token)                           -> [comment]  (not deleted, oldest first)
 *   getComment(id)                            -> comment | null  (carries .token)
 *   insertComment({token,author,body,anchor,parentId,isOwner}) -> comment
 *   countComments(token, sinceMs)             -> number
 *   inbox(ownerId, sinceIso)                  -> { comments:[…] }
 *   setResolved(ownerId, commentId, resolved) -> boolean (false when not this owner's)
 *   pushEvents(ownerId, events)               -> { seq, inserted }  (duplicate eid ignored)
 *   pullEvents(ownerId, sinceSeq, limit)      -> [{ …event, seq }]  (ascending seq)
 *   maxSeq(ownerId)                           -> number
 *   countCollabEvents(ownerId, sinceMs, ev, by) -> { byAuthor, byAll }
 *
 * A share is { token, ownerId, kind, ref, title, payload, createdAt, updatedAt }.
 * A comment is { id, token, author, body, anchor, parentId, isOwner, resolved, createdAt }.
 */

// The workspace reducer, byte for byte the one the app and the MCP server run.
// A classic script: importing it for its side effect defines globalThis.WorkCore
// in Deno and in Node alike. deploy.sh copies it from app/web/work-core.js.
import './work-core.js';

// ---------------------------------------------------------------- limits

export const LIMITS = {
  body: 12 * 1024 * 1024,       // whole request; one 8 MB file is ~10.7 MB of base64
  payload: 4 * 1024 * 1024,     // payload serialised as JSON
  media: 8 * 1024 * 1024,       // one decoded file
  mediaPerShare: 400,
  title: 200,
  ref: 512,
  author: 40,
  commentBody: 4000,
  anchor: 128,
  cards: 5000,
  tasks: 2000,
  markdown: 1024 * 1024,
  commentsPerHour: 30,

  // Workspace events (§6).
  eventsPerPush: 500,
  eventBytes: 64 * 1024,
  eventsPerPull: 5000,
  eid: 64,
  by: 64,

  /* A collaborator reaching the workspace through a project link is limited two
     ways: per display name, and per owner across every name at once, so picking
     a new name each time buys nothing. Rohit's own pushes are not limited — they
     carry the workspace key. */
  messagesPerHour: 30,
  messagesPerHourAll: 300,
  taskUpdatesPerHour: 120,
  taskUpdatesPerHourAll: 600,
};

export const KINDS = ['board', 'note', 'project'];
export const TASK_STATUS = ['todo', 'doing', 'blocked', 'done'];

/* No SVG. An SVG is a document: it can carry <script>, and the bucket is public
   and served from an origin we do not control, so it would be a stored XSS on
   whatever that origin is. The four raster formats cover everything Atlas can
   paste or drop. */
export const MIME_BY_EXT = {
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
};
export const ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;
export const MEDIA_NAME_RE = /^[a-f0-9]{16,64}\.(png|jpg|jpeg|gif|webp)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTR_RE = /^[A-Za-z0-9_-]{1,32}$/;
const EID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const EV_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9]*$/;

const HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------- errors

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = m => new ApiError(400, 'bad_request', m);
/* One generic 404 for every token that does not resolve, whatever the reason.
   A distinct "revoked" answer would tell someone holding an old link that the
   token was real, and would let a scanner tell hits from misses. */
const notFound = () => new ApiError(404, 'not_found', 'Not found');
const unauthorized = () => new ApiError(401, 'unauthorized', 'Owner key required');

// ---------------------------------------------------------------- primitives

const HEX = '0123456789abcdef';

export function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return s;
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return toHex(new Uint8Array(buf));
}

/**
 * Compare two hex digests without leaking where they first differ. Both sides
 * are always a 64-character SHA-256 digest, so the loop length is a constant in
 * practice and never a function of the secret. Out-of-range charCodeAt gives
 * NaN, and `NaN | 0` is 0, which keeps the mismatched-length case branch-free.
 */
export function timingSafeEqual(a, b) {
  const sa = String(a || ''), sb = String(b || '');
  if (!sa.length || !sb.length) return false;
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i++) diff |= (sa.charCodeAt(i) | 0) ^ (sb.charCodeAt(i) | 0);
  return diff === 0;
}

/** 24 random bytes as base64url: 32 characters, 192 bits. */
export function newToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64(text) {
  const clean = String(text || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw bad('data is not base64');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  let binary;
  try { binary = atob(padded); } catch { throw bad('data is not base64'); }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Bytes a base64 string will decode to, without decoding it. */
export function base64Bytes(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  const pad = (clean.match(/=+$/) || [''])[0].length;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

/** Does the file actually start like what it claims to be? */
export function sniffMime(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

// ---------------------------------------------------------------- field validation

function str(v, field, max, { required = true, min = 1 } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  const s = v.trim();
  if (s.length < min) throw bad(`${field} is required`);
  if (v.length > max) throw bad(`${field} must be at most ${max} characters`);
  return s;
}

function num(v, field, lo, hi) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${field} must be a number`);
  if (v < lo || v > hi) throw bad(`${field} is out of range`);
  return v;
}

function token(v) {
  const t = str(v, 'token', 64);
  if (!TOKEN_RE.test(t)) throw notFound();
  return t;
}

function anchorOf(v) {
  if (v === undefined || v === null || v === '') return null;
  return str(v, 'anchor', LIMITS.anchor);
}

function uuid(v, field) {
  const s = str(v, field, 64);
  if (!UUID_RE.test(s)) throw bad(`${field} is not a comment id`);
  return s.toLowerCase();
}

function parentOf(v) {
  if (v === undefined || v === null || v === '') return null;
  return uuid(v, 'parentId');
}

// ---------------------------------------------------------------- payloads

/** Media names the app says this payload references. */
export function payloadMedia(payload) {
  const raw = payload && payload.media;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('payload.media must be an array of file names');
  if (raw.length > LIMITS.mediaPerShare) throw bad('too many media references');
  const out = [];
  for (const n of raw) {
    if (typeof n !== 'string' || !MEDIA_NAME_RE.test(n)) throw bad(`payload.media contains an invalid name: ${String(n).slice(0, 40)}`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export function validatePayload(kind, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw bad('payload must be an object');

  let size;
  try { size = JSON.stringify(payload).length; } catch { throw bad('payload is not serialisable'); }
  if (size > LIMITS.payload) {
    throw new ApiError(413, 'payload_too_large', `payload is ${Math.round(size / 1024)} KB; the limit is ${LIMITS.payload / 1024 / 1024} MB`);
  }

  payloadMedia(payload);

  if (kind === 'board') {
    str(payload.html, 'payload.html', LIMITS.payload);
    if (payload.css !== undefined && payload.css !== null) str(payload.css, 'payload.css', LIMITS.payload, { min: 0 });
    num(payload.width, 'payload.width', 1, 500000);
    num(payload.height, 'payload.height', 1, 500000);
    if (!Array.isArray(payload.cards)) throw bad('payload.cards must be an array');
    if (payload.cards.length > LIMITS.cards) throw bad('too many cards');
    for (const c of payload.cards) {
      if (!c || typeof c !== 'object') throw bad('payload.cards entries must be objects');
      str(c.id, 'card id', 128);
      num(c.x, 'card x', -500000, 500000);
      num(c.y, 'card y', -500000, 500000);
      num(c.w, 'card w', 0, 500000);
      num(c.h, 'card h', 0, 500000);
    }
    if (payload.attrs !== undefined && payload.attrs !== null) {
      if (typeof payload.attrs !== 'object' || Array.isArray(payload.attrs)) throw bad('payload.attrs must be an object');
      for (const [k, v] of Object.entries(payload.attrs)) {
        if (!ATTR_RE.test(k) || typeof v !== 'string' || !ATTR_RE.test(v)) throw bad('payload.attrs values must be short identifiers');
      }
    }
  } else if (kind === 'note') {
    str(payload.markdown, 'payload.markdown', LIMITS.markdown, { min: 0 });
  } else if (kind === 'project') {
    /* §6: a project share is a live view, not a snapshot. All that is stored is
       which project it points at; `get` replays the owner's events every time,
       so a task ticked on the phone is visible on the link a second later and
       nothing has to be republished. */
    str(payload.projectId, 'payload.projectId', 128);
    return { projectId: payload.projectId.trim() };
  }
  return payload;
}

// ---------------------------------------------------------------- workspace events

/** One event on its way in. Returns the cleaned object that gets stored. */
export function validateEvent(e, i) {
  const at = `events[${i}]`;
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad(`${at} must be an object`);

  const eid = str(e.eid, `${at}.eid`, LIMITS.eid);
  if (!EID_RE.test(eid)) throw bad(`${at}.eid has characters that are not allowed`);
  const ev = str(e.ev, `${at}.ev`, 32);
  if (!EV_RE.test(ev)) throw bad(`${at}.ev must look like 'task.put'`);
  if (typeof e.t !== 'number' || !Number.isFinite(e.t)) throw bad(`${at}.t must be a timestamp in milliseconds`);
  const by = e.by === undefined || e.by === null ? 'me' : str(e.by, `${at}.by`, LIMITS.by);

  const body = Object.assign({}, e, { eid, ev, t: e.t, by });
  delete body.seq;   // the server assigns it; a client cannot claim one
  let size;
  try { size = JSON.stringify(body).length; } catch { throw bad(`${at} is not serialisable`); }
  if (size > LIMITS.eventBytes) {
    throw new ApiError(413, 'payload_too_large', `${at} is ${size} bytes; the limit is ${LIMITS.eventBytes}`);
  }
  return { eid, ev, t: e.t, by, body };
}

/* Replaying a whole workspace on every `get` of a project link would make the
   cheapest request the most expensive one. Instead each owner's state is kept in
   memory beside the seq it was built from, and a request only has to reduce the
   events that arrived since. The log is append-only, so this can never be stale
   in a way a fresh replay would fix. An edge function instance that has just
   started simply replays once. */
const stateCache = new Map();   // ownerId -> { seq, state }

export async function workspaceState(store, ownerId) {
  const top = await store.maxSeq(ownerId);
  let entry = stateCache.get(ownerId);
  if (!entry || entry.seq > top) {
    entry = { seq: 0, state: WorkCore.empty() };
    stateCache.set(ownerId, entry);
  }
  while (entry.seq < top) {
    const batch = await store.pullEvents(ownerId, entry.seq, LIMITS.eventsPerPull);
    if (!batch.length) break;
    /* Two requests can be catching up the same entry at once, each from the
       seq it read before awaiting. Anything at or below the entry's seq now has
       already been reduced by the other one; reducing it again would replay an
       old put over a newer delete. */
    for (const e of batch) {
      if (e.seq <= entry.seq) continue;
      WorkCore.reduce(entry.state, e);
      entry.seq = e.seq;
    }
  }
  return entry.state;
}

/** Only the tests need this; a running function never throws its cache away. */
export function _resetStateCache() { stateCache.clear(); }

/**
 * What a project share shows: the project, its tasks, its channel, and everyone
 * who appears in either. Built fresh from replayed state on every `get`.
 */
export function projectView(state, projectId) {
  const project = state.projects[projectId];
  if (!project) return null;
  const tasks = WorkCore.sel.tasks(state, { projectId });
  const messages = WorkCore.sel.messages(state, projectId);
  const people = [];
  const add = n => {
    if (typeof n === 'string' && n.startsWith('@') && n.length > 1 && !people.includes(n)) people.push(n);
  };
  for (const t of tasks) add(t.assignee);
  for (const m of messages) add(m.by);
  return { project, tasks, messages, people };
}

// ---------------------------------------------------------------- task permission

/** `@Priya` and `priya` are the same person; nothing else is. */
export function assigneeMatches(assignee, author) {
  if (typeof assignee !== 'string' || typeof author !== 'string') return false;
  const a = assignee.trim().toLowerCase();
  const who = ('@' + author.trim()).toLowerCase();
  return a.length > 1 && a === who;
}

/**
 * May `author` set `taskId` to `status` through this share? Checked against the
 * replayed workspace, never against anything the caller sent, and never against
 * a stale snapshot: the task must exist, must belong to the project this link
 * points at, and must be assigned to exactly this person.
 */
export function checkTaskPermission(state, projectId, taskId, author, status) {
  if (!TASK_STATUS.includes(status)) throw bad(`status must be one of ${TASK_STATUS.join(', ')}`);
  const task = state.tasks[taskId];
  // An unknown id and an id in someone else's project answer the same way: the
  // link is for one project, and it should not report on anything outside it.
  if (!task || (task.projectId || null) !== projectId) throw notFound();
  if (!assigneeMatches(task.assignee, author)) {
    throw new ApiError(403, 'forbidden', 'That task is not assigned to you');
  }
  return task;
}

// ---------------------------------------------------------------- shaping

function publicComment(c) {
  return {
    id: c.id,
    author: c.author,
    body: c.body,
    anchor: c.anchor === undefined ? null : c.anchor,
    parentId: c.parentId === undefined ? null : c.parentId,
    isOwner: !!c.isOwner,
    resolved: !!c.resolved,
    createdAt: c.createdAt,
  };
}

// ---------------------------------------------------------------- the handler

/**
 * One request in, one `{ status, body }` out. `ownerKey` is the raw
 * `x-atlas-owner` header value or null. Throws ApiError for anything the caller
 * got wrong; the caller turns that into JSON.
 */
export async function handle(input, ctx) {
  const store = ctx.store;
  const viewerBase = (ctx.viewerBase || '').replace(/\/+$/, '');

  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('body must be a JSON object');
  const action = str(input.action, 'action', 32);

  const owner = async () => {
    const key = ctx.ownerKey;
    if (typeof key !== 'string' || key.length < 8 || key.length > 512) throw unauthorized();
    const hash = await sha256Hex(key);
    const rows = await store.owners();
    let found = null;
    // Walk every row so the work does not depend on which one matched.
    for (const o of rows) if (timingSafeEqual(o.keyHash, hash)) found = o;
    if (!found) throw new ApiError(403, 'forbidden', 'Bad owner key');
    return found;
  };

  /** A share the owner is allowed to touch, or the same 404 everyone else gets. */
  const ownedShare = async (o, t) => {
    const share = await store.getShare(t);
    if (!share || share.ownerId !== o.id) throw notFound();
    return share;
  };

  // Always with the slash: `…/atlas-share?s=x` would cost a redirect on Pages.
  const shareUrl = t => (viewerBase ? `${viewerBase}/?s=${t}` : `?s=${t}`);

  switch (action) {
    // ------------------------------------------------------------ owner

    case 'publish': {
      const o = await owner();
      const kind = str(input.kind, 'kind', 16);
      if (!KINDS.includes(kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
      const ref = str(input.ref, 'ref', LIMITS.ref);
      const title = str(input.title, 'title', LIMITS.title);
      const payload = validatePayload(kind, input.payload);

      // A project link points into the live workspace, so the project has to be
      // there. Better to fail here than to hand out a link that 404s.
      if (kind === 'project') {
        const state = await workspaceState(store, o.id);
        if (!state.projects[payload.projectId]) throw bad('no project with that id in this workspace');
      }

      let t = null;
      if (input.token !== undefined && input.token !== null) {
        const asked = token(input.token);
        const existing = await ownedShare(o, asked);
        t = existing.token;
        // Re-pointing a token at an item that another share already publishes
        // would break the one-token-per-item rule the app relies on.
        if (existing.ref !== ref) {
          const clash = await store.findShareByRef(o.id, ref);
          if (clash && clash.token !== t) throw new ApiError(409, 'conflict', 'That item is already shared under another link');
        }
      } else {
        const existing = await store.findShareByRef(o.id, ref);
        t = existing ? existing.token : newToken();
      }

      const saved = await store.upsertShare({ token: t, ownerId: o.id, kind, ref, title, payload });
      const want = payloadMedia(payload);
      const have = want.length ? await store.listMedia(t) : [];
      const missingMedia = want.filter(n => !have.includes(n));

      return {
        status: 200,
        body: { token: saved.token, url: shareUrl(saved.token), kind, title, missingMedia, updatedAt: saved.updatedAt },
      };
    }

    case 'media': {
      const o = await owner();
      const t = token(input.token);
      await ownedShare(o, t);

      const name = str(input.name, 'name', 128);
      if (!MEDIA_NAME_RE.test(name)) throw bad('name must be a lowercase hex digest with a png, jpg, jpeg, gif or webp extension');
      const mime = str(input.mime, 'mime', 64).toLowerCase();
      if (!ALLOWED_MIMES.includes(mime)) {
        throw new ApiError(415, 'unsupported_media_type', `mime must be one of ${ALLOWED_MIMES.join(', ')}`);
      }
      const ext = name.slice(name.lastIndexOf('.') + 1);
      if (!MIME_BY_EXT[ext].includes(mime)) throw bad(`${mime} does not match a .${ext} file`);

      if (typeof input.data !== 'string' || !input.data) throw bad('data is required');
      if (base64Bytes(input.data) > LIMITS.media) {
        throw new ApiError(413, 'payload_too_large', `files must be at most ${LIMITS.media / 1024 / 1024} MB`);
      }
      const bytes = decodeBase64(input.data);
      if (!bytes.length) throw bad('data is empty');
      if (bytes.length > LIMITS.media) {
        throw new ApiError(413, 'payload_too_large', `files must be at most ${LIMITS.media / 1024 / 1024} MB`);
      }
      // A file that does not start like the image it claims to be is not stored.
      // The bucket is public and serves whatever it is given.
      const sniffed = sniffMime(bytes);
      if (sniffed !== mime) throw bad('the file contents do not match the declared type');

      await store.putMedia(t, name, bytes, mime);
      return { status: 200, body: { url: `${store.mediaBase(t)}/${name}`, name, bytes: bytes.length } };
    }

    case 'unpublish': {
      const o = await owner();
      const t = token(input.token);
      await ownedShare(o, t);
      // Storage first: a half-done unpublish that leaves the row is retryable,
      // one that leaves orphaned objects behind is not.
      await store.deleteMedia(t);
      await store.deleteShare(t);
      return { status: 200, body: { ok: true } };
    }

    case 'inbox': {
      const o = await owner();
      let since = null;
      if (input.since !== undefined && input.since !== null && input.since !== '') {
        const s = str(input.since, 'since', 64);
        const ms = Date.parse(s);
        if (!Number.isFinite(ms)) throw bad('since must be an ISO timestamp');
        since = new Date(ms).toISOString();
      }
      // §6: only board and note shares carry comments. Everything a collaborator
      // does to a project arrives as a workspace event instead, and the app sees
      // it through events.pull like any other device.
      const got = await store.inbox(o.id, since);
      return { status: 200, body: { comments: got.comments, now: new Date().toISOString() } };
    }

    // ------------------------------------------------------------ the workspace log (§6)

    case 'events.push': {
      const o = await owner();
      if (!Array.isArray(input.events)) throw bad('events must be an array');
      if (input.events.length > LIMITS.eventsPerPush) {
        throw bad(`at most ${LIMITS.eventsPerPush} events per push`);
      }
      const rows = input.events.map(validateEvent);
      // `eid` is what makes this safe to retry: a phone that pushed and then lost
      // the reply can push the same batch again and change nothing.
      const res = await store.pushEvents(o.id, rows);
      return { status: 200, body: { seq: res.seq, inserted: res.inserted } };
    }

    case 'events.pull': {
      const o = await owner();
      let since = 0;
      if (input.since !== undefined && input.since !== null && input.since !== '') {
        if (typeof input.since !== 'number' || !Number.isFinite(input.since) || input.since < 0) {
          throw bad('since must be a seq number');
        }
        since = Math.floor(input.since);
      }
      const events = await store.pullEvents(o.id, since, LIMITS.eventsPerPull);
      const seq = await store.maxSeq(o.id);
      return { status: 200, body: { events, seq } };
    }

    case 'reply': {
      const o = await owner();
      const t = token(input.token);
      await ownedShare(o, t);
      const body = str(input.body, 'body', LIMITS.commentBody);
      const anchor = anchorOf(input.anchor);
      const parentId = await resolveParent(store, t, parentOf(input.parentId));
      const c = await store.insertComment({ token: t, author: o.name, body, anchor, parentId, isOwner: true });
      return { status: 200, body: { comment: publicComment(c) } };
    }

    case 'resolve': {
      const o = await owner();
      const id = uuid(input.commentId, 'commentId');
      if (typeof input.resolved !== 'boolean') throw bad('resolved must be true or false');
      const ok = await store.setResolved(o.id, id, input.resolved);
      if (!ok) throw notFound();
      return { status: 200, body: { ok: true, commentId: id, resolved: input.resolved } };
    }

    // ------------------------------------------------------------ anyone with the token

    case 'get': {
      const t = token(input.token);
      const share = await store.getShare(t);
      if (!share) throw notFound();

      let payload = share.payload;
      let updatedAt = share.updatedAt;
      let comments = [];

      if (share.kind === 'project') {
        // Live. The stored payload is only a pointer; the answer is built from
        // the workspace as it stands right now.
        const state = await workspaceState(store, share.ownerId);
        const view = projectView(state, share.payload.projectId);
        // The project was deleted or archived out from under the link. Same 404
        // as a token that never existed — the link simply no longer shows a thing.
        if (!view || view.project.status === 'archived') throw notFound();
        payload = view;
        updatedAt = new Date(Math.max(
          Date.parse(share.updatedAt) || 0,
          ...view.tasks.map(x => x.updated || 0),
          ...view.messages.map(x => x.created || 0),
        )).toISOString();
      } else {
        comments = (await store.comments(t)).map(publicComment);
      }

      return {
        status: 200,
        body: {
          token: t,
          kind: share.kind,
          title: share.kind === 'project' ? (payload.project.name || share.title) : share.title,
          payload,
          mediaBase: store.mediaBase(t),
          updatedAt,
          comments,
        },
      };
    }

    case 'comment': {
      const t = token(input.token);
      const share = await store.getShare(t);
      if (!share) throw notFound();
      // A project link has a message board instead; there is nothing to comment on.
      if (share.kind === 'project') throw bad('use the message action on a project link');
      const author = str(input.author, 'author', LIMITS.author);
      const body = str(input.body, 'body', LIMITS.commentBody);
      const anchor = anchorOf(input.anchor);
      const parentId = await resolveParent(store, t, parentOf(input.parentId));

      const recent = await store.countComments(t, Date.now() - HOUR);
      if (recent >= LIMITS.commentsPerHour) {
        throw new ApiError(429, 'rate_limited', `Too many comments on this link — the limit is ${LIMITS.commentsPerHour} an hour`);
      }
      const c = await store.insertComment({ token: t, author, body, anchor, parentId, isOwner: false });
      return { status: 200, body: { comment: publicComment(c) } };
    }

    /* A collaborator ticking a task they own. It becomes an ordinary workspace
       event `by: '@Name'`, so it reaches Rohit's laptop, his phone and every
       agent through the same events.pull as anything else — there is no separate
       "task update" concept any more. */
    case 'task': {
      const { share, state, author } = await projectCaller(store, input);
      const taskId = str(input.taskId, 'taskId', 128);
      const status = str(input.status, 'status', 16);
      checkTaskPermission(state, share.payload.projectId, taskId, author, status);

      const by = '@' + author;
      await limitCollaborator(store, share.ownerId, 'task.put', by,
        LIMITS.taskUpdatesPerHour, LIMITS.taskUpdatesPerHourAll, 'task updates');

      const e = {
        eid: WorkCore.id('e'), t: Date.now(), by, ev: 'task.put',
        id: taskId, patch: { status },
      };
      const res = await store.pushEvents(share.ownerId, [validateEvent(e, 0)]);
      return { status: 200, body: { ok: true, taskId, status, seq: res.seq } };
    }

    /* The project message board. §6: for a project, this *is* the comment
       thread — Rohit, his agents and his collaborators all in one channel. */
    case 'message': {
      const { share, state, author } = await projectCaller(store, input);
      const text = str(input.text, 'text', LIMITS.commentBody);
      let replyTo = null;
      if (input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== '') {
        replyTo = str(input.replyTo, 'replyTo', 128);
        const parent = state.messages[replyTo];
        if (!parent || (parent.channel || 'general') !== share.payload.projectId) {
          throw bad('replyTo is not a message on this project');
        }
        // Two levels, as in the comment panel: a reply to a reply joins its thread.
        replyTo = parent.replyTo || parent.id;
      }

      const by = '@' + author;
      await limitCollaborator(store, share.ownerId, 'msg.put', by,
        LIMITS.messagesPerHour, LIMITS.messagesPerHourAll, 'messages');

      const id = WorkCore.id('m');
      const e = {
        eid: WorkCore.id('e'), t: Date.now(), by, ev: 'msg.put',
        id,
        patch: { channel: share.payload.projectId, by, text, kind: 'note', replyTo, created: Date.now() },
      };
      const res = await store.pushEvents(share.ownerId, [validateEvent(e, 0)]);
      return { status: 200, body: { ok: true, id, seq: res.seq } };
    }

    default:
      throw bad(`unknown action: ${action}`);
  }
}

/** The common preamble of `task` and `message`: which project link, and who. */
async function projectCaller(store, input) {
  const t = token(input.token);
  const share = await store.getShare(t);
  if (!share || share.kind !== 'project') throw notFound();
  const author = str(input.author, 'author', LIMITS.author);
  // '@' is the app's marker for a collaborator; a name carrying one would let a
  // stranger write events that look like they came from an agent or from Rohit.
  if (/[@\n\r]/.test(author)) throw bad('author cannot contain @ or a line break');
  const state = await workspaceState(store, share.ownerId);
  if (!state.projects[share.payload.projectId]) throw notFound();
  return { share, state, author };
}

/** Two ceilings: this display name, and every collaborator of this owner at once. */
async function limitCollaborator(store, ownerId, ev, by, perAuthor, perAll, what) {
  const n = await store.countCollabEvents(ownerId, Date.now() - HOUR, ev, by);
  if (n.byAuthor >= perAuthor || n.byAll >= perAll) {
    throw new ApiError(429, 'rate_limited', `Too many ${what} — try again in a little while`);
  }
}

/**
 * Threads are two deep and no deeper: a reply to a reply joins the thread it was
 * written into. Keeps the panel readable and the client free of tree walking.
 */
async function resolveParent(store, tok, parentId) {
  if (!parentId) return null;
  const parent = await store.getComment(parentId);
  if (!parent || parent.token !== tok) throw bad('parentId is not a comment on this item');
  return parent.parentId || parent.id;
}

// ---------------------------------------------------------------- transport helpers

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'x-atlas-owner, content-type',
  'access-control-max-age': '86400',
  'vary': 'origin',
};

export function errorBody(err) {
  if (err instanceof ApiError) return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  return { status: 500, body: { error: { code: 'server_error', message: 'Something went wrong' } } };
}
