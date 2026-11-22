// Generate the exact archive for the receiver search and backlink acceptance case.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { exportWorkspace } from '../export/export.mts';

const out = process.argv[2];
if (!out) throw new Error('Supply the directory for editor.json and editor.jsonl.gz');
const state = JSON.parse(readFileSync(new URL('../../../.verify/state.json', import.meta.url), 'utf8'));
const db = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const loopback = ['127.0.0.1', 'localhost', '[::1]'];
if (state.preview || !/^atlas_verify_[0-9a-f]{8}$/.test(state.schema)
    || !loopback.includes(new URL(state.url).hostname) || !loopback.includes(new URL(db).hostname)) {
  throw new Error('Use this checkout’s loopback verify app and database');
}

async function rpc(kind: string, path: string, args = {}) {
  const response = await fetch(new URL('/api/rpc', state.url), {
    method: 'POST',
    headers: { authorization: 'Bearer dev', 'content-type': 'application/json' },
    body: JSON.stringify({ calls: [{ kind, path, args }] }),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const [result] = (await response.json()).results;
  if (result.status !== 'success') throw new Error(`${path}: ${result.errorMessage}`);
  return result.value;
}

const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Hosted editor move-in fixture' });
const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Editor archive' });
const [source, target] = await Promise.all([
  rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Archive source' }),
  rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Archive target' }),
]);
const { email: ownerEmail } = await rpc('query', 'users:me');
const needle = 'Zelthariol';
const link = `atlas://doc/${target}`;
let version: number | null = null;
for (let attempt = 0; attempt < 60 && !version; attempt++) {
  version = await rpc('query', 'prosemirror:latestVersion', { id: source });
  if (!version) await setTimeout(250);
}
if (!version) throw new Error('Hosted editor seed did not initialize');

const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres');
const sql = postgres(db, { max: 1, connection: { default_transaction_read_only: 'on' } });
const archive = join(out, 'editor.jsonl.gz');
try {
  // Open the exporter connection before submitting the real editor delta. The hosted
  // editor records typing into the docs row two seconds after this mutation.
  await sql`select 1`;
  const insert = JSON.stringify({
    stepType: 'replace', from: 1, to: 1,
    slice: { content: [{
      type: 'blockContainer', attrs: { id: 'hosted-editor-fixture' },
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: `${needle} ` },
        { type: 'text', text: 'Related page', marks: [{ type: 'link', attrs: { href: link } }] },
      ] }],
    }] },
  });
  const result = await rpc('mutation', 'prosemirror:submitSteps', {
    id: source, version, steps: [insert], clientId: 'archive-fixture',
  });
  if (result.status !== 'synced') throw new Error('Hosted editor refused the fixture delta');
  await exportWorkspace(sql, { workspace: workspaceId, out: archive, schema: state.schema, remote: false });
} finally {
  await sql.end();
}

const original = readFileSync(archive);
const rows = gunzipSync(original).toString().trim().split('\n').map((line) => JSON.parse(line));
const sourceRow = rows.find((row) => row.table === 'docs' && row.id === source);
const editor = rows.filter((row) => row.table?.startsWith('prosemirrorSync/') && row.doc.id === source);
const saved = JSON.stringify(sourceRow);
const rendered = JSON.stringify(editor);
if (!sourceRow || saved.includes(needle) || saved.includes(link) || !rendered.includes(needle) || !rendered.includes(link)) {
  throw new Error('The exported word and link must exist only in the source page’s retained editor records');
}
writeFileSync(join(out, 'editor.json'), JSON.stringify({
  workspaceId, projectId, ownerEmail, source, target, needle, link,
  sha256: createHash('sha256').update(original).digest('hex'),
}) + '\n', { flag: 'wx' });
