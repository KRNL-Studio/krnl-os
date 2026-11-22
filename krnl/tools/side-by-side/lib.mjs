/* What every side-by-side script shares: the steps they are written in, ids that name no row, and how
   two answers are normalised and compared. Only what is random by design is normalised: ids are
   replaced by the order each backend first gave them (so the first workspace is <workspaces#1> on
   both sides) and times by <time>. Key order inside values is compared, since both backends answer
   with keys sorted. */

/* ------------------------------------------------------------------ steps */

/** One call: [kind, path, args(state of this side), keep the answer as, pick(value, state)]. A kept
 *  answer is stored in the side's state under that name, for later steps to use. */
export const step = (kind, path, args, keep, pick) => [kind, path, args, keep, pick];
export const q = (path, args, keep, pick) => step('query', path, args, keep, pick);
export const m = (path, args, keep, pick) => step('mutation', path, args, keep, pick);
export const idOf = (v) => v.id;

/** The same step, called by someone other than the run's person: `by('bea', m('rooms:enter', ...))`.
 *  Each name is a person of their own on both sides, the same person in every step that names them.
 *  Names are lower-case letters; the run's person's letters come first, so a run meets new people. */
export const by = (person, s) => [...s.slice(0, 5), person];
/** A person's first step: making their account, as the app does when they first sign in. */
export const signIn = (person) =>
  by(person, m('users:ensure', (s) => ({ name: s.caller.name, email: s.caller.email }), `signedIn:${person}`));

/** One call to the agent API as an agent makes it: POST /api/agent { agent, action, args, session }, with the
 *  key `args(state)` names as a bearer. `args(s)` gives { key, agent, args, session }; with no key, none is
 *  sent. Counted under agentApi, and compared as { status, body }. */
export const agent = (action, args, keep, pick) => step('agent', `agentApi:${action}`, args, keep, pick);
/** One JSON-RPC request to the MCP server (POST /api/mcp), without a handshake, as a current client
 *  sends it: `params(s)` gives { key, agent, params }, `agent` going as X-Atlas-Agent. Counted under
 *  mcp, and compared as { status, body }, with a tool's JSON text compared as JSON. */
export const mcp = (method, params, keep, pick) => step('mcp', `mcp:${method}`, params, keep, pick);
/** One request to one of the app's own routes: `req(s)` gives the path and query of a GET with no
 *  sign-in, as a browser follows a file link, or { url, method, headers, body, signIn, compare } for
 *  any other, `body` sent as the text given, `signIn` adding the sign-in of the step's person, as
 *  `call` does, and `compare` naming the response headers to compare. Counted under the module `fn`
 *  names (`storage:download`), and compared as { status, body }, a JSON body as JSON, with the named
 *  headers beside the body. */
export const http = (fn, req) => step('http', fn, req);
/** A kept step that one side may fail: its answers are compared like any other instead of stopping the
 *  run, and its value is kept only where it succeeded. Later steps then send what they have, and the
 *  differences say where a side fell short (an agent key the core cannot make yet, say). */
export const mayFail = (s) => [s[0], s[1], s[2], `?${s[3]}`, ...s.slice(4)];
/** A wait before the next step, until neither side has a scheduled job that is due or running, so the
 *  work a step left for later (docs:create's docsNode:seed, say) is done on both before a later step
 *  reads it. It calls nothing, so it is neither counted nor compared. A job set for later than now
 *  (prosemirror's settle) is not waited for. */
export const jobs = () => ['jobs'];

/** The TypeScript module a function belongs to: `issues` for `issues:create`. */
export const moduleOf = (path) => path.split(':')[0];

/* ------------------------------------------------------------------ ids */

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** Table numbers in today's schema (hub/server/engine/ids.ts), for the ones the scripts meet. */
export const NAMES = {
  10003: 'boards',
  10004: 'channels',
  10005: 'docs',
  10006: 'grants',
  10007: 'issueActivity',
  10008: 'issues',
  10009: 'members',
  10010: 'messages',
  10011: 'notifications',
  10012: 'projects',
  10013: 'roomCodes',
  10014: 'runs',
  10016: 'users',
  10017: 'workspaces',
  10028: 'historyMessages',
  10029: 'historySessions',
  10030: 'historyItems',
  10031: 'historyNodes',
  10100: 'folders',
  10110: 'databases',
  10111: 'databaseRows',
  10112: 'databaseViews',
  10113: 'databaseChanges',
  10114: 'databaseComments',
  10120: 'databaseRelationEdges',
  10103: 'docRevisions',
  10104: 'docLinks',
  10160: 'docEdits',
  10171: 'issueDescriptions',
  10194: 'issueViews',
  10280: 'liveSessions',
};

export function tableOf(id) {
  // The varint table number at the front of the decoded id (hub/server/engine/ids.ts).
  const byteLen = Math.floor((id.length * 5) / 8);
  let bits = -(id.length * 5 - byteLen * 8);
  let buffer = 0;
  const bytes = [];
  for (const c of id) {
    buffer = (buffer << 5) | ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
      buffer &= (1 << bits) - 1;
    }
  }
  let n = 0;
  for (let i = 0; i < 5 && i < bytes.length; i++) {
    n |= (bytes[i] & 0x7f) << (7 * i);
    if (!(bytes[i] & 0x80)) return byteLen - (i + 1) === 18 ? (NAMES[n] ?? `t${n}`) : null;
  }
  return null;
}

/** A well-formed id for `table` that no row has: the same on both sides, for "no such" cases. */
export function missing(table) {
  const bytes = [];
  for (let n = table; ; n >>>= 7) {
    if (n < 0x80) {
      bytes.push(n);
      break;
    }
    bytes.push((n & 0x7f) | 0x80);
  }
  bytes.push(...Array(16).fill(0x5a));
  let a = 0;
  let b = 0;
  for (const x of bytes) {
    a = (a + x) % 255;
    b = (b + a) % 255;
  }
  bytes.push(a, b);
  let buffer = 0;
  let bits = Math.ceil((bytes.length * 8) / 5) * 5 - bytes.length * 8;
  let out = '';
  for (const x of bytes) {
    buffer = (buffer << 8) | x;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return out;
}

export const NO_PROJECT = missing(10012);
export const NO_FOLDER = missing(10100);
export const NO_ISSUE = missing(10008);
export const NO_MESSAGE = missing(10010);

/* ------------------------------------------------------------------ normalising */

// Clock readings: each backend stamps its own.
const TIME_FIELDS = new Set(['_creationTime', 'updatedAt', 'statusAt', 'completedAt', 'lastMessageAt', 'lastReplyAt', 'expiresAt', 'at', 'readAt', 'doneAt', 'editedAt', 'deletedAt', 'savedAt', 'refreshAt', 'snoozedUntil', 'returnedAt', 'archivedAt', 'firstSeen', 'lastSeen', 'createdAt', 'reviewedAt', 'revisionMaintenanceAt', 'restoredAt', 'lastUsedAt', 'aloneAt']);
const ID = /^[0-9a-hjkmnp-tv-z]{31,37}$/;
// A room code as it is shown (rooms:createCode, rooms:listCodes, the agent API's invites): random by design.
const ROOM_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const ID_IN_TEXT = /(?<![0-9a-z])[0-9a-hjkmnp-tv-z]{32}(?![0-9a-z])/g;
const AGENT_KEY = /^atlas_[A-Za-z0-9_-]{43}$/;
// A time an agent's answer gives as text (`toISOString`).
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// A random UUID (`crypto.randomUUID`), such as a page's block ids, which each backend makes for itself.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_IN_TEXT = /(?<![0-9a-z-])[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![0-9a-z-])/g;
// An atlas-block fence in a page's Markdown: a rich block written as JSON, its id among it
// (hub/convex/lib/blocknote.ts:493). Its fence is longer than any run of backticks inside it.
const ATLAS_BLOCK = /(`{3,})atlas-block\n[\s\S]*?\n[ \t]*\1(?!`)/g;

/** Ids in the order this side first gave them, per table number, and UUIDs (`<uuid#1>`) likewise. */
export function namer() {
  const seen = new Map();
  const counts = new Map();
  return (id) => {
    if (!seen.has(id)) {
      const table = UUID.test(id) ? 'uuid' : tableOf(id);
      const n = (counts.get(table) ?? 0) + 1;
      counts.set(table, n);
      seen.set(id, `<${table}#${n}>`);
    }
    return seen.get(id);
  };
}

const isId = (s) => typeof s === 'string' && ID.test(s) && tableOf(s) !== null;

// A database view's fingerprint (the first 20 hex digits of a SHA-256), and a view cursor: base64 of
// JSON that names that fingerprint (databaseQuery.ts:229-268). A cell that only looks like one stays.
const FINGERPRINT = /^[0-9a-f]{20}$/;
function isViewCursor(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/_-]+=*$/.test(value)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    return typeof parsed?.fingerprint === 'string' && FINGERPRINT.test(parsed.fingerprint) && Array.isArray(parsed.keys);
  } catch {
    return false;
  }
}

/** A presence ticket (presence:room): its topic is a keyed hash, its pass a signature and its key a
 *  public key, each made with a secret or key pair this backend made for itself. */
const isPresenceTicket = (v) => v && typeof v === 'object' && 'pass' in v && 'topic' in v && 'memberId' in v && v.key?.kty;

function normalise(value, name, key) {
  if (isPresenceTicket(value)) return { ...normalise({ ...value, key: null, pass: null, topic: null }, name), key: '<jwk>', pass: '<signature>', topic: '<topic>' };
  if (Array.isArray(value)) {
    // Today's backend lists a workspace's channels by project id, and its ids are random, so the
    // order between projects is arbitrary (the UI groups them by project). Within a project both
    // list them oldest first, and a stable sort keeps that. The sort comes before naming, so the
    // channels' own ids are named in an order that is not random either.
    const project = (c) => (isId(c?.projectId) ? name(c.projectId) : '');
    const items = key === 'channels' ? [...value].sort((a, b) => project(a).localeCompare(project(b))) : value;
    return items.map((v) => normalise(v, name));
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    // An object keyed by ids (the people a message or an activity entry mentions, an issue's tickers)
    // is sorted by the raw ids, which are random, so its order is too: sort it by the names given.
    const byId = keys.length > 0 && keys.every(isId);
    const out = {};
    for (const k of byId ? keys.map((k) => [name(k), k]).sort(([a], [b]) => a.localeCompare(b)).map(([, k]) => k) : keys) {
      out[byId ? name(k) : k] = normalise(value[k], name, k);
    }
    return out;
  }
  if (key && TIME_FIELDS.has(key) && typeof value === 'number') return '<time>';
  if ((key === 'display' || key === 'code') && typeof value === 'string' && ROOM_CODE.test(value)) return '<room code>';
  // A token identifier names the sign-in, which differs by design ("verify|..." against "local|<device>").
  if (key === 'tokenIdentifier' && typeof value === 'string') return '<sign-in>';
  // A cursor is opaque and made of ids and times.
  if (key === 'continueCursor' && typeof value === 'string' && value !== '_end_cursor' && value !== '') return '<cursor>';
  // A database view's fingerprint hashes the database's id (databaseQuery.ts:229), and its cursor carries it.
  if (key === 'fingerprint' && typeof value === 'string' && FINGERPRINT.test(value)) return '<fingerprint>';
  if (key === 'cursor' && isViewCursor(value)) return '<view cursor>';
  // An agent key (keys.ts `newSecret`), made at random.
  if (typeof value === 'string' && AGENT_KEY.test(value)) return '<agent key>';
  if (isId(value)) return name(value);
  if (typeof value === 'string' && UUID.test(value)) return name(value);
  // Ids inside text: a mention (`<@id>`) in a body or a preview. Only a whole word naming a table
  // listed above counts, so a run of 32 letters in a body stays as it is. UUIDs count only inside an
  // atlas-block fence, where a block's id is written, so one typed in a page's text stays as it is.
  if (typeof value === 'string') {
    return value
      .replace(ID_IN_TEXT, (m) => (Object.values(NAMES).includes(tableOf(m)) ? name(m) : m))
      .replace(ATLAS_BLOCK, (fence) => fence.replace(UUID_IN_TEXT, (u) => name(u)));
  }
  return value;
}

/** Calls whose list is in the order of its rows' raw ids, because the index it walks ends in an id:
 *  random in today's backend, in creation order in the core. Their rows are compared in the order of
 *  the names given to those ids, which both sides gave in the same order. */
const BY_RAW_ID = new Set(['workspaces:mine']);

/** The number in a name given to an id (`<projects#4>` is 4), for ordering by those names. */
const nameNumber = (n) => Number(/#(\d+)>$/.exec(String(n))?.[1] ?? 0);

/** Calls whose whole answer is a clock reading: the stamp inbox:restoreDone takes to undo a move. */
const TIME_VALUE = new Set(['inbox:markManyDone']);

// databases:convertProperty returns by_databaseId's index cursor under `cursor`, rather than
// `continueCursor`. Keep its database and row position; only the embedded clock reading differs.
function conversionCursor(value, name) {
  if (typeof value !== 'string') return undefined;
  try {
    const encoded = JSON.parse(value);
    if (!Array.isArray(encoded) || encoded.length !== 3 || !encoded.every((k) => typeof k === 'string')) return undefined;
    const [database, created, row] = encoded.map((k) => JSON.parse(k));
    if (!isId(database) || tableOf(database) !== 'databases' || !isId(row) || tableOf(row) !== 'databaseRows' || typeof created !== 'number' || !Number.isFinite(created)) return undefined;
    return JSON.stringify([name(database), normalise(created, name, '_creationTime'), name(row)].map((k) => JSON.stringify(k)));
  } catch {
    return undefined;
  }
}

// Escape the marker prefix in malformed strings so a backend returning it cannot match a clock.
function fixtureClock(value, valid) {
  const marker = '<time>';
  if (valid) return marker;
  return typeof value === 'string' && value.startsWith(marker) ? marker + value : value;
}

/** A call's answer, normalised. `deps` and `writes` are left out: their topics are keyed hashes made
 *  with each backend's own secret, so they never match. The tables they name are compared on their
 *  own (`tablesOf`). The envelope's keys are compared as a set and their order is counted on its own:
 *  rpc.rs writes them sorted, today's backend writes `status` first. */
export function answerOf(result, name, path) {
  const out = {};
  for (const k of Object.keys(result).sort()) {
    if (k === 'deps' || k === 'writes') continue;
    out[k] = normalise(result[k], name, k);
  }
  if (path === 'databases:convertProperty' && result.status === 'success') {
    const cursor = conversionCursor(result.value?.cursor, name);
    if (cursor !== undefined) out.value.cursor = cursor;
  }
  // These endpoints return an import job stamped by this backend's clock. Do not normalise
  // similarly named caller cells, nested values, malformed fields or error answers.
  if ((path === 'databaseImports:get' || path === 'databaseImports:latest') && result.status === 'success'
      && out.value && typeof out.value === 'object' && !Array.isArray(out.value)) {
    for (const key of ['startedAt', 'finishedAt']) {
      if (typeof out.value[key] === 'number' && Number.isFinite(out.value[key])) out.value[key] = '<time>';
    }
  }
  // A device's sessions are stamped by this backend's clock when its agent checks in. Only these rows:
  // the same names elsewhere are import jobs, caller cells or run times, which are compared as they are.
  if (path === 'liveSessions:mine' && result.status === 'success' && Array.isArray(result.value)) {
    for (const [i, row] of result.value.entries()) {
      if (row == null || typeof row !== 'object') continue;
      for (const key of ['startedAt', 'lastSeenAt']) {
        if (typeof row[key] === 'number' && Number.isFinite(row[key])) out.value[i][key] = '<time>';
      }
    }
  }
  if (path === 'agentLive:feed' && result.status === 'success' && Array.isArray(result.value)) {
    for (const [i, item] of result.value.entries()) {
      if (item == null || !Object.hasOwn(item, 'at')) continue;
      const { at } = item;
      const ms = typeof at === 'string' ? Date.parse(at) : NaN;
      // Both engines return toISOString() here. Keep malformed values, including numeric ones,
      // even though the general normaliser handles numeric at fields in other response shapes.
      out.value[i].at = fixtureClock(at, Number.isFinite(ms) && new Date(ms).toISOString() === at);
    }
  }
  if (path === 'runs:list' && result.status === 'success' && Array.isArray(result.value)) {
    for (const [i, row] of result.value.entries()) {
      if (row?.run == null) continue;
      for (const key of ['order', 'endedAt']) {
        if (!Object.hasOwn(row.run, key)) continue;
        const value = row.run[key];
        out.value[i].run[key] = fixtureClock(value, Number.isFinite(value));
      }
    }
  }
  if (BY_RAW_ID.has(path) && Array.isArray(out.value)) out.value = [...out.value].sort((a, b) => String(a?._id).localeCompare(String(b?._id)));
  // workspaces:get sorts the sidebar's folders by `order` alone (workspaces.ts:41), so two projects'
  // folders with the same order stay in their projects' raw id order, random in today's backend. Those
  // ties go in the order of the names given to the projects; folders of one project keep their order.
  if (path === 'workspaces:get' && Array.isArray(out.value?.folders)) {
    out.value.folders = [...out.value.folders].sort((a, b) => a.order - b.order || (a.projectId === b.projectId ? 0 : nameNumber(a.projectId) - nameNumber(b.projectId)));
  }
  if (TIME_VALUE.has(path) && typeof out.value === 'number') out.value = '<time>';
  return out;
}

/** An agent's view of a value: times given as text put aside, and keys sorted. Today's backend writes an
 *  answer's keys in the order the code set them and the core writes them sorted (serde_json), which an
 *  agent reading JSON cannot tell apart, so their order is not compared. */
function agentView(value) {
  if (Array.isArray(value)) return value.map(agentView);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = agentView(value[k]);
    return out;
  }
  if (typeof value === 'string' && ISO_TIME.test(value)) return '<time>';
  return value;
}

/** An agent step's answer ({ status, body }), normalised as `answerOf` does a call's. An MCP tool's
 *  answer is JSON written as text, which is compared as the JSON it says. */
export function agentAnswerOf(result, name, path) {
  const body = structuredClone(result.body);
  for (const c of body?.result?.content ?? []) {
    if (c?.type !== 'text' || typeof c.text !== 'string') continue;
    try {
      c.text = JSON.parse(c.text);
    } catch {
      // Plain text: compared as it is.
    }
  }
  return answerOf({ status: result.status, body: agentView(body) }, name, path);
}

/** The tables a call's live-update topics name, which should match even though the topics cannot. */
export function tablesOf(result) {
  const named = (topics) => [...new Set((topics ?? []).flatMap((t) => t.tables))].sort().join();
  return `reads ${named(result.deps)}; writes ${named(result.writes)}`;
}

/** Where two normalised answers differ, as paths into them. */
export function diff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const out = [...keys].flatMap((k) => diff(a[k], b[k], `${path}${Array.isArray(a) ? `[${k}]` : `.${k}`}`));
    if (!Array.isArray(a)) {
      const [ka, kb] = [Object.keys(a).filter((k) => k in b), Object.keys(b).filter((k) => k in a)];
      if (ka.join() !== kb.join()) out.push({ path: `${path || '(value)'} key order`, ts: Object.keys(a), rust: Object.keys(b) });
    }
    return out;
  }
  return [{ path: path || '(value)', ts: a, rust: b }];
}
