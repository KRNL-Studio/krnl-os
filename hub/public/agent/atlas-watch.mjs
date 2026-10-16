#!/usr/bin/env node
/*
 * atlas-watch: wake an orchestrator only when addressed or a joined thread gets a reply.
 * Only orchestrators keep this running under Monitor. Other agents finish and stop;
 * a person's @mention summons a fresh run through atlas-runner.mjs on their device.
 *
 *   node ~/.atlas/atlas-watch.mjs --agent "<atlas name>" --role orchestrator [--project "ROG Coordination"]
 *
 * --all prints every other author's post. --digest 15m (or 1h) batches all new messages,
 * with addressed messages still printed immediately; --digest-only suppresses those wakes.
 * Otherwise catch up with atlas_messages at the next check-in. --every is ignored.
 * This reads the device's shared feed file, starting atlas-feed.mjs if needed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';

const PIECE = 1024 * 1024;
/** Each complete line of the file between two byte offsets, read a piece at a time. `carry` is text
 *  already read before `start` that ends a line; the unfinished last line is returned for the next read. */
export function eachLine(file, start, end, onLine, carry = '') {
  if (end <= start) return carry;
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8');
  try {
    for (let pos = start; pos < end; ) {
      const len = Math.min(PIECE, end - pos);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      pos += len;
      const lines = (carry + decoder.write(buf)).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    }
  } finally {
    fs.closeSync(fd);
  }
  return carry;
}

/** A feed file is cut once it passes this size (AG-17): it becomes <name>.1.jsonl, replacing the one
 *  before, and a new file starts. So a device keeps at most about twice this per project. */
export const FEED_MAX_BYTES = 8 * 1024 * 1024;
export const rotatedOf = (file) => file.replace(/\.jsonl$/, '') + '.1.jsonl';

/** Cut the feed file if it has grown past `max`. The feed calls this before it appends. */
export function rotateFeed(file, max = FEED_MAX_BYTES) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return false;
  }
  if (size < max) return false;
  fs.renameSync(file, rotatedOf(file));
  return true;
}

/** Read what was added to a feed file since `at` ({ino, offset, carry}), across a cut: the rest of the
 *  file that was cut is read first, then the new file from its start. Returns where to read from next. */
export function follow(file, at, onLine) {
  let { ino, offset, carry } = at;
  // The rest of the file that was cut, if it is the one being read.
  const rest = () => {
    try {
      const old = fs.statSync(rotatedOf(file));
      if (old.ino === ino && old.size > offset) {
        carry = eachLine(rotatedOf(file), offset, old.size, onLine, carry);
        offset = old.size;
      }
    } catch {}
  };
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    rest(); // cut, and nothing written since
    return { ino, offset, carry };
  }
  if (ino !== undefined && st.ino !== ino) {
    rest();
    if (carry.trim()) onLine(carry);
    offset = 0;
    carry = '';
  } else if (st.size < offset) {
    offset = 0;
    carry = '';
  }
  if (st.size > offset) carry = eachLine(file, offset, st.size, onLine, carry);
  return { ino: st.ino, offset: Math.max(offset, st.size), carry };
}

/** Decide without changing the caller's thread set, including when seeding from old rows. */
export function watchDecision(m, { agent, threads = new Set(), role, all = false }) {
  const own = m.by === agent;
  const mentioned = (m.mentions ?? []).includes(agent);
  const join = !!m.thread && (own || mentioned);
  const reply = !!m.thread && m.id !== m.thread && threads.has(m.thread);
  const question = role === 'orchestrator' && m.needsReply && !(m.mentions ?? []).length;
  return { join, wake: !own && !!(all || mentioned || reply || question) };
}

export function digestInterval(value) {
  const match = /^(\d+)([mh])$/.exec(value);
  const ms = match ? Number(match[1]) * (match[2] === 'h' ? 3_600_000 : 60_000) : 0;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('--digest must be a positive interval such as 15m or 1h');
  return ms;
}

const messageLine = (m) => `${m.by}${m.needsReply ? ' (needs reply)' : ''}: ${String(m.text ?? '').replace(/\s+/g, ' ').slice(0, 280)}  (thread ${m.thread})`;

/** Keep only the first 40 lines, so a busy board cannot grow the digest without bound. */
export function batchDigest(batch, m) {
  return batch.lines.length < 40
    ? { lines: [...batch.lines, messageLine(m)], more: batch.more }
    : { lines: batch.lines, more: batch.more + 1 };
}

export function formatDigest(batch, project) {
  if (!batch.lines.length) return '';
  return [`[atlas ${project}] digest (${batch.lines.length + batch.more} messages)`, ...batch.lines, ...(batch.more ? [`+${batch.more} more`] : [])].join('\n') + '\n';
}

export function watch(argv = process.argv.slice(2)) {
  const opt = (f, d) => {
    const i = argv.indexOf(`--${f}`);
    return i >= 0 ? argv[i + 1] : d;
  };
  const agent = opt('agent', 'atlas-watch');
  const project = opt('project', 'ROG Coordination');
  const digest = argv.includes('--digest') ? digestInterval(opt('digest', '')) : 0;
  const digestOnly = argv.includes('--digest-only');
  if (digestOnly && !digest) throw new Error('--digest-only requires --digest');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const FEED = path.join(os.homedir(), '.atlas', 'feed');
  const slug = (p) => p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'all';
  const file = path.join(FEED, `${slug(project)}.jsonl`);
  const pidFile = path.join(FEED, `${slug(project)}.pid`);
  const threads = new Set();
  const options = { agent, threads, role: opt('role'), all: !digest && argv.includes('--all') };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Start the device's feed for this project unless one is already running. */
  function ensureFeed() {
    const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : 0);
    if (pid && alive(pid)) return;
    fs.mkdirSync(FEED, { recursive: true });
    const out = fs.openSync(path.join(FEED, `${slug(project)}.log`), 'a');
    spawn(process.execPath, [path.join(here, 'atlas-feed.mjs'), '--project', project], { detached: true, stdio: ['ignore', out, out] }).unref();
    fs.closeSync(out);
  }

  ensureFeed();
  fs.mkdirSync(FEED, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  // Remember participation before starting at the end; never print the old messages. The files are read in
  // pieces and cut at FEED_MAX_BYTES, so a feed that has run for months is never held whole in memory.
  const remember = (line) => {
    try {
      const m = JSON.parse(line);
      if (watchDecision(m, options).join) threads.add(m.thread);
    } catch {}
  };
  try {
    eachLine(rotatedOf(file), 0, fs.statSync(rotatedOf(file)).size, remember);
  } catch {}
  let at = follow(file, { offset: 0, carry: '' }, remember);
  let batch = { lines: [], more: 0 };
  let nextDigest = Date.now() + digest;

  return setInterval(() => {
    ensureFeed(); // restarts the feed if it died
    {
      const handle = (line) => {
        if (!line.trim()) return;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        const decision = watchDecision(m, options);
        if (decision.join) threads.add(m.thread);
        const now = decision.wake && !digestOnly;
        if (now) console.log(`[atlas ${project}] ${messageLine(m)}`);
        // The digest skips the agent's own posts and anything that already woke it.
        else if (digest && m.by !== agent) batch = batchDigest(batch, m);
      };
      at = follow(file, at, handle);
    }
    if (digest && Date.now() >= nextDigest) {
      const block = formatDigest(batch, project);
      if (block) process.stdout.write(block);
      batch = { lines: [], more: 0 };
      nextDigest = Date.now() + digest;
    }
  }, 2000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    watch();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
