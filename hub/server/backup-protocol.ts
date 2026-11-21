import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

export const PART_BYTES = 2 * 1024 ** 2;
export const PART_COUNT = 64;
export const JSON_BYTES = 64 * 1024;
export const CIPHERTEXT = 'application/octet-stream';

const errors = {
  invalid_request: [400, 'Invalid backup request.'],
  invalid_signature: [401, 'Backup signature is invalid.'],
  not_found: [404, 'Backup resource was not found.'],
  method_not_allowed: [405, 'Backup method is not allowed.'],
  already_active: [409, 'This workspace and owner already have an active backup.'],
  request_conflict: [409, 'Backup request ID was already used.'],
  stale_state: [409, 'Backup head or checkpoint has changed.'],
  recovery_busy: [409, 'A recovery is already reserved.'],
  recovery_incomplete: [409, 'The latest checkpoint does not cover the current control head.'],
  upload_incomplete: [409, 'Backup upload is incomplete.'],
  object_mismatch: [409, 'Backup object does not match the manifest.'],
  disabled: [410, 'Backup has been disabled.'],
  expired: [410, 'Backup upload, challenge or reservation has expired.'],
  too_large: [413, 'Backup request or checkpoint is too large.'],
  unsupported_media_type: [415, 'Backup content type is unsupported.'],
  quota_exceeded: [429, 'Backup quota has been reached.'],
  unavailable: [503, 'Hosted backup is unavailable. Try again.'],
} as const;

export class BackupError extends Error {
  constructor(readonly code: keyof typeof errors, readonly allow?: string) {
    super(errors[code][1]);
  }
  get status() { return errors[this.code][0]; }
}

export const fail = (code: BackupError['code']): never => { throw new BackupError(code); };

export const isHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const isSignature = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{128}$/.test(v);
export const digest = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
export const backupIdOf = (locator: string) => digest(Buffer.from(locator, 'hex'));

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    return '{' + Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, value]) => JSON.stringify(k) + ':' + canonical(value)).join(',') + '}';
  }
  return JSON.stringify(v);
}
export const digestJson = (v: unknown) => digest(canonical(v));

const labelled = (domain: string, value: unknown) => Buffer.from('krnl backup v1 ' + domain + '\0' + canonical(value));
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
export const signingKey = (seed: string) => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
export const publicHex = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
export const signBackup = (key: KeyObject, domain: string, value: unknown) => sign(null, labelled(domain, value), key).toString('hex');

// Reject non-canonical and small-order encodings before passing Ed25519 signatures to OpenSSL.
const SMALL_ORDER_Y = new Set([
  '00'.repeat(32), '01' + '00'.repeat(31), 'ec' + 'ff'.repeat(30) + '7f',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
]);
const FIELD_PRIME = Buffer.from('7f' + 'ff'.repeat(30) + 'ed', 'hex');
function strictPoint(point: Buffer): boolean {
  const y = Buffer.from(point);
  y[31] &= 0x7f;
  return !SMALL_ORDER_Y.has(y.toString('hex')) && y.reverse().compare(FIELD_PRIME) < 0;
}
export function checkSignature(keyHex: string, domain: string, value: unknown, signature: string | null): void {
  if (!signature) return fail('invalid_signature');
  const point = Buffer.from(keyHex, 'hex');
  const sig = Buffer.from(signature, 'hex');
  if (!strictPoint(point) || !strictPoint(sig.subarray(0, 32))) return fail('invalid_signature');
  const key = createPublicKey({ key: Buffer.concat([SPKI, point]), format: 'der', type: 'spki' });
  if (!verify(null, labelled(domain, value), key, sig)) fail('invalid_signature');
}

type Parse<T> = (value: unknown) => T;
const stringOf = (valid: (v: unknown) => v is string): Parse<string> => (v) => valid(v) ? v : fail('invalid_request');
const hash = stringOf(isHash);
const id = stringOf(isId);
const signature = stringOf(isSignature);
const positive: Parse<number> = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : fail('invalid_request');
const uint: Parse<number> = (v) => v === 0 ? 0 : positive(v);
const maybe = <T>(parse: Parse<T>): Parse<T | null> => (v) => v === null ? null : parse(v);
const object = <T>(shape: { [K in keyof T]: Parse<T[K]> }): Parse<T> => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== Object.keys(shape).length) return fail('invalid_request');
  const obj = v as Record<string, unknown>;
  return Object.fromEntries(Object.entries<Parse<unknown>>(shape).map(([key, parse]) => [key, parse(obj[key])])) as T;
};

const reference = object({ generation: positive, digest: hash });
export type CheckpointRef = ReturnType<typeof reference>;
const part = object({ size: positive, sha256: hash });
export type Part = ReturnType<typeof part>;
const manifest = object({
  version: (v): 1 => v === 1 ? 1 : fail('invalid_request'),
  uploadId: id,
  generation: positive,
  controlGeneration: positive,
  head: hash,
  parts: (v) => {
    if (!Array.isArray(v) || !v.length) return fail('invalid_request');
    if (v.length > PART_COUNT) return fail('too_large');
    const parts = v.map(part);
    if (parts.some(({ size }) => size > PART_BYTES)) return fail('too_large');
    return parts;
  },
});
export type Manifest = ReturnType<typeof manifest>;
const successor = { predecessor: hash, successor: hash, generation: positive };
const reservationId = maybe(id);
const challenge = object({ nonce: hash, expiresAt: positive, stateHash: hash, signature });
export type Challenge = ReturnType<typeof challenge>;

export const operations = {
  activate: object({ workspace: hash, ownerKey: hash, authorityKey: hash, receiptKey: hash, predecessor: hash, successor: hash }),
  status: object({ reservationId }),
  receipts: object({ reservationId, afterGeneration: uint }),
  'control/commit': object({ ...successor, nextAuthorityKey: hash }),
  disable: object(successor),
  'upload/start': object({ base: maybe(reference), manifest }),
  'checkpoint/commit': object({ uploadId: id, digest: hash }),
  download: object({ reservationId, checkpoint: reference, index: uint }),
  'recovery/reserve': object({ challenge, nextAuthorityKey: hash }),
  'recovery/finalize': object({ ...successor, reservationId: id, checkpoint: reference }),
};
export type Operation = keyof typeof operations;
export type Data<O extends Operation> = ReturnType<(typeof operations)[O]>;
export const isOperation = (path: string): path is Operation => Object.hasOwn(operations, path);

export const envelope = <T>(data: Parse<T>) => object({ requestId: id, data, signature, proof: maybe(signature) });
export const requestIdOnly = object({ requestId: id });
export type Envelope<T> = ReturnType<ReturnType<typeof envelope<T>>>;

export function parsePartPath(uploadId: unknown, index: string) {
  if (!/^(0|[1-9][0-9]*)$/.test(index)) return fail('invalid_request');
  return { uploadId: id(uploadId), index: uint(Number(index)) };
}

export async function readBytes(body: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > max) {
        await reader.cancel().catch(() => {});
        return fail('too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function contentType(req: Request, expected: string): void {
  if (req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== expected) fail('unsupported_media_type');
}
export async function readJson(req: Request): Promise<unknown> {
  contentType(req, 'application/json');
  const bytes = await readBytes(req.body, JSON_BYTES);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return fail('invalid_request');
  }
}

export function partEnvelope(req: Request, data: { uploadId: string; index: number; size: number; sha256: string }): Envelope<typeof data> {
  return {
    data,
    requestId: id(req.headers.get('x-krnl-backup-request-id')),
    signature: signature(req.headers.get('x-krnl-backup-signature')),
    proof: null,
  };
}

export type ControlReceipt = {
  kind: 'activate' | 'control' | 'recover' | 'disable';
  workspace: string;
  backupId: string;
  predecessor: string;
  successor: string;
  generation: number;
  authorityKey: string | null;
  checkpoint: CheckpointRef | null;
  atMs: number;
  requestId: string;
  signature: string;
};

export type CheckpointReceipt = {
  workspace: string;
  backupId: string;
  predecessor: CheckpointRef | null;
  checkpoint: CheckpointRef;
  head: string;
  controlGeneration: number;
  atMs: number;
  requestId: string;
  signature: string;
};
