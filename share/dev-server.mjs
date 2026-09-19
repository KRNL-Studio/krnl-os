#!/usr/bin/env node
/* Atlas — the sharing API, on your laptop, with no Supabase.
 *
 * Same API, same validation, same errors, same response shapes as the deployed
 * edge function, because it imports the same ./function/logic.js and only swaps
 * Postgres for a JSON file and object storage for a folder. That is the whole
 * point: the app-side engineer and the viewer can be built and tested end to end
 * before anything is deployed, and `share/test.mjs` runs unchanged against both.
 *
 *   node share/dev-server.mjs [--port 8787] [--data <file>]
 *
 * Owner key: $ATLAS_OWNER_KEY, default `dev-owner-key`.
 * It also serves share/viewer/ statically, so http://localhost:8787/?s=<token>
 * is a working share link.
 *
 * Zero dependencies. Not hardened, not concurrent, not for the internet.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORS, errorBody, handle, LIMITS, MEDIA_NAME_RE, sha256Hex } from './function/logic.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_DIR = path.join(HERE, 'viewer');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

const PORT = Number(arg('port', process.env.ATLAS_DEV_PORT || 8787));
const DATA_FILE = path.resolve(arg('data', process.env.ATLAS_DEV_DATA || path.join(HERE, '.dev', 'data.json')));
const MEDIA_DIR = path.join(path.dirname(DATA_FILE), 'media');
const OWNER_KEY = process.env.ATLAS_OWNER_KEY || 'dev-owner-key';
const OWNER_NAME = process.env.ATLAS_OWNER_NAME || 'Rohit';

// ---------------------------------------------------------------- the "database"

const empty = () => ({ owners: [], shares: {}, comments: [], events: [], seq: 0, eseq: 0 });
let db = empty();

function load() {
  try {
    db = Object.assign(empty(), JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch {
    db = empty();
  }
}

/* Written straight through rather than debounced: the file is small, and a dev
   server that loses the last write when you ⌃C it is a confusing afternoon. */
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

const clone = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// ---------------------------------------------------------------- media on disk

const mediaDirFor = token => path.join(MEDIA_DIR, token);

async function listMediaFiles(token) {
  try {
    return (await fsp.readdir(mediaDirFor(token))).filter(n => MEDIA_NAME_RE.test(n));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- the store

let baseUrl = `http://localhost:${PORT}`;

const store = {
  async owners() {
    return clone(db.owners);
  },

  async getShare(token) {
    return clone(db.shares[token] || null);
  },

  async findShareByRef(ownerId, ref) {
    const hit = Object.values(db.shares).find(s => s.ownerId === ownerId && s.ref === ref);
    return clone(hit || null);
  },

  async upsertShare(s) {
    const now = new Date().toISOString();
    const prev = db.shares[s.token];
    db.shares[s.token] = {
      token: s.token, ownerId: s.ownerId, kind: s.kind, ref: s.ref, title: s.title,
      payload: clone(s.payload),
      createdAt: prev ? prev.createdAt : now,
      updatedAt: now,
    };
    save();
    return clone(db.shares[s.token]);
  },

  async deleteShare(token) {
    delete db.shares[token];
    db.comments = db.comments.filter(c => c.token !== token);
    // Workspace events are not per-share and survive unpublishing, exactly as in
    // Postgres where atlas.events hangs off the owner and not off a token.
    save();
  },

  mediaBase(token) {
    return `${baseUrl}/media/${token}`;
  },

  listMedia(token) {
    return listMediaFiles(token);
  },

  async putMedia(token, name, bytes) {
    await fsp.mkdir(mediaDirFor(token), { recursive: true });
    await fsp.writeFile(path.join(mediaDirFor(token), name), bytes);
  },

  async deleteMedia(token) {
    await fsp.rm(mediaDirFor(token), { recursive: true, force: true });
  },

  async comments(token) {
    return clone(db.comments.filter(c => c.token === token && !c.deleted)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.seq - b.seq)));
  },

  async getComment(id) {
    return clone(db.comments.find(c => c.id === id && !c.deleted) || null);
  },

  async insertComment(c) {
    const row = {
      id: crypto.randomUUID(),
      token: c.token, author: c.author, body: c.body,
      anchor: c.anchor ?? null, parentId: c.parentId ?? null,
      isOwner: !!c.isOwner, resolved: false, deleted: false,
      createdAt: new Date().toISOString(),
      seq: ++db.seq,
    };
    db.comments.push(row);
    save();
    return clone(row);
  },

  async countComments(token, sinceMs) {
    return db.comments.filter(c => c.token === token && Date.parse(c.createdAt) > sinceMs).length;
  },

  // ------------------------------------------------------------ workspace events

  async pushEvents(ownerId, rows) {
    const seen = new Set(db.events.filter(e => e.ownerId === ownerId).map(e => e.eid));
    let inserted = 0;
    for (const r of rows) {
      if (seen.has(r.eid)) continue;       // idempotent by eid, as in Postgres
      seen.add(r.eid);
      db.events.push({
        seq: ++db.eseq, ownerId, eid: r.eid, t: r.t, by: r.by, ev: r.ev,
        body: clone(r.body), createdAt: new Date().toISOString(),
      });
      inserted++;
    }
    if (inserted) save();
    return { seq: await this.maxSeq(ownerId), inserted };
  },

  async pullEvents(ownerId, sinceSeq, limit) {
    return db.events
      .filter(e => e.ownerId === ownerId && e.seq > sinceSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map(e => Object.assign({}, clone(e.body), { seq: e.seq }));
  },

  async maxSeq(ownerId) {
    let top = 0;
    for (const e of db.events) if (e.ownerId === ownerId && e.seq > top) top = e.seq;
    return top;
  },

  async countCollabEvents(ownerId, sinceMs, ev, by) {
    let byAuthor = 0, byAll = 0;
    for (const e of db.events) {
      if (e.ownerId !== ownerId || e.ev !== ev) continue;
      if (Date.parse(e.createdAt) <= sinceMs) continue;
      if (typeof e.by === 'string' && e.by.startsWith('@')) byAll++;
      if (e.by === by) byAuthor++;
    }
    return { byAuthor, byAll };
  },

  async setResolved(ownerId, commentId, resolved) {
    const c = db.comments.find(x => x.id === commentId && !x.deleted);
    if (!c) return false;
    const share = db.shares[c.token];
    if (!share || share.ownerId !== ownerId) return false;
    c.resolved = resolved;
    save();
    return true;
  },

  async inbox(ownerId, sinceIso) {
    const since = sinceIso ? Date.parse(sinceIso) : 0;
    const mine = new Set(Object.values(db.shares).filter(s => s.ownerId === ownerId).map(s => s.token));
    const meta = t => db.shares[t] || {};
    return {
      comments: db.comments
        .filter(c => mine.has(c.token) && !c.deleted && Date.parse(c.createdAt) > since)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, 500)
        .map(c => ({
          id: c.id, token: c.token, title: meta(c.token).title, kind: meta(c.token).kind, ref: meta(c.token).ref,
          author: c.author, body: c.body, anchor: c.anchor, parentId: c.parentId,
          isOwner: c.isOwner, resolved: c.resolved, createdAt: c.createdAt,
        })),
    };
  },
};

// ---------------------------------------------------------------- static files

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
};

function serveFile(res, file, extraHeaders = {}) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': buf.length,
      'cache-control': 'no-cache',
      ...extraHeaders,
    });
    res.end(buf);
  });
}

// ---------------------------------------------------------------- server

const JSON_HEADERS = { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const sendJson = (res, status, body) => {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': buf.length });
  res.end(buf);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, over = false;
    req.on('data', chunk => {
      size += chunk.length;
      // Keep draining rather than destroying the socket: the client is owed an
      // answer, and it cannot read one from a connection we just tore down.
      if (size > LIMITS.body) { over = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return reject(Object.assign(new Error('too large'), { tooLarge: true }));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

  // Media, served exactly as the public bucket would serve it.
  if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
    const parts = url.pathname.split('/').filter(Boolean);       // ['media', token, name]
    if (parts.length !== 3 || !MEDIA_NAME_RE.test(parts[2]) || !/^[A-Za-z0-9_-]{22,64}$/.test(parts[1])) {
      res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found');
    }
    return serveFile(res, path.join(mediaDirFor(parts[1]), parts[2]), { 'access-control-allow-origin': '*' });
  }

  if (req.method === 'GET') {
    // Everything else is the viewer. `/?s=<token>` is a share link.
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.join(VIEWER_DIR, rel);
    if (!file.startsWith(VIEWER_DIR + path.sep)) {
      res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Forbidden');
    }
    return serveFile(res, file);
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'Use POST' } });

  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (err) {
    if (err && err.tooLarge) return sendJson(res, 413, { error: { code: 'payload_too_large', message: 'Request body is too large' } });
    return sendJson(res, 400, { error: { code: 'bad_request', message: 'Body must be JSON' } });
  }

  try {
    const out = await handle(input, {
      store,
      ownerKey: req.headers['x-atlas-owner'] ?? null,
      viewerBase: `${baseUrl}/`,
    });
    sendJson(res, out.status, out.body);
  } catch (err) {
    const shaped = errorBody(err);
    if (shaped.status >= 500) console.error('atlas-share(dev):', err);
    sendJson(res, shaped.status, shaped.body);
  }
});

// ---------------------------------------------------------------- boot

load();
const keyHash = await sha256Hex(OWNER_KEY);
if (!db.owners.some(o => o.keyHash === keyHash)) {
  db.owners = db.owners.filter(o => o.name !== OWNER_NAME);
  db.owners.push({ id: db.owners.length + 1, name: OWNER_NAME, keyHash });
  save();
}

server.listen(PORT, '127.0.0.1', () => {
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`atlas-share dev server  ${baseUrl}`);
  console.log(`  data   ${DATA_FILE}`);
  console.log(`  media  ${MEDIA_DIR}`);
  console.log(`  owner  ${OWNER_NAME} (x-atlas-owner: ${OWNER_KEY})`);
});

const bye = () => server.close(() => process.exit(0));
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
