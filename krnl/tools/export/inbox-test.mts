// In hub, with the local test Postgres running and both Rust binaries built:
// node --import tsx ../krnl/tools/export/inbox-test.mts ../krnl/target/debug
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { api } from '../../../hub/convex/_generated/api';
import { newRoot, pathOf, runInlineMutation, runMutation, runQuery, withEngineConfig } from '../../../hub/server/engine/runtime';
import { ddl } from '../../../hub/server/engine/sql';
import { moduleLoaders } from '../../../hub/server/modules';
import { exportInbox, exportWorkspace } from './export.mts';

const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres') as typeof import('postgres');
const bins = resolve(process.argv[2] ?? '../krnl/target/debug');
const dir = await mkdtemp(join(tmpdir(), 'krnl-inbox-test-'));
const schema = `test_inbox_${randomUUID().replaceAll('-', '')}`;
const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname), 'the fixture needs local Postgres');
const sql = postgres(url, { onnotice: () => {} });
const db = join(dir, 'krnl.db');
const workspaceFile = join(dir, 'workspace.gz');
const inboxFile = join(dir, 'inbox.gz');
const owner = { name: 'Owner', email: 'owner@example.test', tokenIdentifier: 'legacy|owner', issuer: 'legacy', subject: 'owner' };
const token = randomBytes(32).toString('hex');
const env = { ...process.env, KRNL_DB_KEY_HEX: randomBytes(32).toString('hex') };

const command = (binary: string, args: string[]) => execFileSync(join(bins, binary), args, { env, encoding: 'utf8' });
const importInbox = () => JSON.parse(command('krnl-serve', ['inbox', 'import', '--db', db, '--in', inboxFile]));

try {
  await sql.unsafe(ddl(schema));
  const { workspace, legacy } = await withEngineConfig({
    sql, schema, topicSecret: 'fixture', modules: moduleLoaders(), notify: async () => {},
  }, async () => {
    const mutation = (ref: unknown, args: Record<string, unknown>) => runMutation(newRoot(owner), pathOf(ref), args);
    const query = (ref: unknown, args: Record<string, unknown>) => runQuery(newRoot(owner), pathOf(ref), args);
    await mutation(api.users.ensure, {});
    const workspace = await mutation(api.workspaces.create, { name: 'Inbox move fixture' });
    const args = { workspaceId: workspace };
    const { me, channels: [channel] } = await query(api.workspaces.get, args);
    const now = Date.now();
    await runInlineMutation(newRoot(owner), async ({ db }) => {
      const base = { workspaceId: workspace, recipientId: me._id, kind: 'mention', channelId: channel._id };
      for (const [title, state] of [
        ['Unread', {}],
        ['Already read', { readAt: now - 1000 }],
        ['Done', { doneAt: now - 3000, readAt: now - 3000 }],
        ['Snoozed', { snoozedUntil: now + 3_600_000 }],
        ['Returned', { kind: 'question', returnedAt: now - 2000 }],
      ] as const) {
        await db.insert('notifications', { ...base, ...state, title });
      }
    });
    return { workspace, legacy: [
      await query(api.inbox.unreadCount, args),
      await query(api.inbox.list, args),
      await query(api.inbox.list, { ...args, done: true }),
      await query(api.inbox.snoozed, args),
    ] };
  });
  assert.equal(legacy[0], 2);
  for (const [out, exportFile] of [[workspaceFile, exportWorkspace], [inboxFile, exportInbox]] as const) {
    await exportFile(sql, { workspace, schema, out, remote: false });
  }
  command('krnl-import', ['--db', db, '--key-hex', env.KRNL_DB_KEY_HEX, '--as', owner.email, workspaceFile]);
  command('krnl-serve', ['auth', 'rebind-owner', '--db', db, '--to', 'token|fixture']);
  assert.deepEqual(importInbox(), { exported: 5, imported: 5, alreadyPresent: 0, missingRecipient: 0, missingActor: 0, missingTarget: 0 });
  assert.deepEqual(importInbox(), { exported: 5, imported: 0, alreadyPresent: 5, missingRecipient: 0, missingActor: 0, missingTarget: 0 });

  const server = spawn(join(bins, 'krnl-serve'), ['serve', '--db', db, '--listen', '127.0.0.1:0', '--auth-mode', 'token'], {
    env: {
      ...env, KRNL_BLOB_BACKEND: 'sqlite', KRNL_BACKUP_INTERVAL_SECS: '0',
      KRNL_AUTH_TOKENS: JSON.stringify([{ id: 'fixture', token, name: owner.name, email: owner.email }]),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(server, 'exit');
  const lines = createInterface({ input: server.stdout });
  try {
    const ready = await lines[Symbol.asyncIterator]().next();
    assert.ok(!ready.done, 'krnl-serve must start');
    const { url } = JSON.parse(ready.value);
    const args = { workspaceId: workspace };
    const calls = [
      ['inbox:unreadCount', args], ['inbox:list', args], ['inbox:list', { ...args, done: true }], ['inbox:snoozed', args],
    ].map(([path, args]) => ({ kind: 'query', path, args }));
    const r = await fetch(`${url}/api/rpc`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ calls }), signal: AbortSignal.timeout(10_000),
    });
    assert.ok(r.ok);
    const { results } = await r.json();
    assert.deepEqual(results.map((r: { value: unknown }) => r.value), legacy);
    console.log('Legacy and imported badge, sources, timestamps and inbox tabs match.');
  } finally {
    lines.close();
    server.kill('SIGTERM');
    await exited;
  }
} finally {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
  await rm(dir, { recursive: true, force: true });
}
