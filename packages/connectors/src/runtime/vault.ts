// The per-workspace secret vault: `<dataDir>/connectors/<workspaceId>/vault.json`, mode 0600.
//
// Each entry is AES-256-GCM under a key derived with HKDF-SHA256 from the master key, salted with
// the workspace id. The entry's additional data binds it to `${workspaceId}\0${connector}/${name}`,
// so a ciphertext copied into another workspace, or renamed to another secret, fails to decrypt.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, workspaceDir, writeFileAtomic } from './fs-secure.js';
import type { KeyProvider } from './keys.js';
import type { Redactor } from './redact.js';

export const VAULT_INFO = 'krnl-connectors-vault-v1';
export const MIN_SECRET_LENGTH = 6;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

interface Entry {
  iv: string;
  ct: string;
  tag: string;
  updatedAt: string;
}

interface VaultFile {
  version: 1;
  workspaceId: string;
  entries: Record<string, Entry>;
}

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

export function deriveVaultKey(masterKey: Buffer, workspaceId: string): Buffer {
  if (masterKey.length !== 32) throw new VaultError('The master key must be 32 bytes');
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.from(workspaceId, 'utf8'), Buffer.from(VAULT_INFO, 'utf8'), 32));
}

const aadOf = (workspaceId: string, ref: string) => Buffer.from(`${workspaceId}\0${ref}`, 'utf8');

function refOf(connector: string, name: string): string {
  if (!NAME.test(connector) || !NAME.test(name)) throw new VaultError('Invalid connector or secret name');
  return `${connector}/${name}`;
}

export class Vault {
  readonly path: string;
  private constructor(
    readonly workspaceId: string,
    private readonly key: Buffer,
    dir: string,
    private readonly redactor?: Redactor,
  ) {
    this.path = join(dir, 'vault.json');
  }

  static async open(opts: { dataDir: string; workspaceId: string; keyProvider: KeyProvider; redactor?: Redactor }): Promise<Vault> {
    const dir = workspaceDir(opts.dataDir, opts.workspaceId);
    ensurePrivateDir(dir);
    const master = await opts.keyProvider.getKey();
    const vault = new Vault(opts.workspaceId, deriveVaultKey(master, opts.workspaceId), dir, opts.redactor);
    master.fill(0);
    if (existsSync(vault.path) && (statSync(vault.path).mode & 0o077) !== 0) chmodSync(vault.path, 0o600);
    // Every stored value is known to the scrubber from the start, read or not.
    if (opts.redactor) for (const ref of vault.refs()) opts.redactor.add(vault.decrypt(ref, vault.read().entries[ref]!));
    return vault;
  }

  private read(): VaultFile {
    if (!existsSync(this.path)) return { version: 1, workspaceId: this.workspaceId, entries: {} };
    let parsed: VaultFile;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as VaultFile;
    } catch {
      throw new VaultError('The vault file is unreadable');
    }
    if (parsed.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) throw new VaultError('Unknown vault format');
    return parsed;
  }

  private write(file: VaultFile): void {
    writeFileAtomic(this.path, JSON.stringify(file, null, 2) + '\n', 0o600);
  }

  private decrypt(ref: string, e: Entry): string {
    try {
      const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(e.iv, 'base64'));
      d.setAAD(aadOf(this.workspaceId, ref));
      d.setAuthTag(Buffer.from(e.tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(e.ct, 'base64')), d.final()]).toString('utf8');
    } catch {
      // Never say more: the cause is a wrong key, another workspace's entry, or tampering.
      throw new VaultError(`Secret ${ref} cannot be decrypted in this workspace`);
    }
  }

  private encrypt(ref: string, value: string): Entry {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(aadOf(this.workspaceId, ref));
    const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64'), updatedAt: new Date().toISOString() };
  }

  refs(): string[] {
    return Object.keys(this.read().entries).sort();
  }

  has(connector: string, name: string): boolean {
    return refOf(connector, name) in this.read().entries;
  }

  async get(connector: string, name: string): Promise<string | undefined> {
    const ref = refOf(connector, name);
    const e = this.read().entries[ref];
    if (!e) return undefined;
    const value = this.decrypt(ref, e);
    this.redactor?.add(value);
    return value;
  }

  async set(connector: string, name: string, value: string): Promise<void> {
    if (typeof value !== 'string' || value.length === 0) throw new VaultError('A secret cannot be empty');
    // The scrubber cannot safely replace shorter values, so the vault refuses to hold them.
    if (value.length < MIN_SECRET_LENGTH) throw new VaultError(`A secret must be at least ${MIN_SECRET_LENGTH} characters`);
    const ref = refOf(connector, name);
    this.redactor?.add(value);
    const file = this.read();
    file.workspaceId = this.workspaceId;
    file.entries[ref] = this.encrypt(ref, value);
    this.write(file);
  }

  async delete(connector: string, name: string): Promise<boolean> {
    const ref = refOf(connector, name);
    const file = this.read();
    if (!(ref in file.entries)) return false;
    delete file.entries[ref];
    this.write(file);
    return true;
  }
}
