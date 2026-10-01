#!/usr/bin/env node
/*
 * atlas-history: send your own Claude Code and Codex chat history to Atlas,
 * where only you can search it. One file, no dependencies, Node 18+.
 *
 *   node atlas-history.mjs import            # everything new since the last run
 *   node atlas-history.mjs import --limit 20 # just the 20 most recent files
 *   node atlas-history.mjs import --dry-run  # parse only; print what would go
 *   node atlas-history.mjs import --source codex --since 2026-09-01 --full
 *
 * It streams each transcript line by line and keeps only what a person said and
 * what the assistant answered: no tool calls, tool output, thinking or files.
 * Obvious secrets are replaced before anything leaves this machine. Progress is
 * remembered per file as a byte offset, so a re-run sends only new lines.
 *
 * Config is the runner's: ~/.atlas/agent.json (url, key) or ATLAS_URL / ATLAS_KEY.
 * The key stands for the person who made it, and that person owns the history.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEXT_MAX = 8000;
const LINE_MAX = 16 * 1024 * 1024; // a longer line is a pasted blob or tool dump; skip it
const FLUSH_MSGS = 200;
const FLUSH_BYTES = 600_000;

// ------------------------------------------------------------ cleaning

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,})/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|vc[pikra]_[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\batlas_[A-Za-z0-9_-]{30,}|\b(?:prod|dev|preview):[a-z0-9-]+\|[A-Za-z0-9+/=_-]{20,}/g, // Atlas device keys, Convex deploy keys
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]{3,}@/gi, // user:password@ in URLs
  /\b([A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*\s*["']?\s*[:=]\s*["']?)[^\s"'`,;)}\]]{8,}/gi,
  /(?<![\w/.-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}(?![\w/.-])/g, // any long mixed-case token
];
const BLOB = /(?:data:[\w/+.-]+;base64,)?[A-Za-z0-9+/_-]{200,}={0,2}/g;

export function clean(text) {
  let n = 0;
  let t = text;
  SECRETS.forEach((re, i) => {
    t = t.replace(re, (...m) => {
      n++;
      return i === 6 || i === 7 ? `${m[1]}[redacted]${i === 6 ? '@' : ''}` : i === 5 ? `${m[1]} [redacted]` : '[redacted]';
    });
  });
  t = t.replace(BLOB, '[blob]').trim();
  if (t.length > TEXT_MAX) t = t.slice(0, 6000) + '\n[… cut …]\n' + t.slice(-1500);
  return { text: t, redacted: n };
}

// What the tools inject into the user's turn: not something the person typed.
const INJECTED = /^\s*(?:<(?![a-z]*pasted)[a-z]+[_-][a-z_-]*[\s>]|<(?:bash|ide|INSTRUCTIONS)|Caveat: The messages below|\[Request interrupted|# AGENTS\.md instructions|# Files mentioned by the user|The following is the Codex agent history|This session is being continued from a previous conversation)/;

// ------------------------------------------------------------ the two formats

/** Claude Code: ~/.claude/projects/<project>/<session>.jsonl. One content block per line. */
function claudeLine(o, st) {
  if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta || o.isCompactSummary) return null;
  st.cwd ||= o.cwd;
  st.branch ||= o.gitBranch;
  const c = o.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n') : '';
  if (!text.trim() || o.message?.model === '<synthetic>') return null;
  return { role: o.type, text, at: Date.parse(o.timestamp) };
}

/** Codex: ~/.codex/sessions/Y/M/D/rollout-*.jsonl. First line is session_meta; messages are response_items. */
function codexLine(o, st) {
  const p = o.payload;
  if (!p) return null;
  if (o.type === 'session_meta') {
    if (st.meta) return null; // a later session_meta is a forked or resumed thread's own header
    st.meta = true;
    st.id = p.id || p.session_id || st.id;
    st.cwd = p.cwd;
    st.branch = p.git?.branch;
    st.startedAt = Date.parse(p.timestamp) || undefined;
    if (p.source?.subagent || p.parent_thread_id) st.skip = true; // a helper's side conversation, not yours
    return null;
  }
  if (o.type !== 'response_item' || p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) return null;
  const text = (p.content || []).filter((b) => typeof b?.text === 'string').map((b) => b.text).join('\n\n');
  return text.trim() ? { role: p.role, text, at: Date.parse(o.timestamp) } : null;
}

const has = (buf, s) => buf.includes(s);
export const ADAPTERS = {
  claude: {
    dir: () => path.join(os.homedir(), '.claude', 'projects'),
    wanted: (f) => f.endsWith('.jsonl') && !f.includes(`${path.sep}subagents${path.sep}`),
    id: (f) => path.basename(f, '.jsonl'),
    // Cheap test on the raw bytes, so tool results (most of the file) are never parsed.
    maybe: (b) => (has(b, '"type":"user"') || has(b, '"type":"assistant"')) && (has(b, '"content":"') || has(b, '"type":"text"')) && !has(b, '"type":"tool_result"'),
    line: claudeLine,
  },
  codex: {
    dir: () => path.join(os.homedir(), '.codex', 'sessions'),
    wanted: (f) => /rollout-.*\.jsonl$/.test(f),
    id: (f) => path.basename(f, '.jsonl').replace(/^rollout-[\dT-]+-/, ''),
    maybe: (b) => has(b, '"type":"session_meta"') || (has(b, '"type":"message"') && (has(b, '"role":"user"') || has(b, '"role":"assistant"'))),
    line: codexLine,
  },
};

const titleOf = (text) => text.split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').trim()).find(Boolean)?.slice(0, 120);

/** One raw line -> { role, at, text } or null. `st` collects the session's id, cwd, branch, title. */
export function parseLine(source, buf, st) {
  const a = ADAPTERS[source];
  if (!a.maybe(buf)) return null;
  let o;
  try {
    o = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  const m = a.line(o, st);
  if (!m || !(m.at > 0)) return null;
  if (m.role === 'user' && INJECTED.test(m.text)) return null;
  const { text, redacted } = clean(m.text);
  if (!text) return null;
  st.redacted = (st.redacted || 0) + redacted;
  st.startedAt ||= m.at;
  if (m.role === 'user' && !st.title) st.title = titleOf(text);
  return { role: m.role, at: m.at, text };
}

// ------------------------------------------------------------ streaming

/** Complete lines of `file` from byte `start`: { line: Buffer | null (too long), end: offset after it }.
 *  A last line with no newline yet (being written) is left for next time. */
export async function* lines(file, start = 0) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    let pos = start;
    let carry = [];
    let carried = 0;
    let tooLong = false;
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) return;
      const data = chunk.subarray(0, bytesRead);
      let from = 0;
      for (;;) {
        const i = data.indexOf(10, from);
        if (i < 0) {
          const rest = data.subarray(from);
          if (!tooLong) {
            carry.push(Buffer.from(rest));
            carried += rest.length;
            if (carried > LINE_MAX) [carry, carried, tooLong] = [[], 0, true];
          }
          break;
        }
        const piece = data.subarray(from, i);
        const whole = tooLong || carried + piece.length > LINE_MAX ? null : carried ? Buffer.concat([...carry, piece]) : Buffer.from(piece);
        [carry, carried, tooLong] = [[], 0, false];
        from = i + 1;
        yield { line: whole, end: pos + from };
      }
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

// ------------------------------------------------------------ importing

/** Read one file from where we left off and hand batches to `send`.
 *  `entry` is this file's saved progress; it moves forward only after `send` succeeds. */
export async function importFile(source, file, entry, send) {
  const a = ADAPTERS[source];
  const st = entry.st || (entry.st = { id: a.id(file) });
  st.id ||= a.id(file);
  let batch = [];
  let bytes = 0;
  const stat = { messages: 0, redacted: 0, bytes: 0 };
  const flush = async (end) => {
    if (batch.length && !st.skip) {
      await send({ source, id: st.id, title: st.title || titleOf(batch[0].text), cwd: st.cwd, branch: st.branch, startedAt: st.startedAt || batch[0].at, from: entry.seq || 0, messages: batch });
      entry.seq = (entry.seq || 0) + batch.length;
      stat.messages += batch.length;
    }
    batch = [];
    bytes = 0;
    entry.offset = end;
  };
  let end = entry.offset || 0;
  for await (const { line, end: lineEnd } of lines(file, entry.offset || 0)) {
    end = lineEnd;
    if (st.skip) break;
    const m = line && parseLine(source, line, st);
    if (!m) continue;
    batch.push(m);
    bytes += m.text.length + 40;
    stat.bytes += m.text.length;
    if (batch.length >= FLUSH_MSGS || bytes >= FLUSH_BYTES) await flush(end);
  }
  await flush(end);
  stat.redacted = st.redacted || 0;
  st.redacted = 0;
  return stat;
}

function* walk(dir) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(dir, n.name);
    if (n.isDirectory()) yield* walk(p);
    else if (n.isFile()) yield p;
  }
}

// ------------------------------------------------------------ the command line

const argv = process.argv.slice(2);
const opt = (f, d) => (argv.includes(`--${f}`) ? argv[argv.indexOf(`--${f}`) + 1] : d);
const flag = (f) => argv.includes(`--${f}`);

function config() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json'), 'utf8'));
  } catch {
    /* environment only */
  }
  const url = (process.env.ATLAS_URL || file.url || '').replace(/\/+$/, '');
  const key = process.env.ATLAS_KEY || file.key || '';
  return { url, key };
}

async function post(cfg, sessions) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${cfg.url}/api/history`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({ sessions }),
        signal: AbortSignal.timeout(60_000),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && !data.error) return data.result;
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(data.error?.message || `HTTP ${res.status}`), { fatal: true });
      throw new Error(data.error?.message || `HTTP ${res.status}`);
    } catch (e) {
      if (e.fatal || attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt ** 2));
    }
  }
}

export async function run({ sources, limit, since, full, dry, concurrency, cfg, statePath, dirs = {}, log = console.log }) {
  const stateAll = (() => {
    try {
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch {
      return {};
    }
  })();
  const state = (stateAll[cfg.url || 'dry'] ||= {});
  const save = () => {
    if (dry) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath + '.tmp', JSON.stringify(stateAll));
    fs.renameSync(statePath + '.tmp', statePath);
  };

  let files = [];
  for (const source of sources) {
    const a = ADAPTERS[source];
    for (const f of walk(dirs[source] || a.dir())) {
      if (!a.wanted(f)) continue;
      const s = fs.statSync(f);
      if (since && s.mtimeMs < since) continue;
      files.push({ source, file: f, mtime: s.mtimeMs, size: s.size });
    }
  }
  files.sort((x, y) => y.mtime - x.mtime);
  if (limit) files = files.slice(0, limit);

  const total = { files: 0, sent: 0, messages: 0, redacted: 0, bytes: 0, sessions: 0 };
  const t0 = Date.now();
  let next = 0;
  let sinceSave = 0;
  const worker = async () => {
    while (next < files.length) {
      const { source, file, size } = files[next++];
      if (full) delete state[file];
      const entry = (state[file] ||= { offset: 0, seq: 0 });
      if (!dry && entry.offset >= size && !full) continue;
      const send = dry ? async () => {} : async (s) => {
        const [r] = await post(cfg, [s]);
        if (r.count !== s.from + s.messages.length) throw Object.assign(new Error(`the server holds ${r.count} messages of ${s.id} but this machine thinks ${s.from}; run again with --full`), { fatal: true });
      };
      const stat = await importFile(source, file, dry ? { ...entry } : entry, send);
      total.files++;
      total.messages += stat.messages;
      total.redacted += stat.redacted;
      total.bytes += stat.bytes;
      if (stat.messages) total.sessions++;
      if (!dry && ++sinceSave >= 10) [sinceSave] = [0, save()];
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    save();
  }
  total.seconds = (Date.now() - t0) / 1000;
  return total;
}

async function main() {
  const cmd = argv[0];
  if (cmd !== 'import') {
    console.log('usage: atlas-history.mjs import [--source claude|codex] [--limit N] [--since YYYY-MM-DD] [--full] [--dry-run]');
    process.exit(cmd ? 1 : 0);
  }
  const dry = flag('dry-run');
  const cfg = config();
  if (!dry && (!cfg.url || !cfg.key)) {
    console.error('Not configured: set ATLAS_URL and ATLAS_KEY, or pair this device first (~/.atlas/agent.json).');
    process.exit(1);
  }
  const want = opt('source');
  const t = await run({
    sources: want ? [want] : Object.keys(ADAPTERS),
    limit: Number(opt('limit')) || 0,
    since: opt('since') ? Date.parse(opt('since')) : 0,
    full: flag('full'),
    dry,
    concurrency: Number(opt('concurrency')) || 4,
    cfg,
    statePath: path.join(os.homedir(), '.atlas', 'history-state.json'),
  });
  console.log(`${dry ? 'would send' : 'sent'} ${t.messages} messages from ${t.sessions} sessions (${t.files} files read, ${(t.bytes / 1e6).toFixed(1)} MB of text, ${t.redacted} secrets redacted) in ${t.seconds.toFixed(1)}s`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().catch((e) => {
    console.error(`atlas-history: ${e.message}`);
    process.exit(1);
  });
}
