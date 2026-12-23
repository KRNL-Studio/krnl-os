/*
 * atlas-kit-recover: finish a kit update that was interrupted half way. Node builtins only.
 *
 * atlas-kit.mjs swaps a new kit in by renaming verified "<name>.new" files over the old ones.
 * Before the first rename it writes a journal, kit.pending: the target version and every file
 * to rename with its sha-256. If the process dies part way, some files are new and some old,
 * and the mix may not even load. Only the runner applies updates, so the runner runs this
 * before loading anything else from the kit (and atlas-kit.mjs before the next update): it renames each listed .new file that is still
 * there (if it still matches its hash), in the journal's order (the runner last), records the
 * version and removes the journal.
 *
 * It imports nothing from the kit, so a half-swapped kit cannot stop it from running.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const JOURNAL = 'kit.pending';

/** Replay a leftover journal in `dir`. Returns what it did, or null when there was nothing to do.
 *  `minAgeMs` leaves a journal younger than that alone (an update that may still be running). */
export function recoverKit(dir = path.dirname(fileURLToPath(import.meta.url)), { minAgeMs = 0 } = {}) {
  const file = path.join(dir, JOURNAL);
  let journal;
  try {
    // With no age limit, recover immediately even if the filesystem's fractional mtime
    // is ahead of Date.now()'s whole milliseconds, or the clock has moved backwards.
    if (minAgeMs > 0 && Date.now() - fs.statSync(file).mtimeMs < minAgeMs) return null;
    journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    // An unreadable journal names nothing to finish; the next update starts afresh.
    fs.rmSync(file, { force: true });
    return { version: null, renamed: [], failed: ['kit.pending'], stuck: [] };
  }
  const renamed = [];
  const failed = []; // a staged file that no longer matches: dropped, so the next check fetches it again
  const stuck = []; // a rename that failed (a locked file on Windows): the journal stays, to try again
  for (const name of journal.order ?? []) {
    const hash = journal.files?.[name];
    if (path.basename(name) !== name || !hash) continue; // names, never paths
    const staged = path.join(dir, `${name}.new`);
    let body;
    try {
      body = fs.readFileSync(staged);
    } catch {
      continue; // renamed before the interruption
    }
    if (createHash('sha256').update(body).digest('hex') !== hash) {
      fs.rmSync(staged, { force: true });
      failed.push(name);
      continue;
    }
    try {
      fs.renameSync(staged, path.join(dir, name));
      renamed.push(name);
    } catch {
      stuck.push(name);
    }
  }
  if (stuck.length) return { version: null, renamed, failed, stuck };
  // Only a complete swap gets the new version; otherwise the next check updates again.
  const done = !failed.length && /^[0-9a-f]{12}$/.test(String(journal.version));
  if (done) {
    if (journal.manifest) fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify(journal.manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'kit-version'), `${journal.version}\n`);
  }
  fs.rmSync(file, { force: true });
  return { version: done ? journal.version : null, renamed, failed, stuck };
}
