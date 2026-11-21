// Reference implementation of docs/backup-protocol.md for the hosted tests. It shares wire types
// with the handler, and deliberately encodes, signs and verifies messages independently.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import type { Challenge, CheckpointRef, Manifest } from './backup-protocol';

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]));
  }
  return value;
}

const canonical = (value: unknown) => JSON.stringify(sorted(value));
const labelled = (domain: string, value: unknown) => Buffer.concat([
  Buffer.from(`krnl backup v1 ${domain}`, 'ascii'), Buffer.of(0), Buffer.from(canonical(value), 'utf8'),
]);
const signedHex = (domain: string, value: unknown, key: KeyObject) => sign(null, labelled(domain, value), key).toString('hex');
export const hex = (bytes = 32) => randomBytes(bytes).toString('hex');
export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export const hashJson = (value: unknown) => sha256(canonical(value));
export const keyFromSeed = (seed: Uint8Array) => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), type: 'pkcs8', format: 'der',
});
export const newKey = () => generateKeyPairSync('ed25519').privateKey;
export const publicKey = (key: KeyObject) => Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url').toString('hex');
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array | string) => Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));
export const ownerFromEntropy = (entropy: Uint8Array) => keyFromSeed(hkdf(entropy, Buffer.alloc(0), 'krnl user sign v1'));

export function verifySigned<T extends { signature: string }>(domain: string, body: T, signer: KeyObject) {
  const { signature, ...value } = body;
  return verify(null, labelled(domain, value), createPublicKey(signer), Buffer.from(signature, 'hex'));
}

export class BackupClient {
  constructor(readonly send: (req: Request) => Promise<Response>, readonly locator = hex()) {}

  get backupId() { return sha256(Buffer.from(this.locator, 'hex')); }

  path(operation: string) { return `https://atlas.test/api/backup/v1/${this.locator}/${operation}`; }

  signed(operation: string, data: unknown, key: KeyObject, proof?: KeyObject, requestId = hex(16)) {
    const value = [this.locator, operation, requestId, data];
    return { requestId, data, signature: signedHex('request', value, key), proof: proof ? signedHex('request', value, proof) : null };
  }

  post(operation: string, body: unknown) {
    return this.send(new Request(this.path(operation), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
  }

  call(operation: string, data: unknown, key: KeyObject, proof?: KeyObject) {
    return this.post(operation, this.signed(operation, data, key, proof));
  }

  put(uploadId: string, index: number, bytes: Uint8Array, key: KeyObject, requestId = hex(16)) {
    const data = { uploadId, index, size: bytes.length, sha256: sha256(bytes) };
    return this.send(new Request(this.path(`upload/${uploadId}/${index}`), {
      method: 'PUT', body: new Uint8Array(bytes),
      headers: { 'content-type': 'application/octet-stream', 'x-krnl-backup-request-id': requestId, 'x-krnl-backup-signature': this.signed('upload/part', data, key, undefined, requestId).signature },
    }));
  }

  verifyChallenge(requestId: string, challenge: Challenge, signer: KeyObject) {
    const { nonce, expiresAt, stateHash, signature } = challenge;
    const message = labelled('challenge', [this.locator, requestId, nonce, expiresAt, stateHash]);
    return verify(null, message, createPublicKey(signer), Buffer.from(signature, 'hex'));
  }
}

function seal(key: Buffer, nonce: Buffer, aad: Buffer, plaintext: Uint8Array) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function open(key: Buffer, nonce: Buffer, aad: Buffer, ciphertext: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(ciphertext.subarray(-16));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
}

function partCrypto(workspace: string, backupId: string, manifest: Omit<Manifest, 'parts'>, index: number, master: Buffer) {
  const { uploadId, generation, controlGeneration, head } = manifest;
  const key = hkdf(master, Buffer.from(uploadId, 'hex'), labelled('part key', [workspace, backupId, generation, index]));
  const aad = labelled('part aad', [1, workspace, backupId, uploadId, generation, controlGeneration, head, index]);
  return { key, nonce: Buffer.alloc(12), aad };
}

const wrappingKey = (entropy: Uint8Array, workspace: string) => hkdf(entropy, Buffer.from(workspace, 'hex'), 'krnl backup v1 recovery wrapping key');

export function makeCheckpoint(client: BackupClient, workspace: string, control: { successor: string; generation: number }, base: CheckpointRef | null, entropy: Uint8Array, content: string[]) {
  const context = { version: 1, uploadId: hex(16), generation: (base?.generation ?? 0) + 1, controlGeneration: control.generation, head: control.successor } as const;
  const master = randomBytes(32);
  const wrapNonce = randomBytes(12);
  const wrapAad = labelled('wrap', [workspace, client.backupId, context.uploadId, context.generation]);
  const wrapped = seal(wrappingKey(entropy, workspace), wrapNonce, wrapAad, master);
  const chunks = content.map((value, index) => {
    const { key, nonce, aad } = partCrypto(workspace, client.backupId, context, index, master);
    const bytes = seal(key, nonce, aad, Buffer.from(value));
    return index === 0 ? Buffer.concat([wrapNonce, wrapped, bytes]) : bytes;
  });
  const manifest: Manifest = { ...context, parts: chunks.map((bytes) => ({ size: bytes.length, sha256: sha256(bytes) })) };
  const reference = { generation: context.generation, digest: hashJson(manifest) };
  return { base, manifest, reference, chunks };
}

export function openCheckpoint(client: BackupClient, workspace: string, manifest: Manifest, chunks: Buffer[], entropy: Uint8Array) {
  const wrapAad = labelled('wrap', [workspace, client.backupId, manifest.uploadId, manifest.generation]);
  const master = open(wrappingKey(entropy, workspace), chunks[0].subarray(0, 12), wrapAad, chunks[0].subarray(12, 60));
  return chunks.map((chunk, index) => {
    const part = manifest.parts[index];
    if (part.size !== chunk.length || part.sha256 !== sha256(chunk)) throw new Error('Unexpected checkpoint part');
    const { key, nonce, aad } = partCrypto(workspace, client.backupId, manifest, index, master);
    return open(key, nonce, aad, index === 0 ? chunk.subarray(60) : chunk).toString();
  });
}
