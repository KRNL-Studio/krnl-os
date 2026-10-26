#!/usr/bin/env node
/*
 * atlas-history: send your own Claude Code and Codex chat history to Atlas,
 * where only you can search it. One file, no dependencies, Node 18+.
 *
 *   node atlas-history.mjs import            # everything new since the last run
 *   node atlas-history.mjs import --limit 20 # just the 20 most recent files
 *   node atlas-history.mjs import --dry-run  # parse only; print what would go
 *   node atlas-history.mjs import --source codex --since 2026-09-01 --full
 *   node atlas-history.mjs import --file ~/Downloads/data-export.zip   # claude.ai or ChatGPT export
 *   node atlas-history.mjs watch             # keep importing as new lines arrive, and label sessions once they have been quiet 10 minutes
 *   node atlas-history.mjs reproject         # group worktrees under their repo, for data imported earlier
 *   node atlas-history.mjs label             # summaries and labels (your Claude; Jev checks them if you have a key)
 *   node atlas-history.mjs set-typesafe-key  # reads a TypeSafe key for Jev from stdin into agent.json (mode 600)
 *
 * It streams each transcript line by line and keeps only what a person said and
 * what the assistant answered: no tool calls, tool output, thinking or files.
 * Obvious secrets are replaced before anything leaves this machine. Progress is
 * remembered per file as a byte offset, so a re-run sends only new lines.
 *
 * Config is the runner's: ~/.atlas/agent.json (url, key) or ATLAS_URL / ATLAS_KEY.
 * The key stands for the person who made it, and that person owns the history.
 *
 * `watch` restarts itself on new code when the runner updates the kit (atlas-kit.mjs):
 * between passes, never in the middle of an import or a labelling round.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { clean, TEXT_MAX } from './atlas-redact.mjs';

export { clean, TEXT_MAX };
const LINE_MAX = 16 * 1024 * 1024; // bounded memory; larger transcript lines fail visibly
const FLUSH_MSGS = 200;
const FLUSH_BYTES = 600_000;
const UPLOAD_BYTES = 2 * 1024 * 1024;

// Secrets are taken out by atlas-redact.mjs, the same rules KRNL OS runs again when the messages arrive.

// What the tools inject into the user's turn: not something the person typed.
const INJECTED = /^\s*(?:<(?![a-z]*pasted)[a-z]+[_-][a-z_-]*[\s>]|<(?:bash|ide|INSTRUCTIONS)|Caveat: The messages below|\[Request interrupted|\[atlas-history-writer\]|# AGENTS\.md instructions|# Files mentioned by the user|The following is the Codex agent history|This session is being continued from a previous conversation)/;

/** A few injected wrappers still carry what the person said (an IDE request, an answer to a question, a spoken request): keep that part. */
export function unwrap(text) {
  const req = /^\s*#\s*(?:Files mentioned by the user|Context from my IDE setup)[\s\S]*?\n##\s*My request(?: for Codex)?:\s*\n([\s\S]*)$/.exec(text);
  if (req) return req[1];
  if (/^\s*<send_user_message_question_reply>/.test(text)) {
    try {
      const items = JSON.parse(text.replace(/^\s*<send_user_message_question_reply>/, '').replace(/<\/send_user_message_question_reply>\s*$/, '').trim());
      return items.map((x) => `${x.question ? `Q: ${x.question}\n` : ''}A: ${x.answer}`).join('\n\n');
    } catch {
      return text;
    }
  }
  if (/^\s*<realtime_delegation>/.test(text)) {
    const tag = (n) => new RegExp(`<${n}>([\\s\\S]*?)</${n}>`).exec(text)?.[1].trim();
    return (/<source>/.test(text) ? tag('transcript_delta') : tag('input')) || '';
  }
  return text;
}

// ------------------------------------------------------------ the two formats

/** Claude Code: ~/.claude/projects/<project>/<session>.jsonl. One content block per line. */
function claudeLine(o, st) {
  if ((o.type !== 'user' && o.type !== 'assistant') || (o.isSidechain && !st.automated) || o.isMeta || o.isCompactSummary) return null;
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
    // A helper agent's thread: kept, tagged automated and tied to its parent. Its first lines are a copy of the parent's history, so only lines from its own start count.
    if (p.source?.subagent || p.parent_thread_id) Object.assign(st, { automated: true, parent: p.parent_thread_id || p.forked_from_id, from: p.subagent_history_start_ordinal || 0 });
    else if (p.source === 'exec') st.automated = true; // `codex exec` runs
    return null;
  }
  if (o.type !== 'response_item' || p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant') || o.ordinal < (st.from || 0)) return null;
  const text = (p.content || []).filter((b) => typeof b?.text === 'string').map((b) => b.text).join('\n\n');
  return text.trim() ? { role: p.role, text, at: Date.parse(o.timestamp) } : null;
}

// Claude Desktop keeps its own sessions here; its Code tab writes transcripts to ~/.claude/projects like the CLI.
const DESKTOP = [path.join(os.homedir(), '.config', 'Claude'), path.join(os.homedir(), 'Library', 'Application Support', 'Claude'), path.join(process.env.APPDATA || '', 'Claude')];
const has = (buf, s) => buf.includes(s);
export const ADAPTERS = {
  claude: {
    dirs: () => [path.join(os.homedir(), '.claude', 'projects'), ...DESKTOP.map((d) => path.join(d, 'local-agent-mode-sessions'))],
    wanted: (f) => f.endsWith('.jsonl') && (!f.includes('local-agent-mode-sessions') || f.includes(`${path.sep}.claude${path.sep}projects${path.sep}`)),
    id: (f) => path.basename(f, '.jsonl'),
    // A subagent's transcript lives in <session>/subagents/: automated, and tied to the session that spawned it.
    meta: (f) => (f.includes(`${path.sep}subagents${path.sep}`) ? { automated: true, parent: path.basename(path.dirname(path.dirname(f))) } : {}),
    // Cheap test on the raw bytes, so tool results (most of the file) are never parsed.
    maybe: (b) => (has(b, '"type":"user"') || has(b, '"type":"assistant"')) && (has(b, '"content":"') || has(b, '"type":"text"')) && !has(b, '"type":"tool_result"'),
    line: claudeLine,
  },
  codex: {
    dirs: () => [path.join(os.homedir(), '.codex', 'sessions')],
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
  if (m.role === 'user') m.text = unwrap(m.text);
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

// Automated sessions (`codex exec` runs, helper agents) can write thousands of lines an hour, and
// an always-on watcher used to send every one. For them only the task (the first message) and the
// last answer once the session has gone quiet are sent: enough to tie them to their parent and say
// how they ended, at a sliver of the cost.
export const QUIET_MS = 10 * 60_000;

/** Read one file from where we left off and hand batches to `send`.
 *  `entry` is this file's saved progress; it moves forward only after `send` succeeds.
 *  `quiet`: the file has not changed for QUIET_MS (an automated session's last answer is due). */
export async function importFile(source, file, entry, send, { quiet = false } = {}) {
  const a = ADAPTERS[source];
  const st = entry.st || (entry.st = { id: a.id(file) });
  st.id ||= a.id(file);
  Object.assign(st, a.meta?.(file));
  let batch = [];
  let bytes = 0;
  const stat = { messages: 0, redacted: 0, bytes: 0 };
  const flush = async (end) => {
    if (batch.length) {
      await send({ source, id: st.id, project: projectOf(st.cwd), parent: st.parent, automated: st.automated, title: st.title || titleOf(batch[0].text), cwd: st.cwd, branch: st.branch, startedAt: st.startedAt || batch[0].at, from: entry.seq || 0, messages: batch });
      entry.seq = (entry.seq || 0) + batch.length;
      stat.messages += batch.length;
    }
    batch = [];
    bytes = 0;
    entry.offset = end;
  };
  let end = entry.offset || 0;
  for await (const { line, end: lineEnd } of lines(file, entry.offset || 0)) {
    if (!line) throw new Error(`Transcript line exceeds ${LINE_MAX} bytes: ${file}. Inspect or split it before importing. Progress has not advanced past that line.`);
    const previousEnd = end;
    end = lineEnd;
    const m = parseLine(source, line, st);
    if (!m) continue;
    if (st.automated && (entry.seq || 0) + batch.length > 0) {
      // Past the task: remember the latest answer, send it when the session goes quiet.
      if (m.role === 'assistant') entry.last = m;
      continue;
    }
    const messageBytes = Buffer.byteLength(JSON.stringify(m), 'utf8');
    if (messageBytes > UPLOAD_BYTES - 4096) throw new Error('A serialized history message exceeds the upload limit; split it before importing. Progress has not advanced.');
    if (batch.length && bytes + messageBytes > UPLOAD_BYTES - 4096) await flush(previousEnd);
    batch.push(m);
    bytes += messageBytes + 1;
    stat.bytes += Buffer.byteLength(m.text, 'utf8');
    if (batch.length >= FLUSH_MSGS || bytes >= FLUSH_BYTES) await flush(end);
  }
  const finalAnswer = st.automated && quiet && entry.last;
  if (finalAnswer) batch.push(finalAnswer);
  await flush(end);
  // Keep the pending answer on a failed upload. Its transcript offset may already
  // be at EOF, so deleting it before acknowledgment would lose it permanently.
  if (finalAnswer) delete entry.last;
  stat.redacted = st.redacted || 0;
  st.redacted = 0;
  return stat;
}

// ------------------------------------------------------------ account exports (claude.ai, ChatGPT)

/** The conversations.json files inside an export .zip (stored or deflated), without any zip library. */
export function zipEntries(buf, want = /(^|\/)conversations(-\d+)?\.json$/) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const out = [];
  for (let n = buf.readUInt16LE(e + 10), p = buf.readUInt32LE(e + 16); n > 0; n--) {
    const [method, size, local, nameLen, extraLen, commentLen] = [buf.readUInt16LE(p + 10), buf.readUInt32LE(p + 20), buf.readUInt32LE(p + 42), buf.readUInt16LE(p + 28), buf.readUInt16LE(p + 30), buf.readUInt16LE(p + 32)];
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!want.test(name)) continue;
    const data = buf.subarray(local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28) + size);
    out.push({ name, data: method === 0 ? data : zlib.inflateRawSync(data) });
  }
  return out;
}

const blocks = (c) => (Array.isArray(c) ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n') : '');

/** One conversation from an export, as { source, id, title, startedAt, messages: [{ role, at, text }] }, or null. */
export function exportConversation(c) {
  const msgs = [];
  if (Array.isArray(c.chat_messages)) {
    // claude.ai
    for (const m of c.chat_messages) msgs.push({ role: m.sender === 'human' ? 'user' : m.sender === 'assistant' ? 'assistant' : null, at: Date.parse(m.created_at), text: blocks(m.content) || m.text || '' });
    return pack('claude.ai', c.uuid, c.name, Date.parse(c.created_at), msgs);
  }
  if (c.mapping && typeof c.mapping === 'object') {
    // ChatGPT: a tree of nodes; follow the branch that was kept, from the last message back to the root.
    const chain = [];
    for (let id = c.current_node || Object.keys(c.mapping).find((k) => !c.mapping[k].children?.length); id && c.mapping[id]; id = c.mapping[id].parent) chain.unshift(c.mapping[id].message);
    for (const m of chain) {
      if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
      const parts = m.content?.content_type === 'text' || m.content?.content_type === 'multimodal_text' ? (m.content.parts || []).filter((x) => typeof x === 'string').join('\n\n') : '';
      msgs.push({ role: m.author?.role === 'user' || m.author?.role === 'assistant' ? m.author.role : null, at: (m.create_time || c.create_time || 0) * 1000, text: parts });
    }
    return pack('chatgpt', c.conversation_id || c.id, c.title, (c.create_time || 0) * 1000, msgs);
  }
  return null;
}

function pack(source, id, title, startedAt, msgs) {
  const messages = [];
  const st = {};
  for (const m of msgs) {
    if (!m.role || !m.text?.trim()) continue;
    const { text } = clean(m.text);
    if (text) messages.push({ role: m.role, at: m.at > 0 ? m.at : startedAt || Date.now(), text });
  }
  // The title is sent like a message, so it is cleaned the same way.
  st.title = clean(title?.trim() ?? '').text || titleOf(messages.find((m) => m.role === 'user')?.text || messages[0]?.text || '');
  return id && messages.length ? { source, id: String(id), title: st.title, project: source, startedAt: startedAt > 0 ? startedAt : messages[0].at, from: 0, messages } : null;
}

/** Send every conversation in an export file (.zip, or conversations.json itself). */
export async function importExport(file, send) {
  const raw = fs.readFileSync(file);
  const parts = file.endsWith('.json') ? [{ data: raw }] : zipEntries(raw);
  if (!parts.length) throw new Error('no conversations.json in that file; is it a claude.ai or ChatGPT export?');
  const total = { sessions: 0, messages: 0 };
  for (const { data } of parts) {
    for (const c of JSON.parse(data.toString('utf8'))) {
      const conv = exportConversation(c);
      if (!conv) continue;
      for (const batch of historyBatches(conv)) await send(batch);
      total.sessions++;
      total.messages += conv.messages.length;
    }
  }
  return total;
}

/** Serialized-byte-bounded account-export batches; each message remains whole. */
export function* historyBatches(session) {
  for (let index = 0; index < session.messages.length; ) {
    const batch = { ...session, from: (session.from || 0) + index, messages: [] };
    let bytes = Buffer.byteLength(JSON.stringify({ sessions: [batch] }), 'utf8');
    while (index < session.messages.length && batch.messages.length < FLUSH_MSGS) {
      const message = session.messages[index];
      const needed = Buffer.byteLength(JSON.stringify(message), 'utf8') + (batch.messages.length ? 1 : 0);
      if (bytes + needed > UPLOAD_BYTES) {
        if (!batch.messages.length) throw new Error('A serialized history message exceeds the upload limit; split it before importing');
        break;
      }
      batch.messages.push(message); bytes += needed; index++;
    }
    yield batch;
  }
}

// ------------------------------------------------------------ which project a folder belongs to

const repoCache = new Map();
const CONTAINERS = new Set(['coding', 'code', 'projects', 'src', 'dev', 'repos', 'repositories', 'developer', 'github', 'work', 'workspace']);
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The name of the repo whose .git is at `root` (or, for a linked worktree, the main repo it points back to). */
function repoName(root) {
  let git = path.join(root, '.git');
  try {
    if (fs.statSync(git).isFile()) {
      // A linked worktree: ".git" holds "gitdir: <main>/.git/worktrees/<name>".
      const dir = /gitdir:\s*(.+)/.exec(fs.readFileSync(git, 'utf8'))?.[1].trim() ?? '';
      const main = dir.split(/[\\/]\.git[\\/]worktrees[\\/]/)[0];
      if (main && main !== dir) return repoName(main);
    }
    const url = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(fs.readFileSync(path.join(git, 'config'), 'utf8'))?.[1];
    const fromRemote = url && /([^/:\\]+?)(?:\.git)?\/?$/.exec(url)?.[1];
    return fromRemote || path.basename(root);
  } catch {
    return path.basename(root);
  }
}

/** The project a working folder belongs to: its repo (worktrees and subfolders fold into the main repo), else "General". */
export function projectOf(cwd, home = os.homedir()) {
  if (!cwd) return 'General';
  const p = cwd.replace(/[\\/]+$/, '') || '/';
  if (repoCache.has(p)) return repoCache.get(p);
  const out = resolveProject(p, home);
  repoCache.set(p, out);
  return out;
}

function resolveProject(p, home) {
  // Claude Code's own worktrees live inside the repo: <repo>/.claude/worktrees/<name>.
  const wt = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]/.exec(p);
  if (wt) return projectOf(wt[1], home);
  // Scratch places that are not a project: Claude and Codex app workspaces.
  if (/[\\/](?:\.config[\\/]Claude|Application Support[\\/]Claude|Documents[\\/]Codex)[\\/]/.test(p + '/')) return 'General';
  // A real folder: walk up to the nearest repo.
  for (let d = p; isDir(d) && d.length > 1; d = path.dirname(d)) {
    // A stray .git in home, /tmp or a folder of repos does not make that folder a project.
    if (d === home || path.dirname(d) === d || /^\/(?:tmp|var\/tmp)$/.test(d) || CONTAINERS.has(path.basename(d).toLowerCase())) break;
    if (fs.existsSync(path.join(d, '.git'))) return repoName(d);
  }
  if (p === home || p === '/' || (isDir(p) && path.dirname(p) === home) || !p.includes('/') && !p.includes('\\')) return 'General';
  // Folders that are gone (deleted worktrees): <container>/<repo>[-suffix]/...
  const parts = p.split(/[\\/]/);
  const at = parts.findIndex((x) => CONTAINERS.has(x.toLowerCase()));
  if (at >= 0 && parts[at + 1]) {
    const dir = parts.slice(0, at + 1).join('/') || '/';
    let name = parts[at + 1];
    // "atlas-fix" beside an existing "atlas" is a worktree of it.
    try {
      const siblings = fs.readdirSync(dir).filter((n) => name.startsWith(n + '-') && isDir(path.join(dir, n)) && fs.existsSync(path.join(dir, n, '.git')));
      if (!isDir(path.join(dir, name)) && siblings.length) name = siblings.sort((a, b) => b.length - a.length)[0];
    } catch {
      /* container not here (another machine) */
    }
    const root = path.join(dir, name);
    return isDir(root) && fs.existsSync(path.join(root, '.git')) ? repoName(root) : name;
  }
  if (/^(?:\/tmp|\/var\/tmp|\/private\/tmp|\/var\/folders)(?:[\\/]|$)/.test(p) || p.startsWith(os.tmpdir())) return 'General';
  return 'General'; // a folder that is not in any repo
}

/** The first working folder and the session id found in a transcript, read from its first lines. */
export async function sessionFolder(source, file) {
  const a = ADAPTERS[source];
  const st = { id: a.id(file), ...a.meta?.(file) };
  let n = 0;
  for await (const { line } of lines(file, 0)) {
    if (line && (line.includes('"cwd"'))) {
      try {
        const o = JSON.parse(line.toString('utf8'));
        const cwd = o.cwd || o.payload?.cwd;
        if (cwd) return { id: source === 'codex' ? o.payload?.id || o.payload?.session_id || st.id : st.id, cwd };
      } catch {
        /* a long or odd line */
      }
    }
    if (++n > 400) break;
  }
  return null;
}

/** Re-derive every imported session's project from its folder: for data imported before projects followed repos. */
export async function reproject({ cfg, sources, concurrency = 4, dirs = {}, log = console.log }) {
  const todo = [];
  for (const source of sources) for (const d of dirs[source] ? [dirs[source]] : ADAPTERS[source].dirs()) for (const f of walk(d)) if (ADAPTERS[source].wanted(f)) todo.push([source, f]);
  const stat = { sessions: 0, changed: 0, projects: new Set() };
  let i = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < todo.length) {
      const [source, file] = todo[i++];
      const found = await sessionFolder(source, file);
      if (!found) continue;
      const project = projectOf(found.cwd);
      stat.sessions++;
      stat.projects.add(project);
      for (let from = 0, r; from !== null; from = r.next) {
        r = await api(cfg, 'reproject', { reproject: { source, id: found.id, project, fromSeq: from } });
        if (r.changed) stat.changed++;
      }
    }
  }));
  log(`${stat.sessions} sessions in ${stat.projects.size} projects, ${stat.changed} moved`);
  return stat;
}

export async function api(cfg, op, body) {
  const res = await fetch(`${cfg.url}/api/history`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` }, body: JSON.stringify({ op, ...body }), signal: AbortSignal.timeout(120_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.result;
}

function* walk(dir) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`Cannot read history directory ${dir}: ${error.message}`);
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

const configPath = () => process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json');

function config() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    /* environment only */
  }
  const url = (process.env.ATLAS_URL || file.url || '').replace(/\/+$/, '');
  const key = process.env.ATLAS_KEY || file.key || '';
  return { url, key, typesafeKey: file.typesafeKey };
}

/** Jev's key: TYPESAFE_API_KEY, or "typesafeKey" in agent.json. Read afresh each time, so a key set while the watcher runs is used. */
const jevKey = () => process.env.TYPESAFE_API_KEY || config().typesafeKey || '';

/** A line from stdin. From a terminal nothing typed is shown; piped input is read whole. */
async function secretFromStdin(prompt) {
  const input = process.stdin;
  if (!input.isTTY) {
    let text = '';
    for await (const chunk of input) text += chunk;
    return text;
  }
  // Echo goes off and the reader is listening before the prompt shows, so a key typed or pasted the moment it
  // appears is never echoed.
  input.setRawMode(true);
  return await new Promise((resolve, reject) => {
    let text = '';
    const done = (fn) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write('\n');
      fn();
    };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done(() => resolve(text));
        if (ch === '\u0003') return done(() => reject(new Error('Cancelled; nothing changed.')));
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
    };
    input.on('data', onData);
    input.resume();
    process.stderr.write(prompt);
  });
}

/** Which file a path names now (device and inode), or null when there is none. */
function fileAt(file) {
  try {
    const st = fs.lstatSync(file);
    return `${st.dev}:${st.ino}`;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The config as an object, and which file it came from, or an error that names the file and never quotes it: it
 *  may hold keys. A link is refused, also one swapped in after the check: the file is opened without following one. */
function readConfig(file) {
  const link = `${file} is a link. Point ATLAS_CONFIG at the file itself; nothing changed.`;
  let text;
  let from;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(link);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(`${file} is not a file; nothing changed.`);
      from = `${st.dev}:${st.ino}`;
      text = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { value: {}, from: null };
    if (error.code === 'ELOOP') throw new Error(link);
    throw error.code ? new Error(`Cannot read ${file} (${error.code}); nothing changed.`) : error;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; nothing changed.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} does not hold a settings object; nothing changed.`);
  return { value, from };
}

/** Keep your TypeSafe key on this device, for Jev to check labels. It never leaves the machine except to TypeSafe,
 *  is never an argument (so it stays out of shell history and process lists) and is never printed. The new config is
 *  written in full to a file only this call can have made, readable by you alone from the start, and renamed into
 *  place only if the config is still the file that was read. */
export async function setTypesafeKey({ read = () => secretFromStdin('TypeSafe key (not shown): '), file = configPath(), remove = false, log = console.log } = {}) {
  const { value: current, from } = readConfig(file);
  if (remove) {
    if (!('typesafeKey' in current)) return log(`There is no TypeSafe key in ${file}; nothing changed.`);
    delete current.typesafeKey;
  } else {
    const key = String(await read()).trim();
    if (!key) throw new Error('No key was given; nothing changed.');
    if (/\s/.test(key) || key.length > 512) throw new Error('That does not look like a TypeSafe key (one line, no spaces); nothing changed.');
    current.typesafeKey = key;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    // writeFileSync writes until every byte is down, or throws: a short write never reaches the rename.
    fs.writeFileSync(fd, JSON.stringify(current, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    if (fileAt(file) !== from) throw Object.assign(new Error('changed'), { code: 'ECHANGED' });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(tmp, { force: true });
    throw new Error(error.code === 'ECHANGED' ? `${file} changed while the new settings were written; nothing changed.` : `Cannot write ${file} (${error.code ?? 'error'}); nothing changed.`);
  }
  log(remove ? `Removed the TypeSafe key from ${file}. Labels now come from your Claude alone.` : `Saved your TypeSafe key in ${file} (only you can read it). Jev checks labels from the watcher's next round.`);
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
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error(`Cannot read history state ${statePath}: ${error.message}`);
    }
  })();
  const state = (stateAll[cfg.url || 'dry'] ||= {});
  const save = () => {
    if (dry) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath + '.tmp', JSON.stringify(stateAll), { mode: 0o600 });
    fs.renameSync(statePath + '.tmp', statePath);
  };

  let files = [];
  for (const source of sources) {
    const a = ADAPTERS[source];
    for (const f of (dirs[source] ? [dirs[source]] : a.dirs()).flatMap((d) => [...walk(d)])) {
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
  let failed;
  const worker = async () => {
    while (!failed && next < files.length) {
      const { source, file, size, mtime } = files[next++];
      if (full) delete state[file];
      const entry = (state[file] ||= { offset: 0, seq: 0 });
      const quiet = Date.now() - mtime > QUIET_MS;
      if (!dry && entry.offset >= size && !full && !(entry.last && quiet)) continue;
      const send = dry ? async () => {} : async (s) => {
        const [r] = await post(cfg, [s]);
        // Changed since it was imported (its earlier messages differ): the server keeps its copy as it was.
        if (r.changed) return void log(`${s.title || s.id} changed since it was imported; its imported copy was left as it was`);
        if (r.count < s.from + s.messages.length) throw Object.assign(new Error(`the server holds ${r.count} messages of ${s.id} but this batch starts at ${s.from}; run again with --full`), { fatal: true });
      };
      let stat;
      try { stat = await importFile(source, file, dry ? structuredClone(entry) : entry, send, { quiet }); }
      catch (error) { failed ||= error; throw error; }
      total.files++;
      total.messages += stat.messages;
      total.redacted += stat.redacted;
      total.bytes += stat.bytes;
      if (stat.messages) total.sessions++;
      if (!dry && ++sinceSave >= 10) [sinceSave] = [0, save()];
    }
  };
  try {
    // Let in-flight uploads finish before writing the final state on any failure.
    // Promise.all would reject early while another worker still mutates offsets.
    await Promise.allSettled(Array.from({ length: concurrency }, worker));
    if (failed) throw failed;
  } finally {
    save();
  }
  total.seconds = (Date.now() - t0) / 1000;
  return total;
}

/** Summaries and labels from your own Claude; with a TypeSafe key (set-typesafe-key, or TYPESAFE_API_KEY) Jev judges them. */
async function labelCommand() {
  const cfg = config();
  if (!cfg.url || !cfg.key) throw new Error('Not configured: set ATLAS_URL and ATLAS_KEY, or pair this device first.');
  const L = await import('./atlas-history-label.mjs');
  const call = (op, body) => api(cfg, op, body);
  const limit = Number(opt('limit')) || 1e9;
  const key = flag('no-jev') ? '' : jevKey();
  const t0 = Date.now();
  if (!flag('no-write')) {
    console.log(key ? 'Writing summaries with your Claude...' : 'Writing summaries and labels with your Claude...');
    const w = await L.writePhase({ call, limit, concurrency: Number(opt('concurrency')) || 3, label: !key, run: (p) => L.runClaude(p, { model: opt('model') || 'haiku' }) });
    await L.clusterPhase({ call, run: (p) => L.runClaude(p, { model: opt('model') || 'haiku' }) });
    console.log(`  ${w.done} written, ${w.failed} failed, ${(w.ms / 1000).toFixed(0)}s of Claude time, ${w.tokens} tokens (about $${w.usd.toFixed(2)} at list price; billed to your subscription)`);
  }
  if (!key) {
    if (!flag('no-jev')) console.log('No TypeSafe key: kind and outcome come from your Claude, unchecked. To have Jev check them: node ~/.atlas/atlas-history.mjs set-typesafe-key');
  } else {
    console.log('Judging with Jev...');
    const jev = L.jevClient(key);
    await L.judgePhase({ call, jev, limit });
    await L.crossPhase({ call, jev });
    console.log(`  ${jev.stats.calls} Jev calls, ${jev.stats.input} input and ${jev.stats.output} output tokens, ${jev.stats.calls ? Math.round(jev.stats.ms / jev.stats.calls) : 0} ms per call`);
  }
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(0)}s.`);
}

async function main() {
  const cmd = argv[0];
  if (cmd === 'label') return labelCommand();
  if (cmd === 'set-typesafe-key') return setTypesafeKey({ remove: flag('remove') });
  if (cmd === 'reproject') {
    const cfg = config();
    if (!cfg.url || !cfg.key) throw new Error('Not configured: set ATLAS_URL and ATLAS_KEY, or pair this device first.');
    return void (await reproject({ cfg, sources: opt('source') ? [opt('source')] : Object.keys(ADAPTERS), dirs: opt('dir') && opt('source') ? { [opt('source')]: opt('dir') } : {} }));
  }
  if (cmd !== 'import' && cmd !== 'watch') {
    console.log('usage: atlas-history.mjs import [--file export.zip] [--source claude|codex] [--limit N] [--since YYYY-MM-DD] [--full] [--dry-run]\n       atlas-history.mjs watch [--every 30] [--idle 10] [--no-label]\n       atlas-history.mjs reproject   # re-derive projects of already imported sessions from their folders\n       atlas-history.mjs label [--limit N] [--no-write] [--no-jev] [--model haiku]\n       atlas-history.mjs set-typesafe-key [--remove]   # the key is read from stdin, never an argument');
    process.exit(cmd ? 1 : 0);
  }
  const dry = flag('dry-run');
  const cfg = config();
  if (!dry && (!cfg.url || !cfg.key)) {
    console.error('Not configured: set ATLAS_URL and ATLAS_KEY, or pair this device first (~/.atlas/agent.json).');
    process.exit(1);
  }
  const statePath = path.join(os.homedir(), '.atlas', 'history-state.json');
  if (opt('file')) {
    const file = path.resolve(opt('file'));
    const t0 = Date.now();
    const t = await importExport(file, dry ? async () => {} : async (s) => void (await post(cfg, [s])));
    console.log(`${dry ? 'would send' : 'sent'} ${t.messages} messages from ${t.sessions} conversations in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return;
  }
  const want = opt('source');
  const once = () =>
    run({ dirs: opt('dir') && want ? { [want]: opt('dir') } : {}, sources: want ? [want] : Object.keys(ADAPTERS), limit: Number(opt('limit')) || 0, since: opt('since') ? Date.parse(opt('since')) : 0, full: flag('full'), dry, concurrency: Number(opt('concurrency')) || 4, cfg, statePath });
  if (cmd === 'import') {
    const t = await once();
    console.log(`${dry ? 'would send' : 'sent'} ${t.messages} messages from ${t.sessions} sessions (${t.files} files read, ${(t.bytes / 1e6).toFixed(1)} MB of text, ${t.redacted} secrets redacted) in ${t.seconds.toFixed(1)}s`);
    return;
  }
  // watch: a pass over the files every few seconds; unchanged files cost one stat each.
  // Every 2 minutes (was 30 s): unchanged files cost a stat each, but every pass that finds new
  // lines is an upload, and chats do not need to reach Atlas within seconds.
  const every = (Number(opt('every')) || 120) * 1000;
  const stamp = () => new Date().toLocaleTimeString();
  const labelling = !flag('no-label') && claudeHere();
  console.log(`Watching Claude Code and Codex history, every ${every / 1000}s${labelling ? `; labelling sessions after ${Number(opt('idle')) || 10} quiet minutes` : ''}. Ctrl-C to stop.`);
  let L;
  let busy = false;
  let nextLabel = Date.now() + 60_000;
  let strikes = 0;
  const fails = new Map();
  let worked = false;
  let importing = false;
  // When the kit is updated, exit between passes (code 75) so the service manager starts the new code.
  const kit = await import('./atlas-kit.mjs').catch(() => null);
  if (kit?.selfUpdating()) kit.exitWhenKitChanges(kit.RESTART_CODE, { safe: () => !importing && !busy });
  const labelRound = async () => {
    busy = true;
    worked = false;
    try {
      L ||= await import('./atlas-history-label.mjs');
      const skip = new Set([...fails].filter(([, n]) => n >= 3).map(([id]) => id)); // a session that keeps failing is left alone
      const r = await L.labelRound({ call: (op, body) => api(cfg, op, body), jevKey: jevKey(), idleMs: (Number(opt('idle')) || 10) * 60_000, model: opt('model') || 'haiku', skip });
      for (const id of r.failedIds) fails.set(id, (fails.get(id) || 0) + 1);
      if (r.done || r.failed || r.judged) console.log(`${stamp()}  ${L.roundLine(r)}`);
      worked = !!(r.done || r.judged);
      strikes = r.failed && !r.done ? strikes + 1 : 0;
    } catch (e) {
      strikes++;
      console.error(`${stamp()}  labelling failed: ${e.message}`);
    } finally {
      // After a round that labelled something, look again in 2 minutes; when there was nothing
      // to do, in 15 (each look reads the sessions waiting for labels). After errors, back off
      // (4, 8, ... up to 60 minutes).
      nextLabel = Date.now() + (strikes ? Math.min(60, 2 ** (strikes + 1)) : worked ? 2 : 15) * 60_000;
      busy = false;
    }
  };
  // Tell KRNL OS a watcher is on, so the History page stops offering to set one up and says who labels: at start,
  // when a key is added or removed, and every 6 hours. Only two yes/no answers are sent, never the key.
  // A report that fails, say to a hub from before KOB-57 that has no such report, is tried again in 15 minutes.
  let reported = '';
  let reportedAt = 0;
  let retryAt = 0;
  const report = async () => {
    const said = JSON.stringify({ jev: !!jevKey(), claude: labelling });
    if ((said === reported && Date.now() - reportedAt < 6 * 3600_000) || Date.now() < retryAt) return;
    try {
      await api(cfg, 'watching', JSON.parse(said));
      [reported, reportedAt, retryAt] = [said, Date.now(), 0];
    } catch (e) {
      if (!retryAt) console.error(`${stamp()}  could not tell KRNL OS the watcher is on: ${e.message} (will retry)`);
      retryAt = Date.now() + 15 * 60_000;
    }
  };
  for (;;) {
    await report();
    importing = true;
    try {
      const t = await once();
      if (t.messages) console.log(`${stamp()}  sent ${t.messages} messages from ${t.sessions} sessions`);
    } catch (e) {
      console.error(`${stamp()}  ${e.message} (will retry)`);
    } finally {
      importing = false;
    }
    if (labelling && !busy && Date.now() >= nextLabel) void labelRound();
    await new Promise((r) => setTimeout(r, every));
  }
}

/** Is Claude Code here, to write summaries with? */
function claudeHere() {
  return spawnSync('claude', ['--version'], { stdio: 'ignore' }).status === 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().catch((e) => {
    console.error(`atlas-history: ${e.message}`);
    process.exit(1);
  });
}
