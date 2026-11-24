import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class InsecurePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsecurePathError';
  }
}

function plainDir(dir: string): void {
  const st = lstatSync(dir);
  // Never chmod through a symlink: whatever it points at is not ours to loosen or tighten.
  if (st.isSymbolicLink() || !st.isDirectory()) throw new InsecurePathError('A directory on the data path is not a plain directory');
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * Creates `dir` and makes it private (0700). With `root` (the trusted data directory), every
 * component from just below `root` down to `dir` is created one at a time and checked: none may be a
 * symlink, so no ancestor can redirect the vault or the cache elsewhere.
 */
export function ensurePrivateDir(dir: string, root?: string): void {
  if (root === undefined) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return plainDir(dir);
  }
  const base = resolve(root);
  const rel = relative(base, resolve(dir));
  if (rel.startsWith('..') || rel === '' || rel.split(sep).includes('..')) throw new InsecurePathError('A directory is outside the data directory');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  let cur = base;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    try {
      mkdirSync(cur, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    plainDir(cur);
  }
}

/** The workspace directory, created private with every component below `dataDir` checked. */
export function ensureWorkspaceDir(dataDir: string, workspaceId: string): string {
  const dir = workspaceDir(dataDir, workspaceId);
  ensurePrivateDir(dir, dataDir);
  return dir;
}

/** Makes sure `path` is a regular file (never a symlink) of mode 0600, creating it if absent. */
export function ensurePrivateFile(path: string): void {
  if (!existsSync(path)) {
    try {
      // O_EXCL: a dangling symlink planted here makes this fail rather than create its target.
      closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) throw new InsecurePathError('A file on the data path is not a regular file');
  if ((st.mode & 0o077) !== 0) chmodSync(path, 0o600);
}

/** Reads a private file, refusing a symlink in its place. */
export function readPrivateFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Replaces `path` with `data` so that a reader sees the old file or the new one, never a half:
 * a fresh temp file (O_EXCL, 0600), fsync, rename over the target, then fsync the directory.
 */
export function writeFileAtomic(path: string, data: string | Buffer, mode = 0o600): void {
  const dir = dirname(path);
  const tmp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', mode);
  try {
    const buf = typeof data === 'string' ? Buffer.from(data) : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Some platforms cannot fsync a directory; the rename is still atomic.
  }
}

/** Where a workspace keeps its vault, cache and configuration. */
export function workspaceDir(dataDir: string, workspaceId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(workspaceId) || workspaceId.includes('..')) {
    throw new Error('Invalid workspace id');
  }
  return join(dataDir, 'connectors', workspaceId);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isBusy = (e: unknown) => {
  const x = e as { errcode?: number; message?: string };
  return x?.errcode === 5 || x?.errcode === 6 || /database is locked|busy/i.test(String(x?.message));
};

/**
 * An exclusive lock between processes (the CLI, the admin listener, another sidecar), held as an
 * OS advisory lock: an exclusive SQLite transaction on `lockPath`. The operating system releases it
 * when its owner exits or crashes, so there is no stale lock to detect and nothing is ever removed by
 * path — a contender can never delete a lock another process has just taken, and a live owner is
 * never evicted, however long it holds the lock. Waiting is asynchronous (polling with backoff).
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T> | T, opts: { timeoutMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  ensurePrivateFile(lockPath);
  const db = new DatabaseSync(lockPath);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
      try {
        db.exec('BEGIN EXCLUSIVE');
        break;
      } catch (e) {
        if (!isBusy(e)) throw e;
        if (Date.now() > deadline) throw new Error('Timed out waiting for the vault lock');
        await sleep(wait);
      }
    }
    try {
      return await fn();
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
