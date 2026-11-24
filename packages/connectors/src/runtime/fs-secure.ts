import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export class InsecurePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsecurePathError';
  }
}

/** Creates `dir` (and parents) and makes sure the directory itself is real and private (0700). */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  // Never chmod through a symlink: whatever it points at is not ours to loosen or tighten.
  if (st.isSymbolicLink() || !st.isDirectory()) throw new InsecurePathError(`${dir} is not a plain directory`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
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
  if (st.isSymbolicLink() || !st.isFile()) throw new InsecurePathError(`${path} is not a regular file`);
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * An exclusive lock between processes (the CLI, the admin listener, another sidecar): a lock file
 * created with O_CREAT|O_EXCL holding the owner's pid. A lock whose owner is gone, or that is older
 * than `staleMs`, is broken.
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T> | T, opts: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const staleMs = opts.staleMs ?? 30_000;
  let fd: number | null = null;
  for (let wait = 5; fd === null; wait = Math.min(wait * 2, 200)) {
    try {
      fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeSync(fd, `${process.pid} ${Date.now()}\n`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const [pid] = readFileSync(lockPath, 'utf8').split(' ').map(Number);
        stale = Date.now() - statSync(lockPath).mtimeMs > staleMs || (Number.isInteger(pid) && pid! > 0 && !pidAlive(pid!));
      } catch {
        // Released between our open and our read: just try again.
      }
      if (stale) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for the vault lock');
      await sleep(wait);
    }
  }
  try {
    return await fn();
  } finally {
    closeSync(fd);
    rmSync(lockPath, { force: true });
  }
}
