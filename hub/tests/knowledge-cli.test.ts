// @vitest-environment node
import { test, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error portable node CLI
import { prepare, importFiles, makeArchive, validateArchive, exportArchive, restoreArchive, uploadAttachment, filesIn, allowedDirectory, stateNamespace, parseArgs, sha256, createAgentCall, main, serverUrl } from '../public/agent/atlas-knowledge.mjs';
// @ts-expect-error portable node CLI
import { clean, TEXT_MAX } from '../public/agent/atlas-history.mjs';

test('relative links a hosted core answers are made absolute against its address', () => {
  expect(serverUrl('/api/storage/abc?storageId=s&token=t', 'https://ws.example.com')).toBe('https://ws.example.com/api/storage/abc?storageId=s&token=t');
  expect(serverUrl('/api/storage/upload?sig=x', 'http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000/api/storage/upload?sig=x');
  // A link that names its origin (--public-origin) is kept as it is.
  expect(serverUrl('https://files.example.com/api/storage/a', 'https://ws.example.com')).toBe('https://files.example.com/api/storage/a');
  expect(() => serverUrl('', 'https://ws.example.com')).toThrow(/no link/);
  expect(() => serverUrl('/api/storage/a', '')).toThrow(/No server address/);
});

test('long history is retained; oversized messages fail instead of truncating', () => {
  const text = 'ordinary words and spaces\n'.repeat(1000);
  expect(clean(text).text).toBe(text.trim());
  expect(() => clean('word '.repeat(TEXT_MAX))).toThrow(/exceeds/);
  const unicode = '☕ '.repeat(Math.floor(TEXT_MAX / 4));
  expect(clean(unicode).text).toBe(unicode.trim());
  expect(() => clean(unicode + '☕ ')).toThrow(/UTF-8/);
});

test('explicit source import redacts secrets and maintains conflict baseline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-knowledge-'));
  try {
    const file = path.join(dir, 'note.md'); fs.writeFileSync(file, '# Notes\nAPI_KEY=supersecretvalue123\n');
    const calls: any[] = []; const state: any = {};
    const call = async (action: string, args: any) => { calls.push({ action, args }); return { documentId: 'd1', revision: 7, baseVersion: 3 }; };
    const preview = await importFiles([file], call, state, { dryRun: true });
    expect(preview[0].redacted).toBeGreaterThan(0); expect(calls).toHaveLength(0);
    await importFiles([file], call, state);
    expect(calls[0].args.markdown).not.toContain('supersecretvalue123');
    expect(calls[0].args).not.toHaveProperty('redacted');
    expect(calls[0].args).not.toHaveProperty('format');
    await importFiles([file], call, state); expect(calls).toHaveLength(1);
    fs.appendFileSync(file, 'changed'); await importFiles([file], call, state);
    expect(calls[1].args).toMatchObject({ expectedRevision: 7, baseVersion: 3 });
    fs.symlinkSync(file, path.join(dir, 'linked.md')); expect(filesIn(dir)).toEqual([file]);
    expect(prepare(file).sourceUrl).toMatch(/^file:/);
    const prior = JSON.stringify(state);
    fs.appendFileSync(file, 'again');
    await expect(importFiles([file], async () => { throw new Error('conflict'); }, state)).rejects.toThrow('conflict');
    expect(JSON.stringify(state)).toBe(prior);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('paginated archive retains rich records and detects corruption/incomplete recovery', async () => {
  const parent = { id: 'p', title: 'Parent', blocks: [{ type: 'heading', content: 'Exact' }], metadata: { labels: ['x'] } };
  const child = { id: 'c', title: 'Child', parentId: 'p', attachments: [{ storageId: 's' }] };
  const cursors: any[] = [];
  const archive = await exportArchive(async (_: string, args: any) => { cursors.push(args.cursor); return args.cursor ? { documents: [child], isDone: true } : { documents: [parent], nextCursor: 'next', isDone: false }; });
  expect(cursors).toEqual([undefined, 'next']); expect(validateArchive(archive)).toEqual([parent, child]);
  archive.records[0].document.title = 'tampered'; expect(() => validateArchive(archive)).toThrow(/checksum/);
  expect(() => validateArchive(makeArchive([child]))).toThrow(/Missing parent/);
  await expect(exportArchive(async () => ({ documents: [], nextCursor: 'same', isDone: false }))).rejects.toThrow(/cursor/);
});

test('export retries rate-limited pages at the same cursor across many read windows without duplicate records', async () => {
  const documents = Array.from({ length: 7 }, (_, i) => ({ id: `d${i}`, attachments: [] }));
  const attempts = new Map<number, number>(), cursors: (string | undefined)[] = [];
  const wait = vi.fn(async () => {}), onRetry = vi.fn();
  const call = createAgentCall({ url: 'https://atlas.test', key: 'test-key', agent: 'exporter' }, {
    wait, onRetry,
    request: async (_url: string, init: RequestInit) => {
      const { action, args } = JSON.parse(init.body as string);
      expect(action).toBe('knowledge_export');
      cursors.push(args.cursor);
      const page = args.cursor ? Number(args.cursor.slice(6)) : 0;
      attempts.set(page, (attempts.get(page) || 0) + 1);
      if (page > 0 && attempts.get(page) === 1) return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), { status: 429, headers: { 'Retry-After': '2' } });
      return new Response(JSON.stringify({ result: { documents: [documents[page]], isDone: page === documents.length - 1, nextCursor: `cursor${page + 1}` } }));
    },
  });
  const archive = await exportArchive(call);
  expect(validateArchive(archive)).toEqual(documents);
  expect(cursors).toEqual([undefined, ...Array.from({ length: 6 }, (_, i) => [`cursor${i + 1}`, `cursor${i + 1}`]).flat()]);
  expect(wait.mock.calls).toEqual(Array.from({ length: 6 }, () => [2000]));
  expect(onRetry).toHaveBeenCalledTimes(6);
});

test('attachment lookup honors Retry-After HTTP dates before obtaining a fresh download URL', async () => {
  const now = Date.UTC(2026, 9, 7, 12, 0, 0), wait = vi.fn(async () => {});
  const bytes = Buffer.from('binary proof');
  const doc = { id: 'd', attachments: [{ storageId: 's' }] };
  const requests: any[] = [], downloads: string[] = [];
  const call = createAgentCall({ url: 'https://atlas.test', key: 'test-key' }, {
    wait, now: () => now, onRetry: () => {},
    request: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string); requests.push(body);
      if (body.action === 'knowledge_export') return new Response(JSON.stringify({ result: { documents: [doc], isDone: true } }));
      if (requests.length === 2) return new Response('', { status: 429, headers: { 'Retry-After': new Date(now + 3000).toUTCString() } });
      return new Response(JSON.stringify({ result: { storageId: 's', url: 'https://atlas.test/fresh-download', size: bytes.length } }));
    },
  });
  const archive = await exportArchive(call, { includeFiles: true, download: async (url: string) => { downloads.push(url); return bytes; } });
  expect(wait.mock.calls).toEqual([[3000]]);
  expect(requests.slice(1)).toEqual(Array(2).fill({ action: 'file_read', args: { storageId: 's', docId: 'd' } }));
  expect(downloads).toEqual(['https://atlas.test/fresh-download']);
  expect(Buffer.from(archive.files[0].data, 'base64')).toEqual(bytes);
});

test('read retries are finite, invalid headers back off, and longer server waits fail without early retries', async () => {
  const request = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': 'invalid' } }));
  const wait = vi.fn(async () => {});
  const call = createAgentCall({ url: 'https://atlas.test', key: 'test-key' }, { request, wait, onRetry: () => {} });
  await expect(call('knowledge_export', {})).rejects.toThrow(/persisted after 5 retries/);
  expect(request).toHaveBeenCalledTimes(6);
  expect(wait.mock.calls).toEqual([[1000], [2000], [4000], [8000], [16000]]);

  request.mockClear(); wait.mockClear();
  request.mockImplementation(async () => new Response('', { status: 429, headers: { 'Retry-After': '61' } }));
  await expect(call('file_read', { storageId: 's' })).rejects.toThrow(/longer than 60 seconds/);
  expect(request).toHaveBeenCalledTimes(1); expect(wait).not.toHaveBeenCalled();
});

test('writes, unknown actions, and permission failures never retry', async () => {
  const request = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Slow down' } }), { status: 429, headers: { 'Retry-After': '1' } }));
  const wait = vi.fn(async () => {});
  const call = createAgentCall({ url: 'https://atlas.test', key: 'test-key' }, { request, wait, onRetry: () => {} });
  for (const action of ['knowledge_import', 'knowledge_restore', 'future_action']) await expect(call(action, {})).rejects.toThrow('Slow down');
  expect(request).toHaveBeenCalledTimes(3); expect(wait).not.toHaveBeenCalled();
  request.mockImplementation(async () => new Response(JSON.stringify({ error: { message: 'Permission revoked' } }), { status: 403 }));
  await expect(call('knowledge_export', {})).rejects.toThrow('Permission revoked');
  expect(request).toHaveBeenCalledTimes(4); expect(wait).not.toHaveBeenCalled();
});

test('an export exhausted by rate limiting never creates a partial archive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-rate-export-'));
  const output = path.join(dir, 'archive.json'), cursors: (string | undefined)[] = [];
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('ATLAS_CONFIG', path.join(dir, 'missing-config.json'));
  vi.stubEnv('ATLAS_URL', 'https://atlas.test'); vi.stubEnv('ATLAS_KEY', 'test-key');
  vi.useFakeTimers();
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { args } = JSON.parse(init?.body as string); cursors.push(args.cursor);
    return args.cursor
      ? new Response('', { status: 429, headers: { 'Retry-After': '1' } })
      : new Response(JSON.stringify({ result: { documents: [{ id: 'd', attachments: [] }], nextCursor: 'next', isDone: false } }));
  });
  try {
    const failed = expect(main(['export', '--out', output])).rejects.toThrow(/persisted after 5 retries/);
    await vi.runAllTimersAsync(); await failed;
    expect(cursors).toEqual([undefined, ...Array(6).fill('next')]);
    expect(fs.existsSync(output)).toBe(false);
    expect(errors).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers(); vi.unstubAllEnvs(); network.mockRestore(); errors.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UTF-8 decoding accepts a real replacement character but refuses malformed bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-encoding-'));
  const file = path.join(dir, 'note.txt');
  try {
    fs.writeFileSync(file, 'A literal � character belongs in this note.');
    expect(prepare(file).markdown).toContain('�');
    fs.writeFileSync(file, Buffer.from([0xc3, 0x28]));
    expect(() => prepare(file)).toThrow(/UTF-8/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('scoped discovery skips links and hidden files, and a changed link cannot escape the allowlist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-allow-'));
  const allowed = path.join(dir, 'documents'); fs.mkdirSync(allowed);
  try {
    const note = path.join(allowed, 'note.md'); fs.writeFileSync(note, 'Public notes');
    fs.writeFileSync(path.join(dir, 'outside.md'), 'Outside notes');
    fs.writeFileSync(path.join(allowed, '.private.md'), 'Hidden notes');
    fs.symlinkSync(path.join(dir, 'outside.md'), path.join(allowed, 'link.md'));
    expect(filesIn(allowed)).toEqual([note]);
    expect(() => prepare(path.join(dir, 'outside.md'), { allowDir: allowed })).toThrow(/escaped/);
    expect(() => prepare(path.join(allowed, 'link.md'))).toThrow(/Symlink/);
    expect(() => allowedDirectory(os.homedir())).toThrow(/scoped/);
    expect(() => allowedDirectory(path.dirname(os.homedir()))).toThrow(/scoped/);
    expect(allowedDirectory(allowed)).toBe(fs.realpathSync(allowed));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('state is isolated by paired destination and rejects incomplete acknowledgment without saving', async () => {
  expect(stateNamespace({ url: 'https://atlas.test/', key: 'first' })).toBe(stateNamespace({ url: 'https://atlas.test', key: 'first' }));
  expect(stateNamespace({ url: 'https://atlas.test', key: 'first' })).not.toBe(stateNamespace({ url: 'https://atlas.test', key: 'second' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-state-'));
  try {
    const file = path.join(dir, 'a.md'); fs.writeFileSync(file, 'One source');
    const state: any = {}; const saved: unknown[] = [];
    await expect(importFiles([file], async () => ({ documentId: 'd', revision: 1 }), state, { save: (s: unknown) => saved.push(s) })).rejects.toThrow(/baseVersion/);
    expect(state).toEqual({}); expect(saved).toEqual([]);
    await expect(importFiles([file], async () => { throw new Error('forbidden: document edit denied'); }, state)).rejects.toThrow(/forbidden/);
    expect(state).toEqual({});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('scope and zero revision baselines are passed without lossy truthiness checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-scope-'));
  try {
    const file = path.join(dir, 'a.md'); fs.writeFileSync(file, 'Updated source');
    const state = { stable: { sourceHash: 'old', revision: 0, baseVersion: 0 } };
    const calls: any[] = [];
    await importFiles([file], async (_: string, args: any) => { calls.push(args); return { documentId: 'd', revision: 1, baseVersion: 1 }; }, state, { sourceId: 'stable', project: 'Research', folder: 'Sources' });
    expect(calls[0]).toMatchObject({ expectedRevision: 0, baseVersion: 0, project: 'Research', folder: 'Sources' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('export includes and verifies actual attachment bytes and fails visibly on denied downloads', async () => {
  const bytes = Buffer.from([0, 255, 1, 128]);
  const doc = { _id: 'd', blocks: [{ type: 'file', props: { url: '/api/storage/original' } }], attachments: [{ storageId: 's', name: 'proof.bin', size: 4, url: '/api/storage/original' }] };
  const calls: any[] = [];
  const call = async (action: string, args: any) => {
    calls.push({ action, args });
    return action === 'knowledge_export' ? { documents: [doc], isDone: true } : { storageId: 's', url: 'https://atlas.test/signed', contentType: 'application/octet-stream', size: 4 };
  };
  const archive = await exportArchive(call, { includeFiles: true, download: async () => bytes });
  expect(archive.coverage).toMatchObject({ attachments: 'complete', missingAttachments: [] });
  expect(Buffer.from(archive.files[0].data, 'base64')).toEqual(bytes);
  expect(calls[1]).toEqual({ action: 'file_read', args: { storageId: 's', docId: 'd' } });
  const damaged = JSON.parse(JSON.stringify(archive));
  damaged.files[0].data = Buffer.from([0, 1, 2, 3]).toString('base64');
  damaged.checksum = sha256(JSON.stringify({ records: damaged.records, files: damaged.files, coverage: damaged.coverage }));
  expect(() => validateArchive(damaged)).toThrow(/Attachment checksum/);
  await expect(exportArchive(call, { includeFiles: true, download: async () => { throw new Error('HTTP 403'); } })).rejects.toThrow(/403/);
});

test('archive coverage preserves foreign media when a legacy attachment records a local path', () => {
  const path = '/api/storage/original';
  const external = ['//archive.invalid', '/\\archive.invalid', '///archive.invalid', 'https://archive.invalid'].map(host => host + path);
  const doc = {
    _id: 'd',
    blocks: [path, ...external].map(url => ({ type: 'file', props: { url } })),
    attachments: [{ storageId: 's', url: path }],
  };
  const bytes = Buffer.from('stored bytes');
  const files = [{ storageId: 's', data: bytes.toString('base64'), size: bytes.length, checksum: sha256(bytes) }];
  const archive = makeArchive([doc], { files });
  expect(archive.coverage).toMatchObject({
    attachments: 'references', managedAttachmentsComplete: true,
    externalMediaReferences: external.map(url => ({ docId: 'd', kind: 'file', url })),
  });
  expect(validateArchive(archive)).toEqual([doc]);
  const legacyCoverage = { ...archive.coverage, attachments: 'complete', externalMediaReferences: [] };
  const payload = { records: archive.records, files, coverage: legacyCoverage };
  expect(validateArchive({ ...archive, ...payload, checksum: sha256(JSON.stringify(payload)) })).toEqual([doc]);
});

test('copy restoration uploads bytes and remaps parents before resolving forward links in a second phase', async () => {
  const parent = { _id: 'parent', title: 'Parent', revision: 99, baseVersion: 12, links: [{ id: 'child' }], attachments: [] };
  const child = { _id: 'child', parentId: 'parent', sourceId: 'file:original', sourceHash: 'hash', sourceUrl: 'https://source.test/page', revision: 8, baseVersion: 2, attachments: [{ storageId: 'old-file' }] };
  const bytes = Buffer.from('actual binary bytes\0');
  const archive = makeArchive([child, parent], { files: [{ storageId: 'old-file', data: bytes.toString('base64'), size: bytes.length, checksum: sha256(bytes) }] });
  const calls: any[] = []; const uploads: any[] = [];
  const call = async (_: string, args: any) => {
    calls.push(args);
    return { documentId: `new-${args.document._id}`, revision: 1, baseVersion: 0 };
  };
  const result = await restoreArchive(archive, call, { project: 'Recovered', upload: async (body: Buffer) => { uploads.push(body); return { storageId: 'new-file', url: '/api/storage/new-file' }; } });
  expect(uploads).toEqual([bytes]);
  expect(calls.map(c => [c.phase, c.document._id])).toEqual([['content', 'parent'], ['content', 'child'], ['links', 'child'], ['links', 'parent']]);
  expect(calls[0]).not.toHaveProperty('expectedRevision');
  expect(calls[1].document).toMatchObject({ parentId: 'new-parent', sourceId: child.sourceId, sourceHash: child.sourceHash, sourceUrl: child.sourceUrl });
  expect(calls[2]).toMatchObject({ idMap: { parent: 'new-parent', child: 'new-child' }, storageMap: { 'old-file': { storageId: 'new-file', url: '/api/storage/new-file' } }, expectedRevision: 1, baseVersion: 0 });
  expect(result.idMap).toEqual({ parent: 'new-parent', child: 'new-child' });
});

test('restore preflight refuses a table larger than the core lays out before any page is written', async () => {
  const message = (title: string) => `"${title}" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so nothing was restored`;
  const cells = (colspan: number) => [1, 2].map(() => ({ type: 'tableCell', content: [], props: { colspan } }));
  const table = (colspan: number) => [{ id: 't', type: 'table', content: { type: 'tableContent', rows: [{ cells: ['first'] }, { cells: cells(colspan) }] } }];
  // As the editor makes a table: every row as wide, with a width for each column.
  const even = (rows: number, columns: number) => [{ id: 'e', type: 'table', content: { type: 'tableContent', columnWidths: Array(columns).fill(null), rows: Array.from({ length: rows }, () => ({ cells: Array(columns).fill('x') })) } }];
  const fine = { _id: 'fine', title: 'Fine', blocks: table(500) };
  const calls: unknown[] = []; const call = async (_: string, args: any) => { calls.push(args); return { documentId: `new-${args.document._id}`, revision: 1, baseVersion: 0 }; };
  const refused = async (page: Record<string, unknown>, options = {}) => {
    await expect(restoreArchive(makeArchive([fine, page]), call, options)).rejects.toThrow(message(page.title as string));
    expect(calls).toEqual([]);
  };
  // Wide by its spans, nested under another block.
  await refused({ _id: 'wide', title: 'Wide sheet', parentId: 'fine', blocks: [{ id: 'p', type: 'paragraph', content: [], children: table(600) }] });
  // Wide, tall or large as the editor makes a table.
  await refused({ _id: 'even', title: 'Even sheet', blocks: even(2, 1001) });
  await refused({ _id: 'tall', title: 'Tall sheet', blocks: even(1001, 1) });
  await refused({ _id: 'large', title: 'Large sheet', blocks: even(101, 100) });
  // A single span past the limit, which the core also refuses.
  await refused({ _id: 'single', title: 'Single', blocks: [{ id: 't', type: 'table', content: { type: 'tableContent', rows: [{ cells: [{ type: 'tableCell', content: [], props: { colspan: 1001 } }] }] } }] });
  // A page kept only as Markdown carries such a table in an atlas-block fence, indented under a list item here,
  // or as a pipe table.
  const fenced = (colspan: number) => `- Item\n\n  \`\`\`\`atlas-block\n  ${JSON.stringify(table(colspan)[0])}\n  \`\`\`\`\n`;
  const pipe = (rows: number, columns: number) => ['|' + ' a |'.repeat(columns), '|' + ' --- |'.repeat(columns), ...Array(rows - 1).fill('|' + ' x |'.repeat(columns))].join('\n');
  await refused({ _id: 'md', title: 'Markdown sheet', markdown: fenced(600) });
  await refused({ _id: 'pipe', title: 'Pipe sheet', markdown: `Intro\n\n${pipe(2, 1001)}\n` });
  await refused({ _id: 'pipes', title: 'Tall pipe sheet', markdown: pipe(1001, 2) });
  // Any span number past the limit, whole or not.
  await refused({ _id: 'huge', title: 'Huge span', blocks: [{ id: 't', type: 'table', content: { type: 'tableContent', rows: [{ cells: [{ type: 'tableCell', content: [], props: { colspan: 1e300 } }] }] } }] });
  // A dry run checks it too, with no server.
  await refused({ _id: 'even', title: 'Even sheet', blocks: even(2, 1001) }, { dryRun: true });
  // A thousand columns, spans counted, 1,000 rows and 10,000 cells all pass.
  await restoreArchive(makeArchive([fine, { _id: 'narrow', title: 'Narrow', markdown: fenced(500) }, { _id: 'edge', title: 'Edge', blocks: even(10, 1000) },
    { _id: 'long', title: 'Long', blocks: even(1000, 10) }, { _id: 'pipe', title: 'Pipe', markdown: pipe(10, 1000) }]), call);
  expect(calls.length).toBe(10);
  // A long line that is nearly a delimiter row is no table, and is read in one pass.
  const odd = await restoreArchive(makeArchive([{ _id: 'odd', title: 'Odd', markdown: `| a |\n|${'-'.repeat(200000)}${' '.repeat(200000)}x` }]), call, { dryRun: true });
  expect(odd.documents).toBe(1);
});

test('restore preflight refuses missing bytes and corruption before any mutation; dry run needs no server', async () => {
  const archive = makeArchive([{ id: 'd', attachments: [{ storageId: 'lost' }] }]);
  const calls: unknown[] = []; const call = async (...args: unknown[]) => { calls.push(args); return {}; };
  expect(await restoreArchive(archive, call, { dryRun: true })).toMatchObject({ documents: 1, attachments: 0 });
  await expect(restoreArchive(archive, call)).rejects.toThrow(/missing attachment bytes/);
  expect(calls).toEqual([]);
  archive.records[0].document.title = 'Corrupt';
  await expect(restoreArchive(archive, call, { allowMissingFiles: true })).rejects.toThrow(/checksum/);
  expect(calls).toEqual([]);
});

test('restore stops after permission or baseline conflicts and does not attempt descendants', async () => {
  const archive = makeArchive([{ id: 'c', parentId: 'p', attachments: [] }, { id: 'p', revision: 3, baseVersion: 2, attachments: [] }]);
  const calls: any[] = [];
  await expect(restoreArchive(archive, async (_: string, a: any) => { calls.push(a); throw new Error('conflict'); }, { mode: 'update' })).rejects.toThrow(/conflict/);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ expectedRevision: 3, baseVersion: 2, document: { id: 'p' } });
});

test('argument parser rejects missing, duplicate, and misspelled options', () => {
  expect(() => parseArgs(['import', '--state'])).toThrow(/requires a value/);
  expect(() => parseArgs(['import', '--file', '--dry-run'])).toThrow(/requires a value/);
  expect(() => parseArgs(['import', '--file', 'x', '--file', 'y'])).toThrow(/Duplicate/);
  expect(() => parseArgs(['watch', '--allow-home', '/'])).toThrow(/Unknown/);
  expect(parseArgs(['import', '--file', 'x', '--dry-run'])).toEqual({ command: 'import', options: { file: 'x', 'dry-run': true } });
});

test('authenticated attachment transport sends ordered exact binary chunks and stops on revocation', async () => {
  const bytes = Buffer.from([0, 255, 1, 128, 5]); const requests: any[] = [];
  const request = async (url: string, init: any) => {
    requests.push({ url, init });
    return new Response(JSON.stringify(url.endsWith('/start') ? { uploadId: 'upload-id', uploadKey: 'upload-token', chunkBytes: 3 } : url.endsWith('/finish') ? { storageId: 'new', url: 'https://atlas.test/api/storage/new' } : {}));
  };
  const result = await uploadAttachment({ url: 'https://atlas.test', key: 'device-token', agent: 'reader' }, bytes, { name: 'exact.bin', contentType: 'application/octet-stream' }, { docId: 'doc' }, request);
  expect(result.storageId).toBe('new');
  expect(JSON.parse(requests[0].init.body)).toEqual({ docId: 'doc', name: 'exact.bin', contentType: 'application/octet-stream', size: 5, sha256: sha256(bytes) });
  expect(requests.map(r => r.url.split('/').slice(-2).join('/'))).toEqual(['attachments/start', 'chunk/0', 'chunk/1', 'upload-id/finish']);
  expect(Buffer.concat([requests[1].init.body, requests[2].init.body])).toEqual(bytes);
  expect(requests[1].init.headers).toMatchObject({ authorization: 'Bearer device-token', 'x-atlas-agent': 'reader', 'x-atlas-upload-key': 'upload-token' });
  const denied: string[] = [];
  await expect(uploadAttachment({ url: 'https://atlas.test', key: 'key' }, bytes, {}, { docId: 'doc' }, async (url: string) => {
    denied.push(url);
    return url.endsWith('/start') ? new Response(JSON.stringify({ uploadId: 'u', uploadKey: 't', chunkBytes: 3 })) : new Response(JSON.stringify({ error: 'Permission revoked' }), { status: 403 });
  })).rejects.toThrow(/Permission revoked/);
  expect(denied.some(url => url.endsWith('/finish'))).toBe(false);
});

test('offline verification does not need credentials or even a readable config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-offline-'));
  const oldConfig = process.env.ATLAS_CONFIG;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Network must not be used'); });
  try {
    const file = path.join(dir, 'archive.json');
    fs.writeFileSync(file, JSON.stringify(makeArchive([{ id: 'd', attachments: [] }])));
    process.env.ATLAS_CONFIG = dir;
    await main(['verify', '--file', file]);
    await main(['restore', '--file', file, '--dry-run']);
    expect(network).not.toHaveBeenCalled();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ documents: 1, coverage: { attachments: 'complete' } });
  } finally {
    if (oldConfig === undefined) delete process.env.ATLAS_CONFIG; else process.env.ATLAS_CONFIG = oldConfig;
    log.mockRestore(); network.mockRestore(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('external rich media remains visibly reference-only even when managed binaries are complete', () => {
  const archive = makeArchive([{ id: 'd', attachments: [], blocks: [{ type: 'image', props: { url: 'https://cdn.test/remote.png' }, children: [{ type: 'file', props: { url: 'https://files.test/report.pdf' } }] }] }]);
  expect(archive.coverage).toMatchObject({ managedAttachmentsComplete: true, attachments: 'references', externalMediaReferences: [{ docId: 'd', kind: 'image', url: 'https://cdn.test/remote.png' }, { docId: 'd', kind: 'file', url: 'https://files.test/report.pdf' }] });
  expect(validateArchive(archive)).toHaveLength(1);
});
