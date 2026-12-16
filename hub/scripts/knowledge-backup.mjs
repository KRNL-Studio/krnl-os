#!/usr/bin/env node
// Operator-run Atlas schema backup. Credentials stay in environment variables.
// Never restores into the supplied database: verification creates its own local DB.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

// Backups are written only below this folder. ATLAS_BACKUP_DIR names another, outside the checkout.
const BACKUP_DIR = path.resolve(process.env.ATLAS_BACKUP_DIR || path.join(os.homedir(), 'krnl-backups'));
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const identifier = text => `"${text.replace(/"/g, '""')}"`;
const beneath = (root, file) => { const relative = path.relative(root, file); return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); };
function parse(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (['--verify', '--allow-test-output'].includes(arg)) out[arg.slice(2)] = true;
    else if (['--out', '--schema', '--client-container'].includes(arg)) {
      const value = argv[++index]; if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      out[arg.slice(2)] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return out;
}
// The folder's real path, as the output's is compared after resolving links (macOS's /tmp is /private/tmp).
const realOrSelf = dir => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir);
function safePath(file, localTest) {
  const absolute = path.resolve(file), base = realOrSelf(localTest ? '/tmp' : BACKUP_DIR);
  let ancestor = path.dirname(absolute);
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const predicted = path.join(fs.realpathSync(ancestor), path.relative(ancestor, absolute));
  if (!beneath(base, predicted)) throw new Error(`Backups must be below ${base}`);
  fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
  if (!beneath(base, path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)))) throw new Error('Backup path escaped its allowed directory');
  if (fs.existsSync(absolute) || fs.existsSync(`${absolute}.json`)) throw new Error('Backup output or manifest already exists; choose a new filename');
  return absolute;
}
function containerUrl(raw, container) {
  if (!container) return raw;
  const parsed = new URL(raw);
  // `docker exec` reaches a local postgres through its own loopback, not the host port.
  if (LOCAL.has(parsed.hostname)) { parsed.hostname = '127.0.0.1'; parsed.port = '5432'; }
  return parsed.href;
}
async function client(binary, args, url, { container, input, output } = {}) {
  const parsed = new URL(containerUrl(url, container));
  const database = decodeURIComponent(parsed.pathname.slice(1)) || 'postgres';
  const command = container ? 'docker' : binary;
  const connectionEnv = { PGDATABASE: database, PGHOST: parsed.hostname.replace(/^\[|\]$/g, ''), PGPORT: parsed.port || '5432', PGUSER: decodeURIComponent(parsed.username), PGPASSWORD: decodeURIComponent(parsed.password), PGSSLMODE: parsed.searchParams.get('sslmode') || 'prefer', PGCONNECT_TIMEOUT: '30' };
  const clientArgs = [...args, ...(binary === 'pg_restore' ? ['--dbname', database] : [])];
  const actualArgs = container ? ['exec', ...(input ? ['-i'] : []), ...Object.keys(connectionEnv).flatMap(key => ['-e', key]), container, binary, ...clientArgs] : clientArgs;
  const env = { ...process.env, ...connectionEnv };
  const outFd = output ? fs.openSync(output, 'wx', 0o600) : 'ignore';
  const child = spawn(command, actualArgs, { env, stdio: [input ? 'pipe' : 'ignore', outFd, 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-16000); });
  let stream;
  if (input) { stream = fs.createReadStream(input); stream.on('error', () => child.kill()); child.stdin.on('error', () => {}); stream.pipe(child.stdin); }
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`${binary} failed (${code}): ${stderr.replaceAll(url, '[database]').replaceAll(connectionEnv.PGPASSWORD || '\0', '[credential]')}`)));
    });
    if (stderr.trim()) throw new Error(`${binary} reported warnings; inspect the database before trusting this backup`);
  } finally { stream?.destroy(); if (typeof outFd === 'number') fs.closeSync(outFd); }
}
async function fingerprint(sql, schema) {
  // JSON rendering and ordering must be independent of the provider's locale
  // and the disposable server's session defaults.
  await sql.unsafe("set timezone = 'UTC'");
  await sql.unsafe("set datestyle = 'ISO, YMD'");
  await sql.unsafe('set extra_float_digits = 3');
  await sql.unsafe("set bytea_output = 'hex'");
  const rows = await sql.unsafe('select table_name from information_schema.tables where table_schema = $1 and table_type = $2 order by table_name collate "C"', [schema, 'BASE TABLE']);
  if (!rows.some(row => row.table_name === 'documents') || !rows.some(row => row.table_name === 'files')) throw new Error(`Schema ${schema} is missing Atlas documents/files tables`);
  const tables = [];
  for (const { table_name: table } of rows) {
    const digest = crypto.createHash('sha256'); let count = 0;
    // Deterministic row JSON includes bytea in its full hex representation. The
    // cursor bounds memory even when file storage is larger than the JS heap.
    for await (const batch of sql.unsafe(`select to_jsonb(t)::text as row from ${identifier(schema)}.${identifier(table)} t order by to_jsonb(t)::text collate "C"`).cursor(100)) {
      for (const { row } of batch) { digest.update(row); digest.update('\n'); count++; }
    }
    tables.push({ table, count, sha256: digest.digest('hex') });
  }
  return tables;
}
async function fileHash(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
export async function backup({ out, schema = 'atlas', sourceUrl, verifyUrl, container, allowTestOutput = false }) {
  if (!sourceUrl) throw new Error('Set ATLAS_DATABASE_URL; do not put a connection string in command arguments');
  if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error('Schema must be a simple lower-case SQL identifier');
  if (allowTestOutput && !LOCAL.has(new URL(sourceUrl).hostname)) throw new Error('Test output is only allowed for a local source database');
  if (verifyUrl && !LOCAL.has(new URL(verifyUrl).hostname)) throw new Error('Verification target must be a local disposable Postgres');
  const file = safePath(out, allowTestOutput);
  const source = postgres(sourceUrl, { max: 1, prepare: false, onnotice: () => {} });
  let inventory, snapshot, sourceVersion;
  try {
    // pg_dump and the manifest share one repeatable-read snapshot, so a live
    // write cannot make the verification fingerprint describe different data.
    await source.begin('isolation level repeatable read read only', async tx => {
      [{ snapshot }] = await tx.unsafe('select pg_export_snapshot() as snapshot');
      [{ server_version: sourceVersion }] = await tx.unsafe('show server_version');
      await client('pg_dump', ['--format=custom', `--schema=${schema}`, `--snapshot=${snapshot}`, '--no-acl'], sourceUrl, { container, output: file });
      inventory = await fingerprint(tx, schema);
    });
  } catch (error) {
    fs.rmSync(file, { force: true }); throw error;
  } finally { await source.end(); }
  const manifest = { format: 'atlas-postgres-backup', version: 1, createdAt: new Date().toISOString(), schema, sourceVersion, archive: path.basename(file), bytes: fs.statSync(file).size, sha256: await fileHash(file), tables: inventory, coverage: 'Atlas schema documents, private history, revisions, relationships, and file bytes; external service configuration, roles, secrets, and realtime provisioning are separate' };
  fs.writeFileSync(`${file}.json`, JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  if (verifyUrl) {
    const admin = postgres(verifyUrl, { max: 1, prepare: false, onnotice: () => {} });
    const name = `atlas_recovery_${crypto.randomBytes(12).toString('hex')}`;
    const targetUrl = new URL(verifyUrl); targetUrl.pathname = `/${name}`;
    let created = false, target;
    try {
      await admin.unsafe(`create database ${identifier(name)} template template0`); created = true;
      await client('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--single-transaction'], targetUrl.href, { container, input: file });
      target = postgres(targetUrl.href, { max: 1, prepare: false, onnotice: () => {} });
      const restored = await fingerprint(target, schema);
      if (JSON.stringify(restored) !== JSON.stringify(inventory)) throw new Error('Recovery verification mismatch: table rows or binary bytes differ');
      manifest.verification = { checkedAt: new Date().toISOString(), target: 'new local disposable database', tables: restored, result: 'passed' };
      fs.writeFileSync(`${file}.json`, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    } finally {
      await target?.end();
      // This exact generated DB is the only object the script can drop.
      if (created) await admin.unsafe(`drop database ${identifier(name)}`);
      await admin.end();
    }
  }
  return { archive: file, manifest: `${file}.json`, sha256: manifest.sha256, tables: inventory.map(({ table, count }) => ({ table, count })), verified: !!manifest.verification };
}
async function main() {
  const o = parse(process.argv.slice(2));
  if (!o.out) throw new Error(`Usage: knowledge-backup.mjs --out ${path.join(BACKUP_DIR, 'atlas', 'backup.dump')} [--schema atlas] [--verify] [--client-container NAME]`);
  const sourceUrl = process.env.ATLAS_DATABASE_URL;
  const verifyUrl = o.verify ? process.env.ATLAS_BACKUP_VERIFY_DATABASE_URL : undefined;
  if (o.verify && !verifyUrl) throw new Error('--verify requires ATLAS_BACKUP_VERIFY_DATABASE_URL pointing to a local disposable server');
  console.log(JSON.stringify(await backup({ out: o.out, schema: o.schema, sourceUrl, verifyUrl, container: o['client-container'], allowTestOutput: o['allow-test-output'] })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
