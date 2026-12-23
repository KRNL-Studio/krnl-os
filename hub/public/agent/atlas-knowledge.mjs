#!/usr/bin/env node
// Portable, opt-in document ingestion and recovery. Node 18+, no dependencies.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { clean } from './atlas-history.mjs';

export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
/** A link the server answered with, made absolute against the server's own address: a hosted core with
 *  no public origin answers relative links (`/api/storage/...`), which Node's fetch cannot follow. */
export function serverUrl(url, base) {
  if (typeof url !== 'string' || !url) throw new Error('The server answered no link');
  if (!base) throw new Error('No server address to resolve the link against');
  return new URL(url, base).toString();
}
const MAX = 1024 * 1024;
const TYPES = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.csv', '.json']);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const idOf = d => d._id || d.id;
const parentOf = d => d.parentId || d.parentDocument;
const clone = value => JSON.parse(JSON.stringify(value));
const restoreDocument = d => ({ ...clone(d), _id: idOf(d), ...(parentOf(d) ? { parentId: parentOf(d) } : {}) });

const RETRYABLE_READS = new Set(['knowledge_export', 'file_read']);
const READ_RETRIES = 5;
const MAX_RETRY_WAIT = 60000;
function retryDelay(header, retry, now) {
  const value = header?.trim();
  let delay;
  if (value && /^\d+$/.test(value)) delay = Number(value) * 1000;
  else if (value && /^[A-Za-z]/.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) delay = Math.max(0, date - now);
  }
  // Older servers may omit Retry-After; still back off within a finite budget.
  return delay ?? Math.min(1000 * 2 ** retry, MAX_RETRY_WAIT);
}
export function createAgentCall(cfg, {
  request = fetch,
  wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  now = Date.now,
  onRetry = message => console.error(message),
} = {}) {
  return async (action, params) => {
    if (!cfg.url || !cfg.key) throw new Error('Set ATLAS_URL/ATLAS_KEY or pair this device first');
    const body = JSON.stringify({ agent: cfg.agent, action, args: params });
    for (let retry = 0; ; retry++) {
      const response = await request(`${cfg.url}/api/agent`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` }, body, signal: AbortSignal.timeout(120000) });
      const data = await response.json().catch(() => ({}));
      // These actions read only. Unknown actions and all writes never retry.
      if (response.status === 429 && RETRYABLE_READS.has(action)) {
        if (retry >= READ_RETRIES) throw new Error(`KRNL OS rate limit (${action}) persisted after ${READ_RETRIES} retries; export stopped. Try again later.`);
        const delay = retryDelay(response.headers.get('retry-after'), retry, now());
        if (!Number.isFinite(delay) || delay > MAX_RETRY_WAIT) throw new Error(`KRNL OS rate limit (${action}) asks for a wait longer than 60 seconds; export stopped. Try again later.`);
        onRetry(`KRNL OS rate limit (${action}); waiting ${delay / 1000}s before retry ${retry + 1}/${READ_RETRIES}.`);
        await wait(delay);
        continue;
      }
      if (!response.ok || data.error) throw new Error(data.error?.message || `HTTP ${response.status} (${action})`);
      if (!own(data, 'result')) throw new Error(`Invalid ${action} response`);
      return data.result;
    }
  };
}

export function prepare(file, options = {}) {
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Symlink sources are not imported: ${file}`);
  const real = fs.realpathSync(file);
  if (options.allowDir && !inside(options.allowDir, real)) throw new Error(`Source escaped the allowed directory: ${file}`);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${real}`);
  if (stat.size > MAX) throw new Error(`File exceeds ${MAX} bytes: ${real}`);
  const bytes = fs.readFileSync(real);
  if (bytes.length > MAX) throw new Error(`File exceeds ${MAX} bytes: ${real}`);
  const ext = path.extname(real).toLowerCase();
  if (!TYPES.has(ext)) throw new Error(`Unsupported format ${ext}; explicitly extract PDF/DOCX to text first.`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`Expected UTF-8 text: ${real}`); }
  if (text.includes('\0')) throw new Error(`Expected UTF-8 text without NUL bytes: ${real}`);
  if (ext === '.json') text = JSON.stringify(JSON.parse(text), null, 2);
  if (ext === '.html' || ext === '.htm') {
    text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\s*(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&(?:nbsp|lt|gt|amp|quot|apos);|&#(?:x[\da-f]+|\d+);/gi, entity => {
        const known = { '&nbsp;': ' ', '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
        if (own(known, entity.toLowerCase())) return known[entity.toLowerCase()];
        const n = entity.toLowerCase().startsWith('&#x') ? parseInt(entity.slice(3), 16) : parseInt(entity.slice(2), 10);
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : entity;
      });
  }
  let redacted;
  try { redacted = clean(text); }
  catch (error) { throw new Error(`Cannot prepare ${real}: ${error.message}`); }
  if (!redacted.text) throw new Error(`Source contains no importable text: ${real}`);
  if (redacted.text.length > 900000) throw new Error(`Prepared document exceeds 900,000 characters: ${real}`);
  const sourceId = options.sourceId || `file:${real}`;
  if (sourceId.length > 500) throw new Error('Source ID exceeds 500 characters; use --source-id for this file');
  return { sourceId, sourceHash: sha256(bytes), sourceUrl: options.sourceUrl || pathToFileURL(real).href, title: path.basename(real, ext), markdown: redacted.text, format: ext.slice(1), redacted: redacted.redacted };
}

function inside(root, file) { const rel = path.relative(root, file); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)); }
export function allowedDirectory(dir, home = os.homedir()) {
  const root = fs.realpathSync(dir);
  const resolvedHome = fs.realpathSync(home);
  if (!fs.statSync(root).isDirectory()) throw new Error(`Expected an allowed directory: ${root}`);
  if (root === path.parse(root).root || inside(root, resolvedHome)) throw new Error('Choose a scoped document folder, not filesystem root, home, or an ancestor of home');
  return root;
}
export function filesIn(root) {
  const result = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) result.push(...filesIn(file));
    else if (entry.isFile() && TYPES.has(path.extname(file).toLowerCase())) result.push(file);
  }
  return result.sort();
}

// Key fingerprints isolate state when a device is paired with a different workspace/person.
// No credential or signed download URL is saved in an archive or import state.
export function stateNamespace({ url = '', key = '', agent = 'knowledge-cli' }) { return sha256(JSON.stringify([url.replace(/\/+$/, ''), sha256(key), agent])); }
export async function importFiles(files, call, state, options = {}) {
  const previews = [];
  for (const file of files) {
    const doc = prepare(file, options), prior = own(state, doc.sourceId) ? state[doc.sourceId] : undefined;
    if (prior?.sourceHash === doc.sourceHash) continue;
    previews.push({ file, title: doc.title, bytes: Buffer.byteLength(doc.markdown), redacted: doc.redacted, update: !!prior });
    if (options.dryRun) continue;
    const { sourceId, sourceHash, sourceUrl, title, markdown } = doc;
    const result = await call('knowledge_import', {
      sourceId, sourceHash, sourceUrl, title, markdown,
      ...(options.project ? { project: options.project } : {}), ...(options.folder ? { folder: options.folder } : {}),
      ...(prior ? { expectedRevision: prior.revision, baseVersion: prior.baseVersion } : {}),
    });
    const documentId = result?.documentId || result?.docId;
    if (!documentId || !Number.isInteger(result?.revision) || result.revision < 0 || !Number.isInteger(result?.baseVersion) || result.baseVersion < 0) {
      throw new Error('Import response missing documentId/revision/baseVersion; stopped to protect future updates');
    }
    Object.defineProperty(state, doc.sourceId, { value: { sourceHash, revision: result.revision, baseVersion: result.baseVersion, documentId }, enumerable: true, writable: true, configurable: true });
    options.save?.(state);
  }
  return previews;
}

function references(documents) {
  const refs = new Map();
  for (const d of documents) for (const attachment of d.attachments || []) {
    if (!attachment || typeof attachment.storageId !== 'string' || !attachment.storageId) throw new Error(`Invalid attachment inventory on ${idOf(d)}`);
    if (!refs.has(attachment.storageId)) refs.set(attachment.storageId, { ...attachment, docId: idOf(d) });
  }
  return refs;
}
function externalMediaReferences(documents, source, legacy = false) {
  const external = [], mediaTypes = new Set(['image', 'file', 'audio', 'video']);
  const base = source?.url || 'https://archive.invalid';
  const address = value => {
    try {
      const url = new URL(value, base);
      // With no source URL, an origin inherited from the base is only a placeholder.
      if (!source?.url && !legacy && url.origin === base && new URL(value, 'https://relative.invalid').origin !== base)
        return url.pathname;
      return `${url.origin}${url.pathname}`;
    } catch { return value; }
  };
  for (const document of documents) {
    const managed = new Set((document.attachments || []).filter(a => a.url).map(a => address(a.url)));
    const seen = new Set();
    const visit = blocks => {
      for (const block of blocks || []) {
        if (!block || typeof block !== 'object') continue;
        const url = block.props?.url;
        if (mediaTypes.has(block.type) && typeof url === 'string' && url && !managed.has(address(url))) {
          if (!seen.has(url)) { external.push({ docId: idOf(document), kind: block.type, url }); seen.add(url); }
        }
        if (Array.isArray(block.children)) visit(block.children);
      }
    };
    visit(document.blocks);
  }
  return external;
}
export function makeArchive(documents, options = {}) {
  const records = documents.map(document => ({ document, checksum: sha256(JSON.stringify(document)) }));
  const files = options.files || [];
  const refs = references(documents);
  const available = new Set(files.map(f => f.storageId));
  const missing = [...refs.keys()].filter(id => !available.has(id));
  const inventoryComplete = documents.every(d => Array.isArray(d.attachments));
  const external = externalMediaReferences(documents, options.source);
  const managedComplete = inventoryComplete && !missing.length;
  const coverage = { documents: 'accessible', attachmentInventoryComplete: inventoryComplete, managedAttachmentsComplete: managedComplete, attachments: managedComplete && !external.length ? 'complete' : 'references', missingAttachments: missing, externalMediaReferences: external };
  const payload = { records, files, coverage, ...(options.source ? { source: options.source } : {}) };
  return { format: 'atlas-knowledge', version: 2, createdAt: new Date().toISOString(), count: records.length, ...payload, checksum: sha256(JSON.stringify(payload)) };
}
function fileBytes(file) {
  if (typeof file.data !== 'string' || file.data.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data)) throw new Error('Invalid attachment base64');
  const bytes = Buffer.from(file.data, 'base64');
  if (bytes.length !== file.size || file.checksum !== sha256(bytes)) throw new Error(`Attachment checksum/size mismatch: ${file.storageId}`);
  return bytes;
}
export function validateArchive(archive) {
  if (archive?.format !== 'atlas-knowledge' || ![1, 2].includes(archive.version) || !Array.isArray(archive.records)) throw new Error('Unsupported knowledge archive');
  const payload = archive.version === 1 ? archive.records : { records: archive.records, files: archive.files, coverage: archive.coverage, ...(archive.source ? { source: archive.source } : {}) };
  if (archive.count !== archive.records.length || archive.checksum !== sha256(JSON.stringify(payload))) throw new Error('Archive checksum/count mismatch');
  const ids = new Set();
  for (const record of archive.records) {
    const { document, checksum } = record || {};
    if (!document || checksum !== sha256(JSON.stringify(document))) throw new Error('Document checksum mismatch');
    const id = idOf(document);
    if (typeof id !== 'string' || !id || ids.has(id)) throw new Error('Missing or duplicate document ID');
    ids.add(id);
  }
  const documents = archive.records.map(r => r.document);
  const parents = new Map(documents.map(d => [idOf(d), parentOf(d)]));
  for (const id of ids) {
    const seen = new Set(); let current = id;
    while (current) {
      if (!ids.has(current)) throw new Error(`Missing parent ${current}; archive is incomplete`);
      if (seen.has(current)) throw new Error('Archive relationships contain a cycle');
      seen.add(current); current = parents.get(current);
    }
  }
  if (archive.version === 2) {
    if (!Array.isArray(archive.files) || !archive.coverage || !Array.isArray(archive.coverage.missingAttachments)) throw new Error('Invalid archive coverage');
    const fileIds = new Set();
    for (const f of archive.files) {
      if (!f?.storageId || fileIds.has(f.storageId)) throw new Error('Missing or duplicate attachment ID');
      fileIds.add(f.storageId); fileBytes(f);
    }
    const refs = references(documents);
    if ([...fileIds].some(id => !refs.has(id))) throw new Error('Archive has unreferenced attachment bytes');
    const missing = [...refs.keys()].filter(id => !fileIds.has(id));
    const inventoryComplete = documents.every(d => Array.isArray(d.attachments));
    const managedComplete = inventoryComplete && !missing.length;
    const mediaMatches = (external) => archive.coverage.attachments === (managedComplete && !external.length ? 'complete' : 'references') &&
      JSON.stringify(external) === JSON.stringify(archive.coverage.externalMediaReferences);
    // Older version 2 archives without a source may have used the placeholder as an origin.
    const mediaValid = mediaMatches(externalMediaReferences(documents, archive.source)) ||
      (!archive.source?.url && mediaMatches(externalMediaReferences(documents, archive.source, true)));
    if (archive.coverage.attachmentInventoryComplete !== inventoryComplete || archive.coverage.managedAttachmentsComplete !== managedComplete || JSON.stringify(missing) !== JSON.stringify(archive.coverage.missingAttachments) || !mediaValid) throw new Error('Archive attachment coverage mismatch');
  }
  return documents;
}

export async function exportArchive(call, options = {}) {
  const documents = [], cursors = new Set(); let cursor;
  for (;;) {
    const page = await call('knowledge_export', { ...(cursor ? { cursor } : {}), ...(options.project ? { project: options.project } : {}), limit: 10 });
    if (!Array.isArray(page?.documents) || typeof page.isDone !== 'boolean') throw new Error('Invalid export page');
    documents.push(...page.documents);
    if (page.isDone) break;
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) throw new Error('Export cursor did not advance');
    cursors.add(page.nextCursor); cursor = page.nextCursor;
  }
  const files = [];
  if (options.includeFiles) {
    if (!documents.every(d => Array.isArray(d.attachments))) throw new Error('Server omitted attachment inventory; cannot verify byte coverage');
    for (const [storageId, ref] of references(documents)) {
      const result = await call('file_read', { storageId, docId: ref.docId });
      if (result?.storageId !== storageId || typeof result.url !== 'string') throw new Error(`Invalid attachment download response: ${storageId}`);
      const bytes = Buffer.from(await options.download(result.url));
      if (Number.isFinite(result.size) && bytes.length !== result.size) throw new Error(`Attachment download size mismatch: ${storageId}`);
      files.push({ storageId, name: ref.name || result.name, contentType: result.contentType || ref.contentType || 'application/octet-stream', size: bytes.length, checksum: sha256(bytes), data: bytes.toString('base64') });
    }
  }
  const archive = makeArchive(documents, { files, source: options.source }); validateArchive(archive); return archive;
}

/** A table the core will not lay out as a page (krnl-docs document.rs holds_oversized_table): more than
 *  1,000 rows, 1,000 cells in a row, 10,000 cells or 1,000 column widths, a span over 1,000, or a row
 *  wider than 1,000 grid columns, spans counted. The editor never checks a table's size, so a stored page
 *  or an archive can hold one. */
const TABLE_LIMIT = 1000, TABLE_CELLS = 10000;
function largeTable(blocks) {
  const prop = (cell, name) => (cell && typeof cell === 'object' ? cell.props?.[name] : undefined);
  const span = (cell, name) => { const n = prop(cell, name); return Number.isSafeInteger(n) ? n : undefined; };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'table') {
      const content = block.content ?? {}, rows = Array.isArray(content.rows) ? content.rows : [];
      if ((Array.isArray(content.columnWidths) && content.columnWidths.length > TABLE_LIMIT) || rows.length > TABLE_LIMIT) return true;
      let cells = 0;
      for (const row of rows) {
        const list = Array.isArray(row?.cells) ? row.cells : [];
        cells += list.length;
        if (list.length > TABLE_LIMIT || cells > TABLE_CELLS) return true;
        let width = 0;
        for (const cell of list) {
          // Any number past the limit, whole or not (1e300, say).
          if (['colspan', 'rowspan'].some(name => typeof prop(cell, name) === 'number' && prop(cell, name) > TABLE_LIMIT)) return true;
          // A span the core refuses for what it is (0, negative, fractional) counts as one column here.
          width += span(cell, 'colspan') > 1 ? span(cell, 'colspan') : 1;
        }
        if (width > TABLE_LIMIT) return true;
      }
    }
    if (largeTable(block?.children)) return true;
  }
  return false;
}
/** Whether a page written only as Markdown holds such a table: in an `atlas-block` fence, where a table
 *  standard Markdown cannot carry goes (krnl-docs blocknote.rs), or as a pipe table. A pipe table is
 *  measured by its delimiter row and the rows that follow it. A fence that does not parse is left to the core. */
function largeMarkdownTable(markdown) {
  const lines = typeof markdown === 'string' ? markdown.split('\n') : [], blocks = [];
  // A pipe table's delimiter row: cells of dashes, with optional colons, between pipes. Split, not one
  // regular expression over the line, so a long line costs one pass.
  const delimiterCells = line => {
    if (!line.includes('-') || !line.includes('|')) return 0;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
    return cells.every(cell => /^:?-+:?$/.test(cell.trim())) ? cells.length : 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)(`{3,})atlas-block\s*$/.exec(lines[i]);
    if (open) {
      const [, pad, fence] = open, body = [];
      for (i++; i < lines.length && lines[i] !== pad + fence; i++) body.push(lines[i].startsWith(pad) ? lines[i].slice(pad.length) : lines[i]);
      try { blocks.push(JSON.parse(body.join('\n'))); } catch { /* the core names a broken fence itself */ }
      continue;
    }
    const columns = i > 0 && lines[i - 1].includes('|') ? delimiterCells(lines[i]) : 0;
    if (columns) {
      let rows = 1;
      while (i + 1 < lines.length && lines[i + 1].trim() !== '' && lines[i + 1].includes('|')) { i++; rows++; }
      if (columns > TABLE_LIMIT || rows > TABLE_LIMIT || columns * rows > TABLE_CELLS) return true;
    }
  }
  return largeTable(blocks);
}

export async function restoreArchive(archive, call, options = {}) {
  const documents = validateArchive(archive);
  const refs = references(documents);
  // The core refuses such a page, so check every page before the first is written, and on a dry run.
  const large = documents.find(d => d.blocks ? largeTable(d.blocks) : largeMarkdownTable(d.markdown));
  if (large) throw new Error(`"${large.title || 'Untitled'}" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so nothing was restored. Split the table into smaller ones where the archive came from, export again and restore the new archive`);
  if (options.dryRun) return { documents: documents.length, attachments: archive.files?.length || 0, coverage: archive.coverage || { attachments: 'references' } };
  if (refs.size && !archive.coverage?.managedAttachmentsComplete) throw new Error('Archive is missing attachment bytes. Export --include-files before restoring documents with attachments');
  const storageMap = {};
  if (archive.files?.length && !options.upload) throw new Error('Attachment restore requires the authenticated upload service');
  const pending = new Map(documents.map(d => [idOf(d), d])), restored = new Map();
  const placement = { ...(options.project ? { project: options.project } : {}), ...(options.folder ? { folder: options.folder } : {}) };
  const mode = options.mode || 'copy';
  while (pending.size) {
    let progress = false;
    for (const [id, document] of pending) {
      const parent = parentOf(document);
      if (parent && !restored.has(parent)) continue;
      const mappedParent = parent ? restored.get(parent).documentId : undefined;
      const result = await call('knowledge_restore', {
        document: { ...restoreDocument(document), ...(mappedParent ? { parentId: mappedParent } : {}) },
        phase: 'content', mode, ...placement, storageMap,
        ...(mode === 'update' ? { expectedRevision: document.revision, baseVersion: document.baseVersion } : {}),
      });
      if (!result?.documentId || !Number.isInteger(result.revision) || !Number.isInteger(result.baseVersion)) throw new Error('Restore response missing documentId/revision/baseVersion; stopped');
      restored.set(id, result); pending.delete(id); progress = true;
      options.progress?.({ phase: 'content', originalId: id, ...result });
    }
    if (!progress) throw new Error('Archive relationships could not be resolved');
  }
  const idMap = Object.fromEntries([...restored].map(([oldId, result]) => [oldId, result.documentId]));
  // Uploads require an editable destination document. Create the pages before
  // binding recovered binaries, then rewrite all references in the second phase.
  for (const file of archive.files || []) {
    const docId = idMap[refs.get(file.storageId).docId];
    const result = await options.upload(fileBytes(file), file, { docId });
    if (!result?.storageId || typeof result.url !== 'string') throw new Error('Attachment upload response missing storageId/url; stopped');
    storageMap[file.storageId] = { storageId: result.storageId, url: result.url };
    options.progress?.({ phase: 'attachment', originalId: file.storageId, storageId: result.storageId, docId });
  }
  // All IDs now exist, so forward links and supersededBy can be resolved as well.
  for (const document of documents) {
    const id = idOf(document), baseline = restored.get(id);
    const result = await call('knowledge_restore', {
      document: restoreDocument(document), phase: 'links', mode, ...placement, idMap, storageMap,
      expectedRevision: baseline.revision, baseVersion: baseline.baseVersion,
    });
    if (result?.documentId !== baseline.documentId) throw new Error('Relationship restore returned a different document ID; stopped');
    options.progress?.({ phase: 'links', originalId: id, ...result });
  }
  return { documents: documents.length, attachments: Object.keys(storageMap).length, idMap, storageMap, coverage: archive.coverage || { attachments: 'references' } };
}

export async function uploadAttachment(cfg, bytes, file, { docId }, request = fetch) {
  const headers = { authorization: `Bearer ${cfg.key}`, 'x-atlas-agent': cfg.agent || 'knowledge-cli' };
  const json = async (url, init) => {
    const response = await request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(120000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) throw new Error(data.error?.message || (typeof data.error === 'string' ? data.error : `Attachment upload failed: HTTP ${response.status}`));
    return data;
  };
  const started = await json(`${cfg.url}/api/attachments/start`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ docId, name: file.name || 'recovered-attachment', contentType: file.contentType || 'application/octet-stream', size: bytes.length, sha256: sha256(bytes) }) });
  if (typeof started.uploadId !== 'string' || typeof started.uploadKey !== 'string' || !Number.isInteger(started.chunkBytes) || started.chunkBytes < 1 || started.chunkBytes > MAX) throw new Error('Invalid attachment upload session');
  const url = `${cfg.url}/api/attachments/${encodeURIComponent(started.uploadId)}`;
  const uploadHeaders = { ...headers, 'x-atlas-upload-key': started.uploadKey, 'content-type': 'application/octet-stream' };
  for (let offset = 0, index = 0; offset < bytes.length; offset += started.chunkBytes, index++) {
    await json(`${url}/chunk/${index}`, { method: 'PUT', headers: uploadHeaders, body: bytes.subarray(offset, offset + started.chunkBytes) });
  }
  return json(`${url}/finish`, { method: 'POST', headers: { ...headers, 'x-atlas-upload-key': started.uploadKey } });
}

const HELP = 'atlas-knowledge import --file FILE | --allow-dir DIR [--dry-run] [--source-id ID] [--source-url URL] [--project NAME] [--folder PATH]\natlas-knowledge watch --allow-dir DIR [--interval 60]\natlas-knowledge export --out ARCHIVE [--project NAME] [--include-files]\natlas-knowledge verify|restore --file ARCHIVE [--dry-run] [--mode copy|update] [--project NAME] [--folder PATH]';
export function parseArgs(argv) {
  const args = [...argv], command = args.shift() || 'help', options = {};
  const booleans = new Set(['dry-run', 'include-files', 'help']);
  const values = new Set(['file', 'allow-dir', 'source-id', 'source-url', 'state', 'project', 'folder', 'out', 'interval', 'mode']);
  while (args.length) {
    const flag = args.shift();
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument: ${flag}`);
    const name = flag.slice(2);
    if (own(options, name)) throw new Error(`Duplicate option: ${flag}`);
    if (booleans.has(name)) options[name] = true;
    else if (values.has(name)) { const value = args.shift(); if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`); options[name] = value; }
    else throw new Error(`Unknown option: ${flag}`);
  }
  return { command, options };
}
function readJson(file, missing = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return missing; throw new Error(`Cannot read ${file}: ${error.message}`); }
}
function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}
export async function main(argv = process.argv.slice(2)) {
  const { command, options: o } = parseArgs(argv);
  if (command === 'help' || o.help) { console.log(HELP); return; }
  if (!['export', 'restore', 'verify', 'import', 'watch'].includes(command)) throw new Error(`Unknown command: ${command}`);
  if (command === 'verify' || (command === 'restore' && o['dry-run'])) {
    if (!o.file) throw new Error(`${command} requires --file ARCHIVE`);
    const archive = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    console.log(JSON.stringify(await restoreArchive(archive, undefined, { dryRun: true }))); return;
  }
  const configFile = process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json');
  const config = readJson(configFile);
  const cfg = { url: (process.env.ATLAS_URL || config.url || '').replace(/\/+$/, ''), key: process.env.ATLAS_KEY || config.key, agent: config.agent || 'knowledge-cli' };
  const call = createAgentCall(cfg);
  if (command === 'export') {
    if (!o.out) throw new Error('export requires --out FILE');
    const archive = await exportArchive(call, { project: o.project, includeFiles: o['include-files'], source: { url: cfg.url, ...(o.project ? { project: o.project } : {}) }, download: async url => {
      const response = await fetch(serverUrl(url, cfg.url), { signal: AbortSignal.timeout(120000), redirect: 'error' });
      if (!response.ok) throw new Error(`Attachment download failed: HTTP ${response.status}`);
      return response.arrayBuffer();
    } });
    fs.writeFileSync(o.out, JSON.stringify(archive, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(`Exported ${archive.count} documents; attachment coverage: ${archive.coverage.attachments}`); return;
  }
  if (command === 'restore' || command === 'verify') {
    if (!o.file) throw new Error(`${command} requires --file ARCHIVE`);
    const archive = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    if (o.mode && !['copy', 'update'].includes(o.mode)) throw new Error('--mode must be copy or update');
    const result = await restoreArchive(archive, call, { dryRun: command === 'verify' || o['dry-run'], mode: o.mode, project: o.project, folder: o.folder, upload: (...args) => uploadAttachment(cfg, ...args), progress: progress => console.log(JSON.stringify({ restored: progress })) });
    console.log(JSON.stringify(result)); return;
  }
  if (!!o.file === !!o['allow-dir']) throw new Error('Choose exactly one explicit --file or --allow-dir');
  if (command === 'watch' && !o['allow-dir']) throw new Error('watch requires an explicit --allow-dir');
  if (o['source-id'] && o['allow-dir']) throw new Error('--source-id is only valid for a single file');
  if (o['source-url'] && o['allow-dir']) throw new Error('--source-url is only valid for a single file');
  const seconds = Number(o.interval || 60);
  if (!Number.isFinite(seconds) || seconds < 5) throw new Error('Interval must be >=5 seconds');
  const stateFile = o.state || path.join(os.homedir(), '.atlas', 'knowledge-import-state.json');
  const stateAll = readJson(stateFile, { format: 'atlas-import-state', version: 1, destinations: {} });
  if (stateAll.format !== 'atlas-import-state' || stateAll.version !== 1 || !stateAll.destinations || Array.isArray(stateAll.destinations)) throw new Error('Unsupported import state; retain it and choose a new --state FILE');
  const namespace = stateNamespace(cfg), state = stateAll.destinations[namespace] ||= {};
  const root = o['allow-dir'] ? allowedDirectory(o['allow-dir']) : undefined;
  do {
    const previews = await importFiles(root ? filesIn(root) : [o.file], call, state, { allowDir: root, dryRun: o['dry-run'], sourceId: o['source-id'], sourceUrl: o['source-url'], project: o.project, folder: o.folder, save: () => saveJson(stateFile, stateAll) });
    console.log(JSON.stringify({ dryRun: !!o['dry-run'], documents: previews }));
    if (command !== 'watch') break;
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  } while (true);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
