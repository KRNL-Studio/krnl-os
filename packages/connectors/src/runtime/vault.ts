// The per-workspace secret vault: `<dataDir>/connectors/<workspaceId>/vault.json`, mode 0600.
//
// Each entry is AES-256-GCM under a key derived with HKDF-SHA256 from the master key, salted with
// the workspace id. The entry's additional data binds it to `${workspaceId}\0${connector}/${name}`,
// so a ciphertext copied into another workspace, or renamed to another secret, fails to decrypt.
// Writes are serialized across processes by a lock file, so the CLI and the admin listener cannot
// lose each other's updates.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateFile, ensureWorkspaceDir, readPrivateFile, withFileLock, writeFileAtomic } from './fs-secure.js';
import type { KeyProvider } from './keys.js';
import type { Redactor } from './redact.js';

export const VAULT_INFO = 'krnl-connectors-vault-v1';
export const MIN_SECRET_LENGTH = 6;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;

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
  private readonly lockPath: string;
  private closed = false;

  private constructor(
    readonly workspaceId: string,
    private readonly key: Buffer,
    dir: string,
    private readonly redactor?: Redactor,
  ) {
    this.path = join(dir, 'vault.json');
    // An OS-level lock (see withFileLock); `vault.lock` from earlier versions is no longer used.
    this.lockPath = join(dir, 'vault.lock.db');
  }

  static async open(opts: { dataDir: string; workspaceId: string; keyProvider: KeyProvider; redactor?: Redactor }): Promise<Vault> {
    const dir = ensureWorkspaceDir(opts.dataDir, opts.workspaceId);
    const master = await opts.keyProvider.getKey();
    let vault: Vault;
    try {
      vault = new Vault(opts.workspaceId, deriveVaultKey(master, opts.workspaceId), dir, opts.redactor);
    } finally {
      master.fill(0);
    }
    try {
      if (existsSync(vault.path)) ensurePrivateFile(vault.path);
      // Every stored value is known to the scrubber from the start, read or not.
      if (opts.redactor) {
        const file = vault.read();
        for (const ref of Object.keys(file.entries)) opts.redactor.add(vault.decrypt(ref, file.entries[ref]!));
      }
    } catch (e) {
      vault.close();
      throw e;
    }
    return vault;
  }

  /** Forgets the derived key. The vault cannot be used afterwards. */
  close(): void {
    this.key.fill(0);
    this.closed = true;
  }

  private read(): VaultFile {
    if (this.closed) throw new VaultError('The vault is closed');
    if (!existsSync(this.path)) return { version: 1, workspaceId: this.workspaceId, entries: {} };
    let parsed: VaultFile;
    try {
      parsed = JSON.parse(readPrivateFile(this.path).toString('utf8')) as VaultFile;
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
    const fail = () => new VaultError(`Secret ${ref} cannot be decrypted in this workspace`);
    if (!e || typeof e.iv !== 'string' || typeof e.ct !== 'string' || typeof e.tag !== 'string') throw fail();
    const iv = Buffer.from(e.iv, 'base64');
    const tag = Buffer.from(e.tag, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw fail();
    try {
      const d = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
      d.setAAD(aadOf(this.workspaceId, ref));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(Buffer.from(e.ct, 'base64')), d.final()]).toString('utf8');
    } catch {
      // Never say more: the cause is a wrong key, another workspace's entry, or tampering.
      throw fail();
    }
  }

  private encrypt(ref: string, value: string): Entry {
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
    c.setAAD(aadOf(this.workspaceId, ref));
    const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64'), updatedAt: new Date().toISOString() };
  }

  /** Read-modify-write under the cross-process lock. */
  private mutate<T>(fn: (file: VaultFile) => T): Promise<T> {
    return withFileLock(this.lockPath, () => {
      const file = this.read();
      const out = fn(file);
      file.workspaceId = this.workspaceId;
      this.write(file);
      return out;
    });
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

  /**
   * Several secrets of one connector from a single read of the vault file (which is only ever
   * replaced atomically), so they come from one consistent snapshot — never half old, half new.
   * Unset names are absent from the result.
   */
  async getMany(connector: string, names: readonly string[]): Promise<Record<string, string>> {
    const entries = this.read().entries;
    const out: Record<string, string> = {};
    for (const name of names) {
      const ref = refOf(connector, name);
      const e = entries[ref];
      if (!e) continue;
      const value = this.decrypt(ref, e);
      this.redactor?.add(value);
      out[name] = value;
    }
    return out;
  }

  async set(connector: string, name: string, value: string): Promise<void> {
    if (typeof value !== 'string' || value.length === 0) throw new VaultError('A secret cannot be empty');
    // The scrubber cannot safely replace shorter values, so the vault refuses to hold them.
    if (value.length < MIN_SECRET_LENGTH) throw new VaultError(`A secret must be at least ${MIN_SECRET_LENGTH} characters`);
    const ref = refOf(connector, name);
    this.redactor?.add(value);
    const entry = this.encrypt(ref, value);
    await this.mutate((file) => {
      file.entries[ref] = entry;
    });
  }

  /**
   * Sets (or, for null, deletes) several secrets of one connector in one locked write, so a set of
   * credentials that belong together (an OAuth client and its refresh token) is never half replaced.
   */
  async setMany(connector: string, entries: Record<string, string | null>): Promise<void> {
    const staged: Array<[string, Entry | null]> = [];
    for (const [name, value] of Object.entries(entries)) {
      const ref = refOf(connector, name);
      if (value === null) {
        staged.push([ref, null]);
        continue;
      }
      if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) throw new VaultError(`A secret must be at least ${MIN_SECRET_LENGTH} characters`);
      this.redactor?.add(value);
      staged.push([ref, this.encrypt(ref, value)]);
    }
    await this.mutate((file) => {
      for (const [ref, entry] of staged) {
        if (entry) file.entries[ref] = entry;
        else delete file.entries[ref];
      }
    });
  }

  async delete(connector: string, name: string): Promise<boolean> {
    const ref = refOf(connector, name);
    return this.mutate((file) => {
      if (!(ref in file.entries)) return false;
      delete file.entries[ref];
      return true;
    });
  }
}
