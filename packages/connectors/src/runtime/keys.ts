// Where the vault's master key comes from. Each provider yields 32 bytes; the vault never stores it.

import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface KeyProvider {
  readonly name: string;
  getKey(): Promise<Buffer>;
}

export const KEY_ENV = 'KRNL_CONNECTORS_KEY_HEX';
export const KEY_FILE_ENV = 'KRNL_CONNECTORS_KEY_FILE';
/** The credential name looked up in `$CREDENTIALS_DIRECTORY` (systemd `LoadCredential=`). */
export const CREDENTIAL_NAME = 'krnl-connectors-key';

function parseKey(text: string | Buffer, where: string): Buffer {
  if (Buffer.isBuffer(text) && text.length === 32) return Buffer.from(text);
  const s = text.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  throw new Error(`${where} must hold 32 bytes, as 64 hex characters`);
}

/** Reads a key file through one descriptor: no symlinks (O_NOFOLLOW), permissions checked on it. */
function readKeyFile(path: string, checkMode: boolean): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') throw new Error('The key file must not be a symlink');
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('The key file is not a regular file');
    if (checkMode && (st.mode & 0o077) !== 0) throw new Error('The key file is readable by other users: chmod 600 it');
    if (st.size > 4096) throw new Error('The key file is too large');
    const raw = readFileSync(fd);
    try {
      return parseKey(raw, 'The key file');
    } finally {
      raw.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

/** The key as 64 hex characters in an environment variable (KRNL Cloud, development). */
export function envKeyProvider(opts: { env?: NodeJS.ProcessEnv; variable?: string } = {}): KeyProvider {
  const env = opts.env ?? process.env;
  const variable = opts.variable ?? KEY_ENV;
  return {
    name: 'env',
    async getKey() {
      const v = env[variable];
      if (!v) throw new Error(`${variable} is not set`);
      return parseKey(v, variable);
    },
  };
}

/**
 * The key in a file: an explicit path, or `$CREDENTIALS_DIRECTORY/krnl-connectors-key` (systemd
 * credentials, Docker secrets). An explicit file readable or writable by group or others is refused.
 */
export function fileKeyProvider(opts: { path?: string; env?: NodeJS.ProcessEnv; allowLooseMode?: boolean } = {}): KeyProvider {
  const env = opts.env ?? process.env;
  return {
    name: 'file',
    async getKey() {
      const fromCredentials = !opts.path && env.CREDENTIALS_DIRECTORY;
      const path = opts.path ?? (env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, CREDENTIAL_NAME) : undefined);
      if (!path) throw new Error('No key file: pass a path or set CREDENTIALS_DIRECTORY');
      // systemd already makes credentials private to the service; anything else must be 0600 or tighter.
      return readKeyFile(path, !fromCredentials && !opts.allowLooseMode);
    },
  };
}

/** What an OS keychain integration provides. Kept to strings so no native module is needed here. */
export interface KeychainBackend {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
}

/**
 * The key in an OS keychain (desktop). The backend is plugged in by the host app, so this package
 * builds and tests without native bindings. A missing key is generated once and stored.
 */
export function keychainKeyProvider(backend: KeychainBackend, opts: { service?: string; account: string; create?: boolean }): KeyProvider {
  const service = opts.service ?? 'krnl-connectors';
  return {
    name: 'keychain',
    async getKey() {
      const found = await backend.get(service, opts.account);
      if (found) return parseKey(found, 'The keychain entry');
      if (opts.create === false) throw new Error('No connectors key in the keychain');
      const key = randomBytes(32);
      await backend.set(service, opts.account, key.toString('hex'));
      return key;
    },
  };
}

/** An in-memory keychain, for tests and for hosts that hold the key themselves. */
export function memoryKeychain(): KeychainBackend & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    async get(s, a) {
      return entries.get(`${s}\0${a}`) ?? null;
    },
    async set(s, a, v) {
      entries.set(`${s}\0${a}`, v);
    },
  };
}

/** The provider this environment configures: a key file, then systemd credentials, then the env. */
export function resolveKeyProvider(env: NodeJS.ProcessEnv = process.env): KeyProvider {
  if (env[KEY_FILE_ENV]) return fileKeyProvider({ path: env[KEY_FILE_ENV], env });
  if (env.CREDENTIALS_DIRECTORY) return fileKeyProvider({ env });
  if (env[KEY_ENV]) return envKeyProvider({ env });
  throw new Error(`No connectors key: set ${KEY_FILE_ENV}, CREDENTIALS_DIRECTORY or ${KEY_ENV}`);
}
