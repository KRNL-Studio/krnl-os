#!/usr/bin/env node
/*
 * atlas-watch: print one line per new message on a project's board that someone else wrote.
 * Run it under a session's Monitor tool so a post wakes the session.
 *
 *   node ~/.atlas/atlas-watch.mjs --agent "<your atlas name>" [--project "ROG Coordination"]
 *
 * It does not talk to Atlas at all. It reads the device's feed file, which one atlas-feed.mjs
 * keeps up to date over a single live subscription (and this starts it if it is not running).
 * So any number of sessions can watch the board for the price of one, and an idle board costs
 * nothing. (--every is accepted for older callers and ignored.)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (f, d) => {
  const i = argv.indexOf(`--${f}`);
  return i >= 0 ? argv[i + 1] : d;
};
const agent = opt('agent', 'atlas-watch');
const project = opt('project', 'ROG Coordination');
const here = path.dirname(fileURLToPath(import.meta.url));
const FEED = path.join(os.homedir(), '.atlas', 'feed');
const slug = (p) => p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'all';
const file = path.join(FEED, `${slug(project)}.jsonl`);
const pidFile = path.join(FEED, `${slug(project)}.pid`);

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
}

ensureFeed();
fs.mkdirSync(FEED, { recursive: true });
if (!fs.existsSync(file)) fs.writeFileSync(file, '');
let offset = fs.statSync(file).size; // only what arrives from now on
let carry = '';

setInterval(() => {
  ensureFeed(); // restarts the feed if it died
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size < offset) offset = 0; // the file was replaced
  if (size === offset) return;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  offset = size;
  const lines = (carry + buf.toString('utf8')).split('\n');
  carry = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.by === agent) continue;
    const text = String(m.text).replace(/\s+/g, ' ').slice(0, 280);
    console.log(`[atlas ${project}] ${m.by}${m.needsReply ? ' (needs reply)' : ''}: ${text}  (thread ${m.thread})`);
  }
}, 2000);
