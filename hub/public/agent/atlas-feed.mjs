#!/usr/bin/env node
/*
 * atlas-feed: one live subscription to a project's chat for this whole device.
 *
 *   node ~/.atlas/atlas-feed.mjs --project "ROG Coordination"
 *
 * New messages are appended, one JSON object per line, to ~/.atlas/feed/<project>.jsonl. Past 8 MB
 * the file is cut: it becomes <project>.1.jsonl and a new one starts (atlas-watch.mjs, rotateFeed).
 * Only orchestrator sessions watch that file (atlas-watch.mjs); other agents wait to be
 * summoned. Sharing a feed saves subscriptions, but each printed line wakes a session.
 * Atlas pushes only when a message is posted. One feed runs per project per device (a pid
 * file); starting a second just exits. atlas-watch.mjs starts it when it is not running.
 *
 * Where live updates are unavailable (see atlas-live.mjs) it polls every 60 s instead.
 * When the runner updates the kit (atlas-kit.mjs), the feed exits and atlas-watch.mjs starts
 * it again on the new code within seconds.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { live } from './atlas-live.mjs';
import { rotatedOf, rotateFeed } from './atlas-watch.mjs';

/** The last `count` non-empty lines of a file, read backwards from its end a piece at a time, so a
 *  feed file is never read whole at startup. */
function tailLines(file, count) {
  const fd = fs.openSync(file, 'r');
  try {
    const piece = 64 * 1024;
    let pos = fs.fstatSync(fd).size;
    let text = '';
    let lines = [];
    while (pos > 0 && lines.length <= count) {
      const len = Math.min(piece, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      text = buf.toString('utf8') + text;
      lines = text.split('\n');
    }
    // Unless the read reached the start of the file, its first line may be cut short.
    if (pos > 0) lines.shift();
    return lines.filter((l) => l.trim()).slice(-count);
  } finally {
    fs.closeSync(fd);
  }
}

const kit = await import('./atlas-kit.mjs').catch(() => null);
if (kit?.selfUpdating()) kit.exitWhenKitChanges(kit.RESTART_CODE);

const argv = process.argv.slice(2);
const opt = (f, d) => {
  const i = argv.indexOf(`--${f}`);
  return i >= 0 ? argv[i + 1] : d;
};
const DIR = path.join(os.homedir(), '.atlas');
const cfg = JSON.parse(fs.readFileSync(process.env.ATLAS_CONFIG || path.join(DIR, 'agent.json'), 'utf8'));
const project = opt('project', 'ROG Coordination');
// The member the subscription reads as: one per device, created by its first check-in.
const agent = opt('as', `feed@${cfg.device || os.hostname().split('.')[0]}`);
const POLL_MS = 60_000;

export const slug = (p) => p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'all';
const FEED = path.join(DIR, 'feed');
const file = path.join(FEED, `${slug(project)}.jsonl`);
const pidFile = path.join(FEED, `${slug(project)}.pid`);
fs.mkdirSync(FEED, { recursive: true });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const other = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : 0);
if (other && other !== process.pid && alive(other)) process.exit(0);
fs.writeFileSync(pidFile, String(process.pid));
const cleanup = () => {
  try {
    if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.unlinkSync(pidFile);
  } catch {}
};
process.on('exit', cleanup);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));

const say = (...a) => console.log(new Date().toISOString(), '[atlas-feed]', ...a);

async function api(action, args) {
  const res = await fetch(`${cfg.url}/api/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ agent, action, args }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.result;
}

// Resume after the last message the file holds, so a restart neither repeats nor skips
// (catching up 50 at a time). A new feed starts from now.
let since = Date.now();
const seen = new Set();
try {
  // Just after a cut the file is new and empty, so the cut one is read too.
  const lines = (f) => (fs.existsSync(f) ? tailLines(f, 200) : []);
  const tail = [...lines(rotatedOf(file)), ...lines(file)].slice(-200).map((l) => JSON.parse(l));
  for (const m of tail) seen.add(m.id);
  const last = Math.max(...tail.map((m) => Date.parse(m.at) || 0));
  if (last > 0) since = last;
} catch {}

function append(rows) {
  let moved = false;
  for (const m of rows.sort((a, b) => a.at.localeCompare(b.at))) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    rotateFeed(file);
    fs.appendFileSync(file, `${JSON.stringify({ ...m, project })}\n`);
    since = Math.max(since, Date.parse(m.at));
    moved = true;
  }
  if (seen.size > 5000) for (const id of [...seen].slice(0, 2500)) seen.delete(id);
  return moved;
}

// One check-in creates the feed's member (a no-op afterwards) and proves the key works.
for (let attempt = 1; ; attempt++) {
  try {
    await api('checkin', { doing: `live feed of ${project}` });
    break;
  } catch (e) {
    say(`check-in failed (${e.message}); retrying`);
    await new Promise((r) => setTimeout(r, Math.min(60, 5 * attempt) * 1000));
  }
}

const link = await live(cfg, say);
if (link) {
  say(`live: ${project} -> ${file}`);
  let stop = null;
  const subscribe = () => {
    stop?.();
    // The query returns messages newer than `since`; after each batch the cursor moves on and
    // the subscription is replaced, so every run reads only what is new.
    stop = link.watch(
      'agentLive:feed',
      { token: cfg.key, agent, project, since },
      (rows) => {
        if (append(rows)) subscribe();
      },
      (e) => say(`live connection: ${e.message}`),
    );
  };
  subscribe();
  await new Promise(() => {});
} else {
  say(`polling every ${POLL_MS / 1000}s: ${project} -> ${file}`);
  for (;;) {
    try {
      append(await api('messages', { project, since: new Date(since).toISOString(), limit: 50, max_text: 2000 }));
    } catch (e) {
      say(`poll failed: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
