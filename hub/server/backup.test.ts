import { randomBytes, type KeyObject } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Challenge, CheckpointReceipt, CheckpointRef, ControlReceipt, Manifest } from './backup-protocol';
import { BackupClient, hashJson, hex, keyFromSeed, makeCheckpoint, newKey, openCheckpoint, ownerFromEntropy, publicKey, verifySigned } from './backup.test-client';
import { ddl } from './engine/sql';
import { startFakeR2, type FakeR2 } from './fake-r2';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `t_backup_${hex(8)}`;
const receiptSeed = randomBytes(32);
const signer = keyFromSeed(receiptSeed);
let sql: postgres.Sql;
let bucket: FakeR2;
let handle: typeof import('./handler').handle;

beforeAll(async () => {
  if (!['localhost', '127.0.0.1'].includes(new URL(DB).hostname)) throw new Error('Backup tests require local Postgres');
  sql = postgres(DB, { max: 4, onnotice: () => {}, prepare: false });
  await sql.unsafe(ddl(SCHEMA));
  bucket = await startFakeR2('atlas-backup-test');
  const env = {
    ATLAS_DATABASE_URL: DB, ATLAS_SCHEMA: SCHEMA, ATLAS_TOPIC_SECRET: 'backup-test-topic',
    ATLAS_REALTIME: 'off', CRON_SECRET: 'backup-test-cron',
    KRNL_BACKUP_RECEIPT_SEED: receiptSeed.toString('hex'),
    KRNL_BACKUP_R2_BUCKET: bucket.bucket, KRNL_BACKUP_R2_ENDPOINT: bucket.endpoint,
    KRNL_BACKUP_R2_ACCESS_KEY_ID: bucket.credentials.accessKeyId,
    KRNL_BACKUP_R2_SECRET_ACCESS_KEY: bucket.credentials.secretAccessKey,
    R2_BUCKET: undefined, R2_ACCOUNT_ID: undefined, R2_ENDPOINT: undefined, R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  handle = (await import('./handler')).handle;
}, 30_000);

afterAll(async () => {
  try {
    if (sql) await dropSchema(sql, SCHEMA);
  } finally {
    vi.unstubAllEnvs();
    await Promise.all([sql?.end(), bucket?.close()]);
  }
});

async function ok<T>(response: Response | Promise<Response>): Promise<T> {
  const res = await response;
  const body = await res.json() as T;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return body;
}

async function denied(response: Response | Promise<Response>, status: number, error: string) {
  const res = await response;
  const body = await res.json() as unknown;
  expect(res.status, JSON.stringify(body)).toBe(status);
  expect(body).toEqual({ error, message: expect.any(String) });
}

async function activate(client = new BackupClient(handle)) {
  const entropy = randomBytes(32);
  const owner = ownerFromEntropy(entropy);
  const authority = newKey();
  const workspace = hex();
  const activation = client.signed('activate', {
    workspace, ownerKey: publicKey(owner), authorityKey: publicKey(authority), receiptKey: publicKey(signer),
    predecessor: hex(), successor: hex(),
  }, owner, authority);
  const { receipt: head } = await ok<{ receipt: ControlReceipt }>(client.post('activate', activation));
  expect(head).toMatchObject({ workspace, backupId: client.backupId, kind: 'activate', generation: 1, authorityKey: publicKey(authority), checkpoint: null });
  expect(verifySigned('control receipt', head, signer)).toBe(true);
  return { client, head, activation, authority, owner, entropy, workspace };
}

type Fixture = Awaited<ReturnType<typeof activate>>;
type Staged = ReturnType<typeof makeCheckpoint>;
type Status = { receipt: ControlReceipt; checkpoints: { manifest: Manifest; receipt: CheckpointReceipt }[] };
type Reserved = { reservationId: string; expiresAt: number; receipt: ControlReceipt; checkpoint: CheckpointRef | null };

const successor = (head: ControlReceipt) => ({ predecessor: head.successor, successor: hex(), generation: head.generation + 1 });
const handoff = (head: ControlReceipt, key: KeyObject) => ({ ...successor(head), nextAuthorityKey: publicKey(key) });
const checkpoint = (fixture: Fixture, base: CheckpointRef | null = null, content = ['private manifest', 'private chunk']) =>
  makeCheckpoint(fixture.client, fixture.workspace, fixture.head, base, fixture.entropy, content);

const startEnvelope = ({ client, authority }: Fixture, upload: Staged) => client.signed(
  'upload/start', { base: upload.base, manifest: upload.manifest }, authority, undefined, upload.manifest.uploadId,
);
const start = (fixture: Fixture, upload: Staged) => fixture.client.post('upload/start', startEnvelope(fixture, upload));
const part = ({ client, authority }: Fixture, upload: Staged, index: number) => client.put(upload.manifest.uploadId, index, upload.chunks[index], authority);
const commitEnvelope = ({ client, authority }: Fixture, upload: Staged) => client.signed(
  'checkpoint/commit', { uploadId: upload.manifest.uploadId, digest: upload.reference.digest }, authority,
);
const commit = (fixture: Fixture, upload: Staged) => fixture.client.post('checkpoint/commit', commitEnvelope(fixture, upload));
const status = (fixture: Fixture) => ok<Status>(fixture.client.call('status', { reservationId: null }, fixture.authority));
const download = (client: BackupClient, ref: CheckpointRef, key: KeyObject, index: number, reservationId: string | null = null) =>
  client.call('download', { reservationId, checkpoint: ref, index }, key);
const objectKey = ({ client }: Fixture, upload: Staged, index: number) => `v1/${client.backupId}/${upload.manifest.uploadId}/${index}`;

async function stage(fixture: Fixture, upload: Staged) {
  const { uploadId, digest } = await ok<{ uploadId: string; digest: string }>(start(fixture, upload));
  expect(uploadId).toBe(upload.manifest.uploadId);
  expect(digest).toBe(upload.reference.digest);
  for (const index of upload.chunks.keys()) await ok(part(fixture, upload, index));
}

async function complete(fixture: Fixture, upload = checkpoint(fixture)) {
  await stage(fixture, upload);
  const { receipt } = await ok<{ receipt: CheckpointReceipt }>(commit(fixture, upload));
  expect(receipt.checkpoint).toEqual(upload.reference);
  expect(receipt.predecessor).toEqual(upload.base);
  expect(verifySigned('checkpoint receipt', receipt, signer)).toBe(true);
  return upload;
}

async function challenge(client: BackupClient) {
  const requestId = hex(16);
  const { challenge } = await ok<{ challenge: Challenge }>(client.post('recovery/challenge', { requestId }));
  expect(client.verifyChallenge(requestId, challenge, signer)).toBe(true);
  return { requestId, challenge };
}

function reserveEnvelope(fixture: Fixture, fresh: KeyObject, token: Awaited<ReturnType<typeof challenge>>, owner = fixture.owner) {
  return fixture.client.signed('recovery/reserve', { challenge: token.challenge, nextAuthorityKey: publicKey(fresh) }, owner, fresh, token.requestId);
}

async function reserve(fixture: Fixture, fresh: KeyObject) {
  const token = await challenge(fixture.client);
  const request = reserveEnvelope(fixture, fresh, token);
  const result = await ok<Reserved>(fixture.client.post('recovery/reserve', request));
  expect(hashJson([fixture.workspace, result.receipt.generation, result.receipt.successor, result.checkpoint])).toBe(token.challenge.stateHash);
  expect(verifySigned('control receipt', result.receipt, signer)).toBe(true);
  return { ...result, request };
}

const cron = () => handle(new Request('https://atlas.test/api/jobs', { headers: { authorization: 'Bearer backup-test-cron' } }));

test('control witnesses serialize a CAS race and reject a visited successor hash', async () => {
  const f = await activate();
  const a = handoff(f.head, f.authority);
  const b = handoff(f.head, f.authority);
  const replies = await Promise.all([a, b].map((data) => f.client.call('control/commit', data, f.authority)));
  expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
  const { receipt } = await ok<{ receipt: ControlReceipt }>(replies.find(({ status }) => status === 200)!);
  expect(verifySigned('control receipt', receipt, signer)).toBe(true);
  expect(verifySigned('control receipt', { ...receipt, predecessor: hex() }, signer)).toBe(false);
  const { receipts } = await ok<{ receipts: ControlReceipt[] }>(f.client.call('receipts', { reservationId: null, afterGeneration: 0 }, f.authority));
  expect(receipts).toEqual([f.head, receipt]);
  await denied(f.client.call('control/commit', { ...handoff(receipt, f.authority), successor: f.head.successor }, f.authority), 409, 'stale_state');
  await denied(f.client.call('control/commit', { ...handoff(receipt, f.authority), successor: f.head.predecessor }, f.authority), 409, 'stale_state');
});

test('a checkpoint race publishes one exact manifest and keeps only the latest two complete generations', async () => {
  const f = await activate();
  const a = checkpoint(f);
  const b = checkpoint(f);
  await Promise.all([stage(f, a), stage(f, b)]);
  const replies = await Promise.all([commit(f, a), commit(f, b)]);
  expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
  const [winner] = (await status(f)).checkpoints;
  const second = await complete(f, checkpoint(f, winner.receipt.checkpoint));
  const third = await complete(f, checkpoint(f, second.reference));
  const latest = (await status(f)).checkpoints.map((entry) => entry.receipt.checkpoint);
  expect(latest).toEqual([third.reference, second.reference]);
  await denied(download(f.client, winner.receipt.checkpoint, f.authority, 0), 404, 'not_found');
  expect((await cron()).status).toBe(200);
  expect(bucket.objects.has(`v1/${f.client.backupId}/${winner.manifest.uploadId}/0`)).toBe(false);
});

test('multipart can resume after a lost acknowledgement, and interrupted orphan parts expire', async () => {
  const f = await activate();
  const partial = checkpoint(f);
  const started = await ok<{ expiresAt: number }>(start(f, partial));
  await ok(part(f, partial, 1));
  await denied(commit(f, partial), 409, 'upload_incomplete');
  const key = objectKey(f, partial, 0);
  // The bucket kept the conditional write while the request rolled back before recording it.
  bucket.objects.set(key, { body: partial.chunks[0], contentType: 'application/octet-stream', metadata: {} });
  const writes = bucket.requests.PUT;
  const requestId = hex(16);
  await ok(f.client.put(partial.manifest.uploadId, 0, partial.chunks[0], f.authority, requestId));
  await ok(f.client.put(partial.manifest.uploadId, 0, partial.chunks[0], f.authority, requestId));
  expect(bucket.requests.PUT).toBe(writes + 1);
  await ok(commit(f, partial));

  const orphan = checkpoint(f, partial.reference);
  const pending = await ok<{ expiresAt: number }>(start(f, orphan));
  await ok(part(f, orphan, 0));
  expect(pending.expiresAt).toBeGreaterThanOrEqual(started.expiresAt);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(pending.expiresAt);
    await denied(part(f, orphan, 1), 410, 'expired');
    vi.setSystemTime(pending.expiresAt + 61_000);
    expect((await cron()).status).toBe(200);
    expect(bucket.objects.has(objectKey(f, orphan, 0))).toBe(false);
    expect((await status(f)).checkpoints[0].receipt.checkpoint).toEqual(partial.reference);
  } finally {
    vi.useRealTimers();
  }
});

test('immutable parts reject replacement on PUT, commit, and download even with forged object metadata', async () => {
  const f = await activate();
  const upload = checkpoint(f);
  await ok(start(f, upload));
  const key = objectKey(f, upload, 0);
  const good = upload.chunks[0];
  const bad = Buffer.from(good);
  bad[0] ^= 1;
  await denied(f.client.put(upload.manifest.uploadId, 0, bad, f.authority), 409, 'object_mismatch');
  const corrupt = { body: bad, contentType: 'application/octet-stream', metadata: { sha256: upload.manifest.parts[0].sha256 } };
  bucket.objects.set(key, corrupt);
  await denied(part(f, upload, 0), 409, 'object_mismatch');
  expect(bucket.objects.get(key)).toBe(corrupt);
  bucket.objects.delete(key);
  await ok(part(f, upload, 0));
  await ok(part(f, upload, 1));
  const original = bucket.objects.get(key)!;
  bucket.objects.set(key, corrupt);
  await denied(commit(f, upload), 409, 'object_mismatch');
  expect((await status(f)).checkpoints).toEqual([]);
  bucket.objects.set(key, original);
  await ok(commit(f, upload));
  bucket.objects.set(key, corrupt);
  await denied(download(f.client, upload.reference, f.authority, 0), 409, 'object_mismatch');
});

test('concurrent reservations enforce the pending quota and the wire rejects oversized requests', async () => {
  const f = await activate();
  const writes = bucket.requests.PUT;
  const replies = await Promise.all([checkpoint(f), checkpoint(f), checkpoint(f)].map((upload) => start(f, upload)));
  expect(replies.map(({ status }) => status).sort()).toEqual([200, 200, 429]);
  await denied(replies.find(({ status }) => status === 429)!, 429, 'quota_exceeded');
  expect(bucket.requests.PUT).toBe(writes);
  const big = checkpoint(f);
  big.manifest.parts[0].size = 2 * 1024 ** 2 + 1;
  await denied(start(f, big), 413, 'too_large');
  await denied(f.client.post('upload/start', { padding: 'x'.repeat(65_536) }), 413, 'too_large');
});

test('the global byte ceiling counts deletion-pending reservations before any object is written', async () => {
  const f = await activate();
  const syntheticId = hex(16);
  await sql`insert into ${sql(SCHEMA)}.backup_uploads
    (backup_id, id, phase, generation, expires_at, bytes, part_count)
    values (${f.client.backupId}, ${syntheticId}, 'retired', 0, 0, ${128 * 1024 ** 3}, 1)`;
  try {
    const other = await activate();
    await denied(start(other, checkpoint(other)), 429, 'quota_exceeded');
  } finally {
    await sql`delete from ${sql(SCHEMA)}.backup_uploads where backup_id = ${f.client.backupId} and id = ${syntheticId}`;
  }
});

test('stale locator and challenge are refused, and a checkpoint behind the control head is read-only', async () => {
  const f = await activate();
  const missing = new BackupClient(handle);
  await denied(missing.post('recovery/challenge', { requestId: hex(16) }), 404, 'not_found');
  const stale = await challenge(f.client);
  const upload = await complete(f);
  const fresh = newKey();
  await denied(f.client.post('recovery/reserve', reserveEnvelope(f, fresh, stale)), 409, 'stale_state');
  const { receipt } = await ok<{ receipt: ControlReceipt }>(f.client.call('control/commit', handoff(f.head, f.authority), f.authority));
  const lease = await reserve(f, fresh);
  expect(lease.receipt).toEqual(receipt);
  expect(lease.checkpoint).toEqual(upload.reference);
  const res = await download(f.client, upload.reference, fresh, 0, lease.reservationId);
  expect(res.status).toBe(200);
  await denied(f.client.call('recovery/finalize', { ...successor(receipt), reservationId: lease.reservationId, checkpoint: upload.reference }, f.owner),
    409, 'recovery_incomplete');
  const staleUpload = checkpoint(f, upload.reference);
  await denied(start(f, staleUpload), 409, 'stale_state');
  expect((await status(f)).receipt).toEqual(receipt);
});

test('lost checkpoint and handoff responses return their original receipts with durable request IDs', async () => {
  const f = await activate();
  const upload = checkpoint(f);
  await stage(f, upload);
  const write = commitEnvelope(f, upload);
  const committed = await ok(f.client.post('checkpoint/commit', write));
  const next = newKey();
  const data = handoff(f.head, next);
  const move = f.client.signed('control/commit', data, f.authority, next);
  const moved = await ok<{ receipt: ControlReceipt }>(f.client.post('control/commit', move));
  await denied(f.client.call('status', { reservationId: null }, f.authority), 401, 'invalid_signature');
  expect(await ok(f.client.post('checkpoint/commit', write))).toEqual(committed);
  expect(await ok(f.client.post('control/commit', move))).toEqual(moved);
  const altered = f.client.signed('control/commit', { ...data, successor: hex() }, f.authority, next, move.requestId);
  await denied(f.client.post('control/commit', altered), 409, 'request_conflict');
  expect((await status({ ...f, authority: next })).receipt).toEqual(moved.receipt);
});

test('accountless recovery proves the owner and fresh device, decrypts ciphertext and rotates authority', async () => {
  const f = await activate();
  const upload = await complete(f);
  const kit = new BackupClient(handle, f.client.locator);
  const token = await challenge(kit);
  const fresh = newKey();
  await denied(kit.post('recovery/reserve', reserveEnvelope(f, fresh, token, newKey())), 401, 'invalid_signature');
  const lease = await reserve({ ...f, client: kit }, fresh);
  expect(await ok(kit.post('recovery/reserve', lease.request))).toMatchObject({ reservationId: lease.reservationId });
  const status = await ok<Status>(kit.call('status', { reservationId: lease.reservationId }, fresh));
  expect(status.checkpoints[0].manifest).toEqual(upload.manifest);
  await denied(download(kit, upload.reference, newKey(), 0, lease.reservationId), 401, 'invalid_signature');
  const chunks = await Promise.all(upload.chunks.map(async (_, index) => {
    const res = await download(kit, upload.reference, fresh, index, lease.reservationId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    return Buffer.from(await res.arrayBuffer());
  }));
  expect(openCheckpoint(kit, f.workspace, upload.manifest, chunks, f.entropy)).toEqual(['private manifest', 'private chunk']);
  expect(() => openCheckpoint(kit, f.workspace, upload.manifest, chunks, randomBytes(32))).toThrow();
  const finalize = kit.signed('recovery/finalize', {
    ...successor(f.head), reservationId: lease.reservationId, checkpoint: upload.reference,
  }, ownerFromEntropy(f.entropy));
  const { receipt } = await ok<{ receipt: ControlReceipt }>(kit.post('recovery/finalize', finalize));
  expect(receipt).toMatchObject({ kind: 'recover', predecessor: f.head.successor, generation: 2, checkpoint: upload.reference, authorityKey: publicKey(fresh) });
  expect(verifySigned('control receipt', receipt, signer)).toBe(true);
  expect(await ok(kit.post('recovery/finalize', finalize))).toEqual({ receipt });
  await denied(f.client.call('control/commit', handoff(receipt, f.authority), f.authority), 401, 'invalid_signature');
  const next = { ...f, authority: fresh, head: receipt };
  const replacement = await complete(next, checkpoint(next, upload.reference));
  expect((await ok<Status>(kit.call('status', { reservationId: null }, fresh))).checkpoints
    .map((entry) => entry.receipt.checkpoint)).toEqual([replacement.reference, upload.reference]);
});

test('two restores contend, and a live handoff invalidates a recovery without admitting a second successor', async () => {
  const f = await activate();
  const upload = await complete(f);
  const restoring = [newKey(), newKey()];
  const candidates = await Promise.all(restoring.map(async (key) => reserveEnvelope(f, key, await challenge(f.client))));
  const attempts = await Promise.all(candidates.map((request) => f.client.post('recovery/reserve', request)));
  expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
  const lease = await ok<Reserved>(attempts.find(({ status }) => status === 200)!);
  const next = newKey();
  const finalize = { ...successor(f.head), reservationId: lease.reservationId, checkpoint: upload.reference };
  const [recover, move] = await Promise.all([
    f.client.call('recovery/finalize', finalize, f.owner),
    f.client.call('control/commit', handoff(f.head, next), f.authority, next),
  ]);
  expect([recover, move].filter(({ status }) => status === 200)).toHaveLength(1);
  const { receipt } = await ok<{ receipt: ControlReceipt }>(recover.status === 200 ? recover : move);
  if (recover.status === 200) await denied(move, 401, 'invalid_signature');
  else await denied(recover, 409, 'stale_state');
  const current = [...restoring, next].find((key) => publicKey(key) === receipt.authorityKey)!;
  const { receipts } = await ok<{ receipts: ControlReceipt[] }>(f.client.call('receipts', { reservationId: null, afterGeneration: 0 }, current));
  expect(receipts).toEqual([f.head, receipt]);
});

test('a newer checkpoint invalidates a lease even when the control head is unchanged', async () => {
  const f = await activate();
  const first = await complete(f);
  const fresh = newKey();
  const lease = await reserve(f, fresh);
  const second = await complete(f, checkpoint(f, first.reference));
  await denied(download(f.client, first.reference, fresh, 0, lease.reservationId), 409, 'stale_state');
  await denied(f.client.call('recovery/finalize', { ...successor(f.head), reservationId: lease.reservationId, checkpoint: first.reference }, f.owner), 409, 'stale_state');
  expect((await reserve(f, newKey())).checkpoint).toEqual(second.reference);
});

test('expired challenge and reservation cannot finalize recovery', async () => {
  const f = await activate();
  const upload = await complete(f);
  const token = await challenge(f.client);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(token.challenge.expiresAt);
    await denied(f.client.post('recovery/reserve', reserveEnvelope(f, newKey(), token)), 410, 'expired');
    const fresh = newKey();
    const lease = await reserve(f, fresh);
    vi.setSystemTime(lease.expiresAt);
    await denied(download(f.client, upload.reference, fresh, 0, lease.reservationId), 410, 'expired');
    await denied(f.client.call('recovery/finalize', { ...successor(f.head), reservationId: lease.reservationId, checkpoint: upload.reference }, f.owner), 410, 'expired');
  } finally {
    vi.useRealTimers();
  }
});

test('disable is terminal, scrubs active metadata and retries private deletion after an outage', async () => {
  const f = await activate();
  const first = await complete(f);
  const pending = checkpoint(f, first.reference);
  await ok(start(f, pending));
  await ok(part(f, pending, 0));
  const fresh = newKey();
  const lease = await reserve(f, fresh);
  const disable = f.client.signed('disable', successor(f.head), f.owner);
  const result = await ok<{ receipt: ControlReceipt }>(f.client.post('disable', disable));
  expect(result.receipt).toMatchObject({ kind: 'disable', authorityKey: null, checkpoint: null });
  expect(verifySigned('control receipt', result.receipt, signer)).toBe(true);
  expect(await ok(f.client.post('disable', disable))).toEqual(result);
  await denied(f.client.post('activate', f.activation), 410, 'disabled');
  await denied(f.client.post('recovery/reserve', lease.request), 410, 'disabled');
  await denied(f.client.post('recovery/challenge', { requestId: hex(16) }), 410, 'disabled');
  await denied(download(f.client, first.reference, fresh, 0, lease.reservationId), 410, 'disabled');
  await denied(part(f, pending, 0), 410, 'disabled');
  const id = f.client.backupId;
  const [row] = await sql`select state, owner_key, workspace, terminal from ${sql(SCHEMA)}.backup_registry where id = ${id}`;
  expect(row).toEqual({ state: null, owner_key: null, workspace: null, terminal: { fingerprint: expect.any(String), receipt: result.receipt } });
  expect(await sql`select id from ${sql(SCHEMA)}.backup_uploads where backup_id = ${id} and manifest is not null`).toHaveLength(0);
  expect(await sql`select request_id from ${sql(SCHEMA)}.backup_requests where backup_id = ${id}`).toHaveLength(0);
  expect(await sql`select generation from ${sql(SCHEMA)}.backup_controls where backup_id = ${id}`).toHaveLength(0);

  bucket.failNext('DELETE');
  expect((await cron()).status).toBe(200);
  expect([...bucket.objects.keys()].filter((key) => key.startsWith(`v1/${id}/`)).length).toBeGreaterThan(0);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 360_000);
    expect((await cron()).status).toBe(200);
    expect([...bucket.objects.keys()].filter((key) => key.startsWith(`v1/${id}/`))).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('storage outage leaves both pointers intact and retry completes the same requests', async () => {
  const f = await activate();
  const upload = checkpoint(f);
  await ok(start(f, upload));
  bucket.failNext('PUT');
  await denied(part(f, upload, 0), 503, 'unavailable');
  await denied(commit(f, upload), 409, 'upload_incomplete');
  await ok(part(f, upload, 0));
  await ok(part(f, upload, 1));
  const publish = commitEnvelope(f, upload);
  bucket.failNext('GET');
  await denied(f.client.post('checkpoint/commit', publish), 503, 'unavailable');
  expect((await status(f)).checkpoints).toEqual([]);
  await ok(f.client.post('checkpoint/commit', publish));
  const lease = await reserve(f, newKey());
  const finalize = f.client.signed('recovery/finalize', { ...successor(f.head), reservationId: lease.reservationId, checkpoint: upload.reference }, f.owner);
  bucket.failNext('GET');
  await denied(f.client.post('recovery/finalize', finalize), 503, 'unavailable');
  expect((await status(f)).receipt).toEqual(f.head);
  await ok(f.client.post('recovery/finalize', finalize));
});

test('backup registry tables are private and routes reject a bucket shared with normal files', async () => {
  const privateTables = await sql`select relname, relrowsecurity from pg_class
    where relnamespace = ${SCHEMA}::regnamespace and relkind = 'r' and relname like 'backup_%' order by relname`;
  expect(privateTables).toEqual(['backup_controls', 'backup_registry', 'backup_requests', 'backup_uploads']
    .map((relname) => ({ relname, relrowsecurity: true })));
  const f = await activate();
  const other = new BackupClient(handle);
  const duplicate = other.signed('activate', f.activation.data, f.owner, f.authority);
  await denied(other.post('activate', duplicate), 409, 'already_active');
  const method = await handle(new Request(f.client.path('status')));
  expect(method.headers.get('allow')).toBe('POST');
  await denied(method, 405, 'method_not_allowed');
  await denied(f.client.post('not-an-operation', {}), 404, 'not_found');
  await denied(handle(new Request(f.client.path('status'), { method: 'POST', body: '{}' })), 415, 'unsupported_media_type');
  const noCookie = await handle(new Request(`https://atlas.test/api/handler?__path=backup/v1/${f.client.locator}/status`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(f.client.signed('status', { reservationId: null }, f.authority)),
  }));
  await ok(noCookie);
  vi.stubEnv('R2_BUCKET', bucket.bucket);
  try {
    await denied(f.client.call('status', { reservationId: null }, f.authority), 503, 'unavailable');
    expect((await handle(new Request('https://atlas.test/api/config'))).status).toBe(200);
  } finally {
    vi.stubEnv('R2_BUCKET', undefined);
  }
});
