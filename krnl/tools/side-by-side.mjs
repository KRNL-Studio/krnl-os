#!/usr/bin/env node
/* The side-by-side check: the same calls, in the same order, against today's TypeScript backend and
   the Rust core, and a comparison of what each answered. Only what is random by design is
   normalised (see `normalise`): ids are replaced by the order each backend first gave them (so the
   first workspace is <workspaces#1> on both sides) and times by <time>. Key order inside values is
   compared, since both backends answer with keys sorted.

     node krnl/tools/side-by-side.mjs --ts http://127.0.0.1:5608 --rust http://127.0.0.1:PORT --rust-token TOKEN --person letters [--out FILE]

   The TypeScript side is the verify skill's instance (`atlas-verify.mjs up`), which accepts
   "dev:<letters>" as a fresh person; the Rust side is `krnl-serve` started with the same name and
   email (`--name Letters --email letters@atlas.test`). Each run makes two workspaces on both
   sides, and today's backend lets one person make three, so use new letters every run. */

import fs from 'node:fs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const TS = arg('--ts');
const RUST = arg('--rust');
const RUST_TOKEN = arg('--rust-token');
const PERSON = arg('--person', 'sidebyside');
const OUT = arg('--out');
if (!TS || !RUST || !RUST_TOKEN) {
  console.error('usage: side-by-side.mjs --ts URL --rust URL --rust-token TOKEN [--person letters] [--out FILE]');
  process.exit(2);
}
const NAME = PERSON[0].toUpperCase() + PERSON.slice(1);
const EMAIL = `${PERSON}@atlas.test`;

const sides = {
  ts: { base: TS, token: `dev:${PERSON}` },
  rust: { base: RUST, token: RUST_TOKEN },
};

async function call(side, kind, path, args) {
  const res = await fetch(`${side.base}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${side.token}` },
    body: JSON.stringify({ calls: [{ kind, path, args }] }),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const { results } = await res.json();
  return results[0];
}

/* ------------------------------------------------------------------ ids */

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function tableOf(id) {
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
const NAMES = {
  10004: 'channels',
  10005: 'docs',
  10006: 'grants',
  10007: 'issueActivity',
  10008: 'issues',
  10009: 'members',
  10010: 'messages',
  10011: 'notifications',
  10012: 'projects',
  10014: 'runs',
  10016: 'users',
  10017: 'workspaces',
  10100: 'folders',
  10171: 'issueDescriptions',
  10194: 'issueViews',
};

/** A well-formed id for `table` that no row has: the same on both sides, for "no such" cases. */
function missing(table) {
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
const NO_PROJECT = missing(10012);
const NO_FOLDER = missing(10100);
const NO_ISSUE = missing(10008);
const NO_MESSAGE = missing(10010);

/* ------------------------------------------------------------------ normalising */

// Clock readings: each backend stamps its own.
const TIME_FIELDS = new Set(['_creationTime', 'updatedAt', 'statusAt', 'completedAt', 'lastMessageAt', 'lastReplyAt', 'expiresAt', 'at', 'readAt', 'doneAt', 'editedAt', 'deletedAt', 'savedAt', 'refreshAt']);
const ID = /^[0-9a-hjkmnp-tv-z]{31,37}$/;
const ID_IN_TEXT = /(?<![0-9a-z])[0-9a-hjkmnp-tv-z]{32}(?![0-9a-z])/g;

/** Ids in the order this side first gave them, per table number. */
function namer() {
  const seen = new Map();
  const counts = new Map();
  return (id) => {
    if (!seen.has(id)) {
      const table = tableOf(id);
      const n = (counts.get(table) ?? 0) + 1;
      counts.set(table, n);
      seen.set(id, `<${table}#${n}>`);
    }
    return seen.get(id);
  };
}

const isId = (s) => typeof s === 'string' && ID.test(s) && tableOf(s) !== null;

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
  // A token identifier names the sign-in, which differs by design ("verify|..." against "local|<device>").
  if (key === 'tokenIdentifier' && typeof value === 'string') return '<sign-in>';
  // A cursor is opaque and made of ids and times.
  if (key === 'continueCursor' && typeof value === 'string' && value !== '_end_cursor' && value !== '') return '<cursor>';
  if (isId(value)) return name(value);
  // Ids inside text: a mention (`<@id>`) in a body or a preview. Only a whole word naming a table
  // listed above counts, so a run of 32 letters in a body stays as it is.
  if (typeof value === 'string') return value.replace(ID_IN_TEXT, (m) => (Object.values(NAMES).includes(tableOf(m)) ? name(m) : m));
  return value;
}

/** A call's answer, normalised. `deps` and `writes` are left out: their topics are keyed hashes made
 *  with each backend's own secret, so they never match. The tables they name are compared on their
 *  own (`tablesOf`). The envelope's keys are compared as a set and their order is counted on its own
 *  (`envelopeOrder`): rpc.rs writes them sorted, today's backend writes `status` first. */
function answerOf(result, name) {
  const out = {};
  for (const k of Object.keys(result).sort()) {
    if (k === 'deps' || k === 'writes') continue;
    out[k] = normalise(result[k], name, k);
  }
  return out;
}

/** The tables a call's live-update topics name, which should match even though the topics cannot. */
function tablesOf(result) {
  const named = (topics) => [...new Set((topics ?? []).flatMap((t) => t.tables))].sort().join();
  return `reads ${named(result.deps)}; writes ${named(result.writes)}`;
}

function diff(a, b, path = '') {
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

/* ------------------------------------------------------------------ the script */

/** Each step: [kind, path, args(ids of this side), keep as, pick(value, state)]. */
const step = (kind, path, args, keep, pick) => [kind, path, args, keep, pick];
const q = (path, args, keep, pick) => step('query', path, args, keep, pick);
const m = (path, args, keep, pick) => step('mutation', path, args, keep, pick);
const idOf = (v) => v.id;

function start() {
  return [
    m('users:ensure', () => ({ name: NAME, email: EMAIL })),
    q('users:me', () => ({})),
    m('workspaces:create', () => ({ name: 'Studio' }), 'ws'),
    q('workspaces:mine', () => ({})),
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launch' }), 'project'),
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launch party' }), 'project2'),
    m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Launch Room' }), 'channel'),
    m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'launch room' })),
    q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'me', (v, s) => {
      s.general = v.channels.find((c) => !c.projectId)._id;
      return v.me._id;
    }),
    m('workspaces:visit', (s) => ({ workspaceId: s.ws })),
    q('members:mentionable', (s) => ({ workspaceId: s.ws })),
    q('inbox:unreadCount', (s) => ({ workspaceId: s.ws })),
    q('inbox:list', (s) => ({ workspaceId: s.ws, done: false })),
    q('inbox:snoozed', (s) => ({ workspaceId: s.ws })),
    q('presence:room', (s) => ({ roomId: s.ws })),
    q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 })),
    q('messages:channel', (s) => ({ channelId: s.channel })),
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'Kick-off: the checklist is in the plan.', needsReply: false }), 'm1', idOf),
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'Second message', needsReply: false }), 'm2', idOf),
    m('messages:send', (s) => ({ channelId: s.channel, body: 'A reply in the thread', parentId: s.m1 })),
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'Another reply', parentId: s.m1, needsReply: false })),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 40 } })),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 1 } }), 'page1', (v) => v.continueCursor),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: s.page1, numItems: 1 } })),
    q('messages:thread', (s) => ({ rootId: s.m1, limit: 200 })),
    q('messages:channel', (s) => ({ channelId: s.channel })),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Write the launch checklist', status: 'todo', priority: 2 }), 'i1', idOf),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Ship it', status: 'backlog', priority: 0 }), 'i2', idOf),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Book the room', status: 'todo', priority: 3 }), 'i3', idOf),
    m('issues:update', (s) => ({ issueId: s.i1, status: 'in_progress' })),
    m('issues:update', (s) => ({ issueId: s.i1, priority: 1 })),
    m('issues:update', (s) => ({ issueId: s.i2, title: 'Ship it on Friday' })),
    m('issues:comment', (s) => ({ issueId: s.i1, body: 'Looks good to me' })),
    m('issues:update', (s) => ({ issueId: s.i3, status: 'done' })),
    q('issues:list', (s) => ({ projectId: s.project, closedLimit: 200 })),
    q('issues:get', (s) => ({ issueId: s.i1 })),
    q('issues:activity', (s) => ({ issueId: s.i1, paginationOpts: { cursor: null, numItems: 50 } })),
    q('issueViews:list', (s) => ({ projectId: s.project })),
    q('github:forProject', (s) => ({ projectId: s.project })),
    q('github:proposals', (s) => ({ projectId: s.project })),
    q('github:issueLinks', (s) => ({ issueId: s.i1 })),
    q('reviews:list', (s) => ({ issueId: s.i1 })),
    q('devmode:issuePins', (s) => ({ issueId: s.i1 })),
    // Refusals and missing things.
    m('projects:create', (s) => ({ workspaceId: s.ws, name: '   ' })),
    m('workspaces:create', () => ({ name: '' })),
    q('workspaces:get', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf' })),
    m('issues:update', () => ({ issueId: 'k17fnzcp53v1ngh3aq3nt2qbqdeh0bw1', status: 'done' })),
    q('presence:room', () => ({ roomId: 'nonsense' })),
    q('nothing:here', () => ({})),
    // A second workspace, for things that belong somewhere else.
    m('workspaces:create', () => ({ name: 'Elsewhere' }), 'ws2'),
    q('workspaces:get', (s) => ({ workspaceId: s.ws2 }), 'general2', (v) => v.channels.find((c) => !c.projectId)._id),
    m('projects:create', (s) => ({ workspaceId: s.ws2, name: 'Away' }), 'away'),
    m('issues:create', (s) => ({ projectId: s.away, title: 'Far away' }), 'far', idOf),
  ];
}

/** messages:edit, resolve, remove and removeMany, with the thread cases for deletes. */
function chat() {
  const thread = (k) => (s) => ({ rootId: s[k], limit: 200 });
  const page = (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 40 } });
  const send = (keep, body, parent) => m('messages:send', (s) => ({ channelId: s.channel, body, ...(parent ? { parentId: s[parent] } : {}) }), keep);
  return [
    // Editing.
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'first' }), 'e1', idOf),
    m('messages:edit', (s) => ({ id: s.e1, body: '  first, edited  ' })),
    q('messages:thread', thread('e1')),
    m('messages:edit', (s) => ({ id: s.e1, body: ' \n ' })),
    m('messages:edit', (s) => ({ id: s.e1, body: 'a'.repeat(20001) })),
    m('messages:edit', (s) => ({ id: s.e1, body: '\u{feff}é'.repeat(10000) })),
    m('messages:edit', (s) => ({ id: s.e1, body: 'first, edited' })),
    m('messages:edit', (s) => ({ id: s.e1, body: `<@${s.me}> and <@${s.me}> again` })),
    q('messages:thread', thread('e1')),
    m('messages:edit', (s) => ({ id: s.e1, body: 'no one now' })),
    q('messages:thread', thread('e1')),
    m('messages:edit', () => ({ id: NO_MESSAGE, body: 'x' })),
    // A question nobody was asked, then someone is.
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'anyone?', needsReply: true, kind: 'question' }), 'qn', idOf),
    m('messages:edit', (s) => ({ id: s.qn, body: 'still nobody?' })),
    q('messages:thread', thread('qn')),
    m('messages:edit', (s) => ({ id: s.qn, body: `<@${s.me}> anyone?` })),
    q('messages:thread', thread('qn')),
    // Resolving.
    m('messages:resolve', (s) => ({ id: s.qn, resolved: true })),
    q('messages:thread', thread('qn')),
    m('messages:resolve', (s) => ({ id: s.qn, resolved: true })),
    m('messages:resolve', (s) => ({ id: s.qn, resolved: false })),
    q('messages:thread', thread('qn')),
    m('messages:resolve', (s) => ({ id: s.e1, resolved: false })),
    m('messages:resolve', () => ({ id: NO_MESSAGE, resolved: true })),
    // A thread: a reply goes, then the root, which stays as a deleted line while it has replies.
    send('root', 'root'),
    send('r1', 'r1', 'root'),
    send('r2', 'r2', 'root'),
    send('r3', 'r3 to a reply', 'r1'),
    m('messages:edit', (s) => ({ id: s.r1, body: 'r1, edited' })),
    m('messages:resolve', (s) => ({ id: s.r2, resolved: true })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: true })),
    m('messages:remove', (s) => ({ id: s.r1 })),
    q('messages:thread', thread('root')),
    m('messages:remove', (s) => ({ id: s.root })),
    q('messages:thread', thread('root')),
    q('messages:list', page),
    m('messages:edit', (s) => ({ id: s.root, body: 'back' })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: false })),
    m('messages:remove', (s) => ({ id: s.root })),
    send('r4', 'r4 after the root went', 'root'),
    q('messages:thread', thread('root')),
    m('messages:remove', (s) => ({ id: s.r2 })),
    m('messages:remove', (s) => ({ id: s.r3 })),
    q('messages:thread', thread('root')),
    // The last reply of a deleted root takes the root with it.
    m('messages:remove', (s) => ({ id: s.r4 })),
    q('messages:thread', thread('root')),
    q('messages:list', page),
    m('messages:remove', (s) => ({ id: s.root })),
    m('messages:remove', (s) => ({ id: s.r2 })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: true })),
    m('messages:edit', (s) => ({ id: s.root, body: 'x' })),
    // A root with no replies goes at once.
    send('lone', 'lone'),
    m('messages:remove', (s) => ({ id: s.lone })),
    q('messages:thread', thread('lone')),
    // A root kept while its replies all go stays.
    send('kept', 'kept'),
    send('k1', 'k1', 'kept'),
    m('messages:remove', (s) => ({ id: s.k1 })),
    q('messages:thread', thread('kept')),
    m('messages:remove', (s) => ({ id: s.kept })),
    q('messages:thread', thread('kept')),
    // Deleting many.
    send('a', 'a'),
    send('b', 'b'),
    send('t', 't'),
    send('t1', 't1', 't'),
    send('u', 'u'),
    send('u1', 'u1', 'u'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.a, s.b, s.a, s.t] })),
    q('messages:thread', thread('t')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.t, s.t1, s.a, NO_MESSAGE] })),
    q('messages:thread', thread('t')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.u, s.u1, s.u] })),
    q('messages:thread', thread('u')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [] })),
    send('c', 'c'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: Array(101).fill(s.c) })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: Array(100).fill(s.c) })),
    m('messages:send', (s) => ({ channelId: s.general2, body: 'there' }), 'there'),
    send('d', 'd'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.there, s.d] })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws2, ids: [s.there] })),
    // The general channel.
    m('messages:send', (s) => ({ channelId: s.general, body: 'gen' }), 'gen'),
    m('messages:edit', (s) => ({ id: s.gen, body: 'gen, edited' })),
    m('messages:remove', (s) => ({ id: s.gen })),
    // Bad arguments and the wrong kind.
    m('messages:edit', (s) => ({ id: s.channel, body: 'x' })),
    m('messages:remove', (s) => ({ id: s.lone, extra: 1 })),
    m('messages:resolve', (s) => ({ id: s.lone })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [null] })),
    q('messages:remove', (s) => ({ id: s.lone })),
    q('messages:list', page),
    q('messages:channel', (s) => ({ channelId: s.channel })),
  ];
}

/** Sub-issues, assignees, earlier descriptions and "Done when" ticks. */
function family() {
  const get = (k) => q('issues:get', (s) => ({ issueId: s[k] }));
  const activity = (k) => q('issues:activity', (s) => ({ issueId: s[k], paginationOpts: { cursor: null, numItems: 50 } }));
  const tick = (k, index, text, done, ref) => m('issues:check', (s) => ({ issueId: s[k], index, text, done, ...(ref !== undefined ? { ref } : {}) }));
  return [
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Board' }), 'board'),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Parent', description: 'Intro\n\nDone when:\n- one\n- two\n- three' }), 'P', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Child one', parentId: s.P, assigneeId: s.me }), 'C1', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Child two', parentId: s.P, status: 'in_progress' }), 'C2', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Another parent' }), 'Q', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Grandchild', parentId: s.C1 })),
    q('issues:children', (s) => ({ issueId: s.P })),
    q('issues:children', (s) => ({ issueId: s.C1 })),
    // My issues: the open ones given to me, across projects.
    q('issues:mine', (s) => ({ workspaceId: s.ws })),
    m('issues:update', (s) => ({ issueId: s.Q, assigneeId: s.me })),
    m('issues:update', (s) => ({ issueId: s.C1, status: 'done' })),
    q('issues:mine', (s) => ({ workspaceId: s.ws })),
    m('issues:update', (s) => ({ issueId: s.C1, status: 'todo' })),
    q('issues:mine', (s) => ({ workspaceId: s.ws, extra: true })),
    q('issues:children', () => ({ issueId: NO_ISSUE })),
    q('issues:parentChoices', (s) => ({ issueId: s.C1 })),
    q('issues:parentChoices', (s) => ({ issueId: s.P })),
    q('issues:parentChoices', () => ({ issueId: NO_ISSUE })),
    get('P'),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: null })),
    q('issues:children', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: s.Q })),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, parentId: s.C1 })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: s.C1 })),
    m('issues:update', (s) => ({ issueId: s.Q, parentId: s.C1 })),
    m('issues:update', () => ({ issueId: NO_ISSUE, parentId: null })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: NO_ISSUE })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: s.far })),
    m('issues:update', (s) => ({ issueId: s.P, status: 'done' })),
    q('issues:children', (s) => ({ issueId: s.P })),
    get('P'),
    get('C2'),
    activity('P'),
    activity('Q'),
    // Whom an issue can be given to.
    q('issues:assignable', (s) => ({ projectId: s.board })),
    q('issues:assignable', (s) => ({ projectId: s.board, folderId: NO_FOLDER })),
    q('issues:assignable', () => ({ projectId: NO_PROJECT })),
    q('issues:assignable', (s) => ({ projectId: s.away })),
    // A description edit, then its history.
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro\n\nDone when:\n- one\n- two, reworded\n- three' })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Stale', descriptionRevision: 0 })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro, longer\n\nDone when:\n- one\n- two, reworded\n- three', descriptionRevision: 1 })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro, longer\n\nDone when:\n- one\n- two, reworded\n- three' })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    q('issues:descriptionHistory', () => ({ issueId: NO_ISSUE })),
    get('P'),
    // Ticks.
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true, 'PR #12'),
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true, '   '),
    tick('P', 2, 'three', true),
    get('P'),
    tick('P', 2, 'three', false),
    tick('P', 2, 'three', false),
    tick('P', 1, 'one', true),
    tick('P', 9, 'nine', true),
    tick('Q', 0, 'one', true),
    m('issues:check', () => ({ issueId: NO_ISSUE, index: 0, text: 'one', done: true })),
    tick('P', 1, 'two, reworded', true, 'x'.repeat(320)),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro\n\nDone when:\n- two, reworded\n- three\n- four' })),
    get('P'),
    activity('P'),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    // Items quoted long, items over two lines, and Windows line endings (which today's backend reads as no list).
    m('issues:create', (s) => ({ projectId: s.board, title: 'Long list', description: `Done when\n- ${'w'.repeat(130)}\n- second item\n  continues here\n- *third*` }), 'L', idOf),
    tick('L', 0, 'w'.repeat(130), true),
    tick('L', 1, 'second item', true),
    tick('L', 1, 'second item\ncontinues here', true),
    tick('L', 2, '*third*', true, ' https://example.test/pull/7 '),
    get('L'),
    activity('L'),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Windows list', description: 'Done when\r\n- one\r\n- two' }), 'R', idOf),
    tick('R', 0, 'one', true),
    // Only the latest 50 earlier descriptions are kept.
    ...Array.from({ length: 53 }, (_, i) => m('issues:update', (s) => ({ issueId: s.Q, description: `Draft ${i + 1}` }))),
    q('issues:descriptionHistory', (s) => ({ issueId: s.Q })),
    get('Q'),
    // Bad arguments.
    m('issues:check', (s) => ({ issueId: s.P, index: '0', text: 'one', done: true })),
    q('issues:children', (s) => ({ issueId: s.channel })),
    q('issues:assignable', (s) => ({ projectId: s.board, extra: true })),
  ];
}

/** The board: drops between cards and between columns, a renumbered column, and the refusals. */
function board() {
  const make = (k, title, status) => m('issues:create', (s) => ({ projectId: s.board, title, ...(status ? { status } : {}) }), k, idOf);
  const move = (k, status, place = {}) =>
    m('issues:move', (s) => ({ issueId: s[k], status, ...Object.fromEntries(Object.entries(place).map(([at, id]) => [at, s[id] ?? id])) }));
  const list = q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 }));
  // Drops into one gap, alternately, until halving runs out of room and the column is renumbered.
  // The board is read twice on the way, while ranks carry long fractions.
  const squeeze = [];
  for (let i = 0; i < 56; i++) {
    squeeze.push(move(i % 2 ? 'E' : 'D', 'todo', { before: 'C' }));
    if (i === 23 || i === 46) squeeze.push(list);
  }
  return [
    make('A', 'Card A'),
    make('B', 'Card B'),
    make('C', 'Card C'),
    make('D', 'Card D', 'backlog'),
    make('E', 'Card E', 'backlog'),
    list,
    move('D', 'todo', { before: 'A' }),
    move('E', 'in_progress'),
    move('E', 'todo', { after: 'A' }),
    move('B', 'todo', { before: 'C' }),
    move('A', 'todo', { before: 'E' }),
    move('A', 'todo'),
    move('C', 'in_review', { after: 'C2' }),
    move('C', 'in_review'),
    move('C', 'todo', { after: 'D' }),
    list,
    move('A', 'todo', { before: 'A' }),
    move('A', 'todo', { before: 'D', after: 'B' }),
    move('A', 'backlog', { before: 'D' }),
    move('A', 'todo', { before: 'i3' }),
    move('A', 'todo', { after: 'far' }),
    move('P', 'done'),
    move('A', 'todo', { before: NO_ISSUE }),
    m('issues:move', () => ({ issueId: NO_ISSUE, status: 'todo' })),
    m('issues:move', (s) => ({ issueId: s.A, status: 'later' })),
    move('A', 'done', { after: 'C2' }),
    move('A', 'done'),
    move('B', 'done', { after: 'A' }),
    list,
    ...squeeze,
    list,
    q('issues:get', (s) => ({ issueId: s.D })),
    q('issues:activity', (s) => ({ issueId: s.D, paginationOpts: { cursor: null, numItems: 50 } })),
  ];
}

/** Triage: accepting, closing as a duplicate and declining, with findings beneath. */
function triage() {
  const make = (k, title, extra = {}) =>
    m('issues:create', (s) => ({ projectId: s.board, title, ...Object.fromEntries(Object.entries(extra).map(([f, v]) => [f, s[v] ?? v])) }), k, idOf);
  const decide = (k, args) => m('issues:triage', (s) => ({ issueId: s[k], ...Object.fromEntries(Object.entries(args).map(([f, v]) => [f, s[v] ?? v])) }));
  const get = (k) => q('issues:get', (s) => ({ issueId: s[k] }));
  const activity = (k) => q('issues:activity', (s) => ({ issueId: s[k], paginationOpts: { cursor: null, numItems: 50 } }));
  return [
    make('T', 'Finding', { status: 'triage' }),
    make('U', 'Under the finding', { parentId: 'T' }),
    q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 })),
    decide('T', { decision: 'accept', status: 'backlog' }),
    get('T'),
    get('U'),
    decide('T', { decision: 'accept' }),
    make('X', 'A copy', { status: 'triage' }),
    decide('X', { decision: 'duplicate' }),
    decide('X', { decision: 'duplicate', duplicateOf: 'X' }),
    decide('X', { decision: 'duplicate', duplicateOf: NO_ISSUE }),
    decide('X', { decision: 'duplicate', duplicateOf: 'far' }),
    decide('X', { decision: 'duplicate', duplicateOf: 'P' }),
    get('X'),
    activity('X'),
    activity('P'),
    make('Y', 'Not for us', { status: 'triage' }),
    make('Y1', 'Under it', { parentId: 'Y' }),
    decide('Y', { decision: 'duplicate', duplicateOf: 'P' }),
    decide('Y', { decision: 'decline' }),
    decide('Y', { decision: 'decline', reason: '   ' }),
    decide('Y', { decision: 'decline', reason: '  Out of scope for the launch  ' }),
    get('Y'),
    get('Y1'),
    activity('Y'),
    activity('Y1'),
    make('Z', 'Started under triage', { status: 'triage' }),
    make('Z1', 'Already going', { parentId: 'Z', status: 'in_progress' }),
    decide('Z', { decision: 'decline', reason: 'r'.repeat(600) }),
    get('Z'),
    get('Z1'),
    make('W', 'One more', { status: 'triage' }),
    make('W1', 'Going too', { parentId: 'W', status: 'in_progress' }),
    decide('W', { decision: 'duplicate', duplicateOf: 'Q' }),
    get('W'),
    get('W1'),
    activity('Q'),
    m('issues:triage', () => ({ issueId: NO_ISSUE, decision: 'accept' })),
    decide('T', { decision: 'maybe' }),
    decide('T', { decision: 'accept', status: 'done' }),
    // A card dragged into Triage waits there like a finding.
    m('issues:move', (s) => ({ issueId: s.E, status: 'triage' })),
    decide('E', { decision: 'accept', status: 'todo' }),
    get('E'),
    activity('E'),
    q('issues:children', (s) => ({ issueId: s.T })),
    q('issues:parentChoices', (s) => ({ issueId: s.U })),
    q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 })),
  ];
}

const steps = [...start(), ...chat(), ...family(), ...board(), ...triage()];
const state = { ts: {}, rust: {} };
const names = { ts: namer(), rust: namer() };
const report = [];
let same = 0;
let envelopeOrder = 0;
const tablesDiffer = new Map();
for (const [kind, path, makeArgs, keep, pick] of steps) {
  const answers = {};
  const envelopes = {};
  const tables = {};
  for (const which of ['ts', 'rust']) {
    const s = state[which];
    const r = await call(sides[which], kind, path, makeArgs(s));
    if (keep && r.status === 'success') s[keep] = pick ? pick(r.value, s) : r.value;
    answers[which] = answerOf(r, names[which]);
    envelopes[which] = Object.keys(r).join();
    tables[which] = tablesOf(r);
  }
  if (envelopes.ts !== envelopes.rust) envelopeOrder++;
  const tablesSame = tables.ts === tables.rust;
  if (!tablesSame) {
    const k = `${path}  ts: ${tables.ts}  rust: ${tables.rust}`;
    tablesDiffer.set(k, (tablesDiffer.get(k) ?? 0) + 1);
  }
  const d = diff(answers.ts, answers.rust);
  if (!d.length) same++;
  report.push({ path, kind, same: !d.length, differences: d, ...(d.length ? { ts: answers.ts, rust: answers.rust } : { answer: answers.ts }), ...(tablesSame ? {} : { tables }) });
  console.log(`${d.length ? 'DIFF' : 'same'}  ${path}${d.length ? `  (${d.length}: ${d.slice(0, 3).map((x) => x.path).join(', ')})` : ''}`);
}
console.log(`\n${same} of ${steps.length} calls answered the same.`);
if (envelopeOrder) console.log(`The envelope's keys came in another order in ${envelopeOrder} calls (rpc.rs writes them sorted).`);
if (tablesDiffer.size) {
  console.log(`Live-update tables differed in ${[...tablesDiffer.values()].reduce((a, b) => a + b, 0)} calls:`);
  for (const [k, n] of tablesDiffer) console.log(`  ${n} x ${k}`);
}
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ same, total: steps.length, envelopeOrder, report }, null, 1));
