// Runs only on loopback, using the hosted test fixture's Postgres and fake R2.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import postgres from 'postgres';
import { backupFromEnv, handleBackup } from './server/backup.ts';
import { keyFromSeed, publicKey } from './server/backup.test-client.ts';
import { ddl } from './server/engine/sql.ts';
import { startFakeR2 } from './server/fake-r2.ts';

const database = 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const schema = 't_backup_rust_' + randomBytes(8).toString('hex');
const sql = postgres(database, { max: 4, prepare: false, onnotice: () => {} });
const seed = randomBytes(32);
let bucket;
let server;
let stopped = false;

async function stop() {
  if (stopped) return;
  stopped = true;
  try {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await sql`drop schema if exists ${sql(schema)} cascade`;
  } finally {
    await Promise.all([sql.end(), bucket?.close()]);
  }
}

try {
  await sql.unsafe(ddl(schema));
  bucket = await startFakeR2('atlas-backup-rust-test');
  const service = backupFromEnv(sql, schema, {
    KRNL_BACKUP_RECEIPT_SEED: seed.toString('hex'),
    KRNL_BACKUP_R2_BUCKET: bucket.bucket,
    KRNL_BACKUP_R2_ENDPOINT: bucket.endpoint,
    KRNL_BACKUP_R2_ACCESS_KEY_ID: bucket.credentials.accessKeyId,
    KRNL_BACKUP_R2_SECRET_ACCESS_KEY: bucket.credentials.secretAccessKey,
  });
  server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = new Request('http://127.0.0.1' + req.url, {
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      const result = await handleBackup(request, req.url, () => service);
      const body = Buffer.from(await result.arrayBuffer());
      res.writeHead(result.status, { 'Content-Type': result.headers.get('content-type'), 'Content-Length': body.length });
      res.end(body);
    } catch {
      res.writeHead(500, { 'Content-Length': 0 }).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  console.log(JSON.stringify({ port: server.address().port, receiptKey: publicKey(keyFromSeed(seed)) }));
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await stop();
}
