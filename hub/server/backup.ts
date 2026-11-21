import { randomBytes, type KeyObject } from 'node:crypto';
import type { JSONValue, TransactionSql } from 'postgres';
import { backupBlobsFromEnv, type BackupBlobs, type Db, type R2Env } from './blobs';
import {
  BackupError, CIPHERTEXT, PART_BYTES, backupIdOf, checkSignature, contentType, digest, digestJson,
  envelope, fail, isHash, isOperation, operations, parsePartPath, partEnvelope, publicHex, readBytes, readJson,
  requestIdOnly, signBackup, signingKey, type CheckpointReceipt, type CheckpointRef, type ControlReceipt,
  type Data, type Envelope, type Manifest, type Operation,
} from './backup-protocol';

const DAY = 86_400_000;
const FIVE_MINUTES = 300_000;
const LEASE_MS = 7_200_000;
const DELETE_GRACE = 60_000;
const MUTATION_LIMIT = 20_000;
const LOCATOR_LIMIT = 50_000;
const LOCATOR_BYTES = 512 * 1024 ** 2;
const GLOBAL_BYTES = 128 * 1024 ** 3;
const PENDING_LIMIT = 2;
const IO_BATCH = 8;
const PREFIX = '/api/backup/v1/';

type Tx = TransactionSql<Record<string, never>>;
type Signed = Envelope<unknown>;
type State = {
  receiptKey: string;
  firstPredecessor: string;
  head: ControlReceipt;
  checkpoint: CheckpointRef | null;
  lease: Lease | null;
};
type Lease = {
  id: string;
  expiresAt: number;
  authorityKey: string;
  head: string;
  checkpoint: CheckpointRef | null;
};
type Terminal = { fingerprint: string; receipt: ControlReceipt };
type Active = { id: string; workspace: string; owner_key: string; state: State; terminal: null };
type Registry = Active | { id: string; workspace: null; owner_key: null; state: null; terminal: Terminal };
type Upload = {
  id: string;
  backup_id: string;
  phase: 'pending' | 'complete' | 'retired';
  manifest: Manifest | null;
  base: CheckpointRef | null;
  receipt: CheckpointReceipt | null;
  expires_at: string;
  part_count: number;
  received: number[];
  delete_index: number;
};
type ReadyUpload = Upload & { manifest: Manifest };
type CheckpointEntry = { manifest: Manifest; receipt: CheckpointReceipt };
type Successor = { predecessor: string; successor: string; generation: number };
type Mutation<T> = (tx: Tx, row: Active) => Promise<T>;

const sameRef = (a: CheckpointRef | null, b: CheckpointRef | null) =>
  a?.generation === b?.generation && a?.digest === b?.digest;
const objectKey = (backupId: string, uploadId: string, index: number) => `v1/${backupId}/${uploadId}/${index}`;
const stateHash = ({ workspace, state }: Active) => digestJson([workspace, state.head.generation, state.head.successor, state.checkpoint]);
const fingerprint = (op: Operation, req: Signed) => digestJson([op, req]);
const leaseMatches = (state: State, lease: Lease) => state.head.successor === lease.head && sameRef(state.checkpoint, lease.checkpoint);

function signedBy(locator: string, op: Operation | 'upload/part', req: Signed, key: string, proofKey?: string) {
  const value = [locator, op, req.requestId, req.data];
  checkSignature(key, 'request', value, req.signature);
  if (proofKey) checkSignature(proofKey, 'request', value, req.proof);
  else if (req.proof !== null) fail('invalid_request');
}

export class BackupService {
  private readonly receiptKey: string;
  constructor(private readonly sql: Db, private readonly schema: string, private readonly blobs: BackupBlobs, private readonly signer: KeyObject) {
    this.receiptKey = publicHex(signer);
  }

  private async find(tx: Db | Tx, id: string, write = false): Promise<Registry | undefined> {
    const [row] = await tx<Registry[]>`select * from ${tx(this.schema)}.backup_registry where id = ${id} ${write ? tx`for update` : tx``}`;
    return row;
  }

  private active(row: Registry | undefined): Active {
    if (!row) return fail('not_found');
    if (!row.state) return fail('disabled');
    if (row.state.receiptKey !== this.receiptKey) return fail('unavailable');
    return row;
  }

  private async remember(tx: Tx, id: string, req: Signed, hash: string, result: unknown) {
    await tx`insert into ${tx(this.schema)}.backup_requests (backup_id, request_id, fingerprint, result)
      values (${id}, ${req.requestId}, ${hash}, ${tx.json(result as JSONValue)})`;
  }

  private async replay(tx: Tx, row: Active, req: Signed, hash: string): Promise<{ result: unknown } | null> {
    const [stored] = await tx<{ fingerprint: string; result: unknown }[]>`
      select fingerprint, result from ${tx(this.schema)}.backup_requests
      where backup_id = ${row.id} and request_id = ${req.requestId}`;
    if (!stored) return null;
    if (stored.fingerprint !== hash) return fail('request_conflict');
    return stored;
  }

  private async checkMutationQuota(tx: Tx, id: string) {
    const [used] = await tx<{ count: number }[]>`select count(*)::int as count from ${tx(this.schema)}.backup_requests where backup_id = ${id}`;
    if (used.count >= MUTATION_LIMIT) fail('quota_exceeded');
  }

  private mutate<T>(id: string, op: Operation, req: Signed, run: Mutation<T>) {
    const hash = fingerprint(op, req);
    return this.sql.begin('isolation level read committed read write', async (tx) => {
      const existing = await this.find(tx, id, true);
      if (op === 'disable' && existing?.terminal?.fingerprint === hash) return { receipt: existing.terminal.receipt };
      const row = this.active(existing);
      const old = await this.replay(tx, row, req, hash);
      if (old) return old.result;
      if (op !== 'disable') await this.checkMutationQuota(tx, id);
      const result = await run(tx, row);
      if (op !== 'disable') await this.remember(tx, id, req, hash, result);
      return result;
    });
  }

  // Read and check the immutable objects outside the registry lock. The commit rechecks all
  // state once it holds the lock, so slow storage cannot let a competing publication slip in.
  private async publish<T>(id: string, op: Operation, req: Signed, prepare: Mutation<ReadyUpload>, commit: Mutation<T>) {
    const existing = await this.sql.begin('isolation level read committed read write', async (tx) => {
      const row = this.active(await this.find(tx, id, true));
      const old = await this.replay(tx, row, req, fingerprint(op, req));
      if (old) return { old };
      await this.checkMutationQuota(tx, id);
      return { upload: await prepare(tx, row) };
    });
    if (existing.old) return existing.old.result;
    const upload = existing.upload;
    for (let start = 0; start < upload.manifest.parts.length; start += IO_BATCH) {
      const batch = upload.manifest.parts.slice(start, start + IO_BATCH);
      const verified = await Promise.allSettled(batch.map((_part, offset) => this.getPart(upload, start + offset)));
      for (const part of verified) if (part.status === 'rejected') throw part.reason;
    }
    return this.mutate(id, op, req, commit);
  }

  private async saveState(tx: Tx, row: Active, state: State) {
    await tx`update ${tx(this.schema)}.backup_registry set state = ${tx.json(state)} where id = ${row.id}`;
  }

  private controlReceipt(
    id: string, workspace: string, kind: ControlReceipt['kind'], req: Envelope<Successor>,
    authorityKey: string | null, checkpoint: CheckpointRef | null = null,
  ): ControlReceipt {
    const { predecessor, successor, generation } = req.data;
    const body = { kind, workspace, backupId: id, predecessor, successor, generation, authorityKey, checkpoint, atMs: Date.now(), requestId: req.requestId };
    return { ...body, signature: signBackup(this.signer, 'control receipt', body) };
  }

  private async saveControl(tx: Tx, receipt: ControlReceipt) {
    await tx`insert into ${tx(this.schema)}.backup_controls (backup_id, generation, successor, receipt)
      values (${receipt.backupId}, ${receipt.generation}, ${receipt.successor}, ${tx.json(receipt)})`;
  }

  private async checkSuccessor(tx: Tx, row: Active, data: Successor) {
    const { head, firstPredecessor } = row.state;
    if (data.predecessor !== head.successor || data.generation !== head.generation + 1 || data.successor === firstPredecessor) fail('stale_state');
    const [visited] = await tx`select 1 from ${tx(this.schema)}.backup_controls where backup_id = ${row.id} and successor = ${data.successor}`;
    if (visited) fail('stale_state');
  }

  private authority(locator: string, op: Operation | 'upload/part', req: Signed, row: Active, nextKey?: string) {
    signedBy(locator, op, req, row.state.head.authorityKey!, nextKey === row.state.head.authorityKey ? undefined : nextKey);
    if (nextKey === row.owner_key) fail('invalid_request');
  }

  private lease(state: State, reservationId: string): Lease {
    const lease = state.lease;
    if (!lease || lease.id !== reservationId) return fail('stale_state');
    return lease;
  }

  private checkLease(state: State, lease: Lease) {
    if (lease.expiresAt <= Date.now()) fail('expired');
    if (!leaseMatches(state, lease)) fail('stale_state');
  }

  private access(locator: string, op: 'status' | 'receipts' | 'download', req: Envelope<{ reservationId: string | null }>, row: Active) {
    if (req.data.reservationId === null) return this.authority(locator, op, req, row);
    const lease = this.lease(row.state, req.data.reservationId);
    signedBy(locator, op, req, lease.authorityKey);
    this.checkLease(row.state, lease);
  }

  private activate(locator: string, id: string, req: Envelope<Data<'activate'>>) {
    return this.sql.begin('isolation level read committed read write', async (tx) => {
      const data = req.data;
      signedBy(locator, 'activate', req, data.ownerKey, data.authorityKey);
      if (data.authorityKey === data.ownerKey || data.successor === data.predecessor) return fail('invalid_request');
      if (data.receiptKey !== this.receiptKey) return fail('unavailable');
      // Bound registration even when distinct locators are activated concurrently.
      await tx`select pg_advisory_xact_lock(hashtext(${this.schema + ':backup:activate'}))`;
      const hash = fingerprint('activate', req);
      const existing = await this.find(tx, id, true);
      if (existing) {
        const active = this.active(existing);
        const old = await this.replay(tx, active, req, hash);
        if (old) return old.result;
        return fail('already_active');
      }
      const [duplicate] = await tx`select 1 from ${tx(this.schema)}.backup_registry
        where workspace = ${data.workspace} and owner_key = ${data.ownerKey} and state is not null`;
      if (duplicate) return fail('already_active');
      const [used] = await tx<{ count: number }[]>`select count(*)::int as count from ${tx(this.schema)}.backup_registry`;
      if (used.count >= LOCATOR_LIMIT) return fail('quota_exceeded');
      const receipt = this.controlReceipt(id, data.workspace, 'activate', { ...req, data: { ...data, generation: 1 } }, data.authorityKey);
      const state: State = { receiptKey: data.receiptKey, firstPredecessor: data.predecessor, head: receipt, checkpoint: null, lease: null };
      await tx`insert into ${tx(this.schema)}.backup_registry (id, workspace, owner_key, state)
        values (${id}, ${data.workspace}, ${data.ownerKey}, ${tx.json(state)})`;
      await this.saveControl(tx, receipt);
      const result = { receipt };
      await this.remember(tx, id, req, hash, result);
      return result;
    });
  }

  private control(locator: string, id: string, req: Envelope<Data<'control/commit'>>) {
    return this.mutate(id, 'control/commit', req, async (tx, row) => {
      this.authority(locator, 'control/commit', req, row, req.data.nextAuthorityKey);
      await this.checkSuccessor(tx, row, req.data);
      const receipt = this.controlReceipt(id, row.workspace, 'control', req, req.data.nextAuthorityKey);
      await this.saveControl(tx, receipt);
      await this.saveState(tx, row, { ...row.state, head: receipt });
      return { receipt };
    });
  }

  private disable(locator: string, id: string, req: Envelope<Data<'disable'>>) {
    return this.mutate(id, 'disable', req, async (tx, row) => {
      signedBy(locator, 'disable', req, row.owner_key);
      await this.checkSuccessor(tx, row, req.data);
      const receipt = this.controlReceipt(id, row.workspace, 'disable', req, null);
      const terminal = { fingerprint: fingerprint('disable', req), receipt };
      await this.retire(tx, id, []);
      await tx`delete from ${tx(this.schema)}.backup_requests where backup_id = ${id}`;
      await tx`delete from ${tx(this.schema)}.backup_controls where backup_id = ${id}`;
      await tx`update ${tx(this.schema)}.backup_registry
        set workspace = null, owner_key = null, state = null, terminal = ${tx.json(terminal)} where id = ${id}`;
      return { receipt };
    });
  }

  private async findUpload(tx: Tx, backupId: string, uploadId: string) {
    const [upload] = await tx<Upload[]>`select * from ${tx(this.schema)}.backup_uploads
      where backup_id = ${backupId} and id = ${uploadId} for update`;
    return upload;
  }

  private async pending(tx: Tx, row: Active, id: string): Promise<ReadyUpload> {
    const upload = await this.findUpload(tx, row.id, id);
    if (!upload) return fail('not_found');
    if (upload.phase === 'complete') return fail('stale_state');
    if (upload.phase !== 'pending' || !upload.manifest || Number(upload.expires_at) <= Date.now()) return fail('expired');
    return { ...upload, manifest: upload.manifest };
  }

  private checkBase(row: Active, base: CheckpointRef | null, manifest: Manifest) {
    const { head, checkpoint } = row.state;
    if (!sameRef(checkpoint, base) || manifest.generation !== (checkpoint?.generation ?? 0) + 1
      || manifest.head !== head.successor || manifest.controlGeneration !== head.generation) fail('stale_state');
  }

  private startUpload(locator: string, id: string, req: Envelope<Data<'upload/start'>>) {
    return this.mutate(id, 'upload/start', req, async (tx, row) => {
      this.authority(locator, 'upload/start', req, row);
      const { base, manifest } = req.data;
      if (manifest.uploadId !== req.requestId) return fail('invalid_request');
      this.checkBase(row, base, manifest);
      const bytes = manifest.parts.reduce((n, part) => n + part.size, 0);
      await tx`select pg_advisory_xact_lock(hashtext(${this.schema + ':backup:bytes'}))`;
      const now = Date.now();
      const [used] = await tx<{ locator_bytes: string; global_bytes: string; pending: number }[]>`
        select coalesce(sum(bytes) filter (where backup_id = ${id}), 0)::bigint as locator_bytes,
               coalesce(sum(bytes), 0)::bigint as global_bytes,
               count(*) filter (where backup_id = ${id} and phase = 'pending' and expires_at > ${now})::int as pending
        from ${tx(this.schema)}.backup_uploads`;
      if (used.pending >= PENDING_LIMIT || Number(used.locator_bytes) + bytes > LOCATOR_BYTES
        || Number(used.global_bytes) + bytes > GLOBAL_BYTES) return fail('quota_exceeded');
      const expiresAt = now + DAY;
      await tx`insert into ${tx(this.schema)}.backup_uploads
        (backup_id, id, phase, generation, manifest, base, expires_at, sweep_at, bytes, part_count)
        values (${id}, ${manifest.uploadId}, 'pending', ${manifest.generation}, ${tx.json(manifest)}, ${base ? tx.json(base) : null},
          ${expiresAt}, ${expiresAt + DELETE_GRACE}, ${bytes}, ${manifest.parts.length})`;
      return { uploadId: manifest.uploadId, digest: digestJson(manifest), expiresAt };
    });
  }

  private async putPart(locator: string, id: string, request: Request, uploadId: string, index: number) {
    contentType(request, CIPHERTEXT);
    const bytes = await readBytes(request.body, PART_BYTES);
    const req = partEnvelope(request, { uploadId, index, size: bytes.length, sha256: digest(bytes) });
    return this.sql.begin('isolation level read committed read write', async (tx) => {
      const row = this.active(await this.find(tx, id, true));
      this.authority(locator, 'upload/part', req, row);
      const upload = await this.pending(tx, row, uploadId);
      this.checkBase(row, upload.base, upload.manifest);
      const part = upload.manifest.parts[index];
      if (!part) return fail('not_found');
      if (part.size !== bytes.length || part.sha256 !== req.data.sha256) return fail('object_mismatch');
      if (!upload.received.includes(index)) {
        const created = await this.blobs.putIfAbsent(objectKey(id, uploadId, index), bytes, part.sha256);
        if (!created) await this.getPart(upload, index);
        if (Number(upload.expires_at) <= Date.now()) return fail('expired');
        await tx`update ${tx(this.schema)}.backup_uploads set received = array_append(received, ${index}::int)
          where backup_id = ${id} and id = ${uploadId}`;
      }
      return { uploadId, index };
    });
  }

  private async getPart(upload: ReadyUpload, index: number): Promise<Buffer> {
    const part = upload.manifest.parts[index];
    if (!part) return fail('not_found');
    const stream = await this.blobs.get(objectKey(upload.backup_id, upload.id, index));
    if (!stream) return fail('object_mismatch');
    let bytes: Buffer;
    try {
      bytes = await readBytes(stream, part.size);
    } catch (error) {
      if (error instanceof BackupError && error.code === 'too_large') return fail('object_mismatch');
      throw error;
    }
    if (bytes.length !== part.size || digest(bytes) !== part.sha256) return fail('object_mismatch');
    return bytes;
  }

  private commitCheckpoint(locator: string, id: string, req: Envelope<Data<'checkpoint/commit'>>) {
    const prepare = async (tx: Tx, row: Active) => {
      this.authority(locator, 'checkpoint/commit', req, row);
      const upload = await this.pending(tx, row, req.data.uploadId);
      this.checkBase(row, upload.base, upload.manifest);
      if (req.data.digest !== digestJson(upload.manifest)) return fail('object_mismatch');
      if (upload.received.length !== upload.manifest.parts.length) return fail('upload_incomplete');
      return upload;
    };
    return this.publish(id, 'checkpoint/commit', req, prepare, async (tx, row) => {
      const { id: uploadId, manifest, base } = await prepare(tx, row);
      const checkpoint = { generation: manifest.generation, digest: req.data.digest };
      const body = {
        workspace: row.workspace, backupId: id, predecessor: base, checkpoint, head: manifest.head,
        controlGeneration: manifest.controlGeneration, atMs: Date.now(), requestId: req.requestId,
      };
      const receipt: CheckpointReceipt = { ...body, signature: signBackup(this.signer, 'checkpoint receipt', body) };
      await tx`update ${tx(this.schema)}.backup_uploads set phase = 'complete', receipt = ${tx.json(receipt)}, sweep_at = null
        where backup_id = ${id} and id = ${uploadId}`;
      const retained = await this.checkpoints(tx, id);
      if (retained.length === 2) await this.retire(tx, id, retained.map(({ manifest }) => manifest.uploadId));
      await this.saveState(tx, row, { ...row.state, checkpoint });
      return { receipt };
    });
  }

  private async checkpoints(tx: Tx, id: string) {
    return tx<CheckpointEntry[]>`select manifest, receipt from ${tx(this.schema)}.backup_uploads
      where backup_id = ${id} and phase = 'complete' order by generation desc limit 2`;
  }

  private async completeUpload(tx: Tx, id: string, ref: CheckpointRef): Promise<ReadyUpload> {
    const [upload] = await tx<Upload[]>`select * from ${tx(this.schema)}.backup_uploads
      where backup_id = ${id} and phase = 'complete' and generation = ${ref.generation}`;
    if (!upload?.manifest || !upload.receipt || !sameRef(ref, upload.receipt.checkpoint)) return fail('not_found');
    return { ...upload, manifest: upload.manifest };
  }

  private read<T>(id: string, run: Mutation<T>) {
    return this.sql.begin('isolation level repeatable read read only', async (tx) => run(tx, this.active(await this.find(tx, id))));
  }

  private status(locator: string, id: string, req: Envelope<Data<'status'>>) {
    return this.read(id, async (tx, row) => {
      this.access(locator, 'status', req, row);
      return { receipt: row.state.head, checkpoints: await this.checkpoints(tx, id) };
    });
  }

  private receipts(locator: string, id: string, req: Envelope<Data<'receipts'>>) {
    return this.read(id, async (tx, row) => {
      this.access(locator, 'receipts', req, row);
      const receipts = await tx<{ receipt: ControlReceipt }[]>`select receipt from ${tx(this.schema)}.backup_controls
        where backup_id = ${id} and generation > ${req.data.afterGeneration} order by generation limit 128`;
      return { receipts: receipts.map(({ receipt }) => receipt) };
    });
  }

  private async download(locator: string, id: string, req: Envelope<Data<'download'>>) {
    const authorised = () => this.read(id, (tx, row) => {
      this.access(locator, 'download', req, row);
      return this.completeUpload(tx, id, req.data.checkpoint);
    });
    const upload = await authorised();
    let bytes: Buffer;
    try {
      bytes = await this.getPart(upload, req.data.index);
    } catch (error) {
      // A concurrent disable or retirement may explain a missing object.
      await authorised();
      throw error;
    }
    await authorised();
    return new Response(new Uint8Array(bytes), { headers: { 'content-type': CIPHERTEXT, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  }

  private async challenge(locator: string, id: string, requestId: string) {
    const row = this.active(await this.find(this.sql, id));
    const nonce = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + FIVE_MINUTES;
    const hash = stateHash(row);
    const signature = signBackup(this.signer, 'challenge', [locator, requestId, nonce, expiresAt, hash]);
    return { challenge: { nonce, expiresAt, stateHash: hash, signature } };
  }

  private reserve(locator: string, id: string, req: Envelope<Data<'recovery/reserve'>>) {
    return this.mutate(id, 'recovery/reserve', req, async (tx, row) => {
      const { challenge, nextAuthorityKey } = req.data;
      const { state } = row;
      signedBy(locator, 'recovery/reserve', req, row.owner_key, nextAuthorityKey);
      if (nextAuthorityKey === row.owner_key || nextAuthorityKey === state.head.authorityKey) return fail('invalid_request');
      const { nonce, expiresAt, stateHash: hash, signature } = challenge;
      checkSignature(this.receiptKey, 'challenge', [locator, req.requestId, nonce, expiresAt, hash], signature);
      const now = Date.now();
      if (expiresAt <= now) return fail('expired');
      if (hash !== stateHash(row)) return fail('stale_state');
      const [previous] = await tx`select 1 from ${tx(this.schema)}.backup_controls
        where backup_id = ${id} and receipt->>'authorityKey' = ${nextAuthorityKey} limit 1`;
      if (previous) return fail('invalid_request');
      if (state.lease && state.lease.expiresAt > now && leaseMatches(state, state.lease)) return fail('recovery_busy');
      const lease = {
        id: req.requestId, authorityKey: nextAuthorityKey, expiresAt: now + LEASE_MS,
        head: state.head.successor, checkpoint: state.checkpoint,
      };
      await this.saveState(tx, row, { ...state, lease });
      return { reservationId: lease.id, expiresAt: lease.expiresAt, receipt: state.head, checkpoint: lease.checkpoint };
    });
  }

  private finalize(locator: string, id: string, req: Envelope<Data<'recovery/finalize'>>) {
    const prepare = async (tx: Tx, row: Active) => {
      signedBy(locator, 'recovery/finalize', req, row.owner_key);
      const lease = this.lease(row.state, req.data.reservationId);
      this.checkLease(row.state, lease);
      if (!sameRef(req.data.checkpoint, lease.checkpoint)) return fail('stale_state');
      await this.checkSuccessor(tx, row, req.data);
      const upload = await this.completeUpload(tx, id, req.data.checkpoint);
      if (upload.manifest.head !== row.state.head.successor || upload.manifest.controlGeneration !== row.state.head.generation) {
        return fail('recovery_incomplete');
      }
      return upload;
    };
    return this.publish(id, 'recovery/finalize', req, prepare, async (tx, row) => {
      await prepare(tx, row);
      const lease = this.lease(row.state, req.data.reservationId);
      const receipt = this.controlReceipt(id, row.workspace, 'recover', req, lease.authorityKey, req.data.checkpoint);
      await this.saveControl(tx, receipt);
      await this.saveState(tx, row, { ...row.state, head: receipt, lease: null });
      return { receipt };
    });
  }

  private async retire(tx: Tx, id: string, retain: string[]) {
    const now = Date.now();
    // With no retained IDs this is a terminal disable, so pending uploads are removed too.
    await tx`update ${tx(this.schema)}.backup_uploads
      set sweep_at = case when phase = 'pending' then ${now + DELETE_GRACE}::bigint else ${now}::bigint end,
          phase = 'retired', manifest = null, base = null, receipt = null, received = '{}', generation = 0, expires_at = 0
      where backup_id = ${id} and phase <> 'retired'
      ${retain.length ? tx`and phase = 'complete' and id not in ${tx(retain)}` : tx``}`;
  }

  async sweep() {
    for (let batch = 0; batch < 4; batch++) {
      const worked = await this.sql.begin('isolation level read committed read write', async (tx) => {
        const [upload] = await tx<Upload[]>`select * from ${tx(this.schema)}.backup_uploads
          where sweep_at <= ${Date.now()} order by sweep_at limit 1 for update skip locked`;
        if (!upload) return false;
        const end = Math.min(upload.delete_index + IO_BATCH, upload.part_count);
        const indexes = Array.from({ length: end - upload.delete_index }, (_, i) => upload.delete_index + i);
        const removed = await Promise.allSettled(indexes.map((i) => this.blobs.remove(objectKey(upload.backup_id, upload.id, i))));
        if (removed.some((result) => result.status === 'rejected')) {
          await tx`update ${tx(this.schema)}.backup_uploads set sweep_at = ${Date.now() + FIVE_MINUTES}
            where backup_id = ${upload.backup_id} and id = ${upload.id}`;
          return 'retry';
        }
        if (end === upload.part_count) {
          await tx`delete from ${tx(this.schema)}.backup_uploads where backup_id = ${upload.backup_id} and id = ${upload.id}`;
        } else {
          await tx`update ${tx(this.schema)}.backup_uploads set delete_index = ${end}
            where backup_id = ${upload.backup_id} and id = ${upload.id}`;
        }
        return true;
      });
      if (worked === 'retry') console.error('Hosted backup object deletion will be retried');
      if (!worked) break;
    }
  }

  async route(request: Request, path: string): Promise<Response> {
    if (!path.startsWith(PREFIX)) return fail('not_found');
    const [locator, ...segments] = path.slice(PREFIX.length).split('/');
    const op = segments.join('/');
    const part = segments.length === 3 && segments[0] === 'upload';
    if (!part && op !== 'recovery/challenge' && !isOperation(op)) return fail('not_found');
    const method = part ? 'PUT' : 'POST';
    if (request.method !== method) throw new BackupError('method_not_allowed', method);
    if (!isHash(locator)) return fail('invalid_request');
    const id = backupIdOf(locator);
    if (part) {
      const { uploadId, index } = parsePartPath(segments[1], segments[2]);
      return json(await this.putPart(locator, id, request, uploadId, index));
    }
    const body = await readJson(request);
    const parse = <O extends Operation>(key: O) => envelope(operations[key] as (value: unknown) => Data<O>)(body);
    switch (op) {
      case 'activate': return json(await this.activate(locator, id, parse(op)));
      case 'status': return json(await this.status(locator, id, parse(op)));
      case 'receipts': return json(await this.receipts(locator, id, parse(op)));
      case 'control/commit': return json(await this.control(locator, id, parse(op)));
      case 'disable': return json(await this.disable(locator, id, parse(op)));
      case 'upload/start': return json(await this.startUpload(locator, id, parse(op)));
      case 'checkpoint/commit': return json(await this.commitCheckpoint(locator, id, parse(op)));
      case 'download': return this.download(locator, id, parse(op));
      case 'recovery/challenge': return json(await this.challenge(locator, id, requestIdOnly(body).requestId));
      case 'recovery/reserve': return json(await this.reserve(locator, id, parse(op)));
      case 'recovery/finalize': return json(await this.finalize(locator, id, parse(op)));
      default: return fail('not_found');
    }
  }
}

const json = (value: unknown) => Response.json(value, { headers: { 'cache-control': 'no-store' } });

export function backupFromEnv(sql: Db, schema: string, env: R2Env): BackupService | null {
  const bucket = backupBlobsFromEnv(env);
  const seed = env.KRNL_BACKUP_RECEIPT_SEED;
  if (!bucket && !seed) return null;
  if (!bucket || !isHash(seed)) return fail('unavailable');
  return new BackupService(sql, schema, bucket, signingKey(seed));
}

export async function handleBackup(request: Request, path: string, service: () => BackupService | null): Promise<Response> {
  try {
    const backup = service();
    if (!backup) return fail('unavailable');
    return await backup.route(request, path);
  } catch (error) {
    const refusal = error instanceof BackupError ? error : new BackupError('unavailable');
    return Response.json({ error: refusal.code, message: refusal.message }, {
      status: refusal.status,
      headers: { 'cache-control': 'no-store', ...(refusal.allow ? { allow: refusal.allow } : {}) },
    });
  }
}
