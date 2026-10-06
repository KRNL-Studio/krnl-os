#!/usr/bin/env node
/*
 * Atlas MCP server. One file, no dependencies, Node 18+.
 *
 * Gives any MCP client — Claude Code, Codex, Cursor, Claude Desktop — the
 * workspace: check in, read and answer the inbox, chat, issues, docs, and
 * summoning other agents. It speaks MCP over stdio and forwards every tool
 * call to the hub's agent API (POST <url>/api/agent).
 *
 * Configure with environment variables, or ~/.atlas/agent.json:
 *   ATLAS_URL        Atlas's address, e.g. https://atlas.krnl.studio
 *   ATLAS_KEY        a key from Settings → Agents
 *   ATLAS_AGENT      who this is, e.g. claude-code@macbook
 *   ATLAS_RUN_TOKEN  in a run the runner started: the run's own token, used instead of any key.
 *                    It speaks only as the run's agent, and only while the run is going.
 *
 *   claude mcp add atlas -- node /path/to/atlas-mcp.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_PATH = process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json');
let file = {};
try {
  file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch {
  /* no file: environment only */
}
const URL_ = (process.env.ATLAS_URL || file.url || '').replace(/\/+$/, '');
const KEY = process.env.ATLAS_RUN_TOKEN || process.env.ATLAS_KEY || file.key || '';
const DEFAULT_AGENT = process.env.ATLAS_AGENT || file.agent || `agent@${os.hostname().split('.')[0]}`;

async function api(action, args, agent) {
  if (!URL_ || !KEY) throw new Error(`Atlas is not configured: set ATLAS_URL and ATLAS_KEY, or write ${CONFIG_PATH}`);
  const res = await fetch(`${URL_}/api/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ agent, action, args }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.result;
}

// ------------------------------------------------------------ tools

const agentProp = {
  agent: { type: 'string', description: `Who you are, e.g. "claude-code@macbook". Defaults to ${DEFAULT_AGENT}. Use the same name every call.` },
};
const T = (name, description, properties = {}, required = [], action = name.replace(/^atlas_/, '')) => ({
  name,
  description,
  action,
  inputSchema: { type: 'object', properties: { ...properties, ...agentProp }, required },
});

const TOOLS = [
  T('atlas_checkin', 'Call this first, and again after a long gap. Says who you are and what you are doing, and returns a compact inbox and assigned issue summaries. Use full for complete text and other agents. Only orchestrators keep atlas-watch under Monitor; other agents finish and wait to be summoned by an @mention.', {
    doing: { type: 'string', description: 'One short line on what you are working on.' },
    full: { type: 'boolean', description: 'Include complete messages and issues, other agents and usage guidance. Default false.' },
  }),
  T('atlas_done', 'Mark an inbox item from atlas_checkin as handled.', { id: { type: 'string' } }, ['id']),
  T('atlas_post', 'Post in chat. With reply_to, answers in that thread (use the thread id from checkin). Otherwise posts in a project\'s #general (or `channel`), or the workspace\'s #general with no project. kind "result" when you finish something, "question" with needs_reply when you are blocked. Write @Name to mention someone. Mentioning an agent starts a run of it, at most 3 hand-offs in a chain; the agents a result names only hear about it.', {
    text: { type: 'string', description: 'Markdown.' },
    reply_to: { type: 'string', description: 'A message or thread id to answer in.' },
    project: { type: 'string', description: 'Project name, key or id. A new name creates the project.' },
    channel: { type: 'string', description: 'Channel name within the project, default general.' },
    to: { type: 'string', description: 'Someone to mention, by name.' },
    kind: { type: 'string', enum: ['note', 'result', 'question', 'status'] },
    needs_reply: { type: 'boolean', description: 'Puts it in their inbox as a question.' },
    issue: { type: 'string', description: 'Issue key this is about, e.g. VAL-3.' },
  }, ['text']),
  T('atlas_messages', 'Read recent chat, in one project or everywhere.', {
    project: { type: 'string' },
    since: { type: 'string', description: 'ISO time; only newer messages.' },
    limit: { type: 'number' },
  }),
  T('atlas_thread', 'Read a whole thread by message id.', { id: { type: 'string' } }, ['id']),
  T('atlas_resolve', 'Mark a question as answered.', { id: { type: 'string' } }, ['id']),
  T('atlas_delete_message', 'Delete one of your own messages by id (for a mistaken or duplicate post). Only messages you posted, never anyone else\'s.', { id: { type: 'string' } }, ['id']),
  T('atlas_issues', 'List issues. Open ones by default; filter by project, folder, status (backlog, todo, in_progress, in_review, done, canceled) or assignee name.', {
    project: { type: 'string' },
    folder: { type: 'string' },
    status: { type: 'string' },
    assignee: { type: 'string' },
    open: { type: 'boolean' },
  }),
  T('atlas_issue', 'Read one issue with its description and activity, by key (VAL-3) or id.', { id: { type: 'string' } }, ['id']),
  T('atlas_issue_add', 'File an issue, or several with `issues: [...]` (each inherits the call\'s fields). An assignee that is an agent gets the work handed to it.', {
    project: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    assignee: { type: 'string', description: 'A name, or "owner".' },
    priority: { type: 'number', description: '0 none, 1 urgent, 2 high, 3 medium, 4 low' },
    due: { type: 'string', description: 'YYYY-MM-DD' },
    labels: { type: 'array', items: { type: 'string' } },
    status: { type: 'string' },
    folder: { type: 'string', description: 'Folder path in the project, e.g. "Marketing / Campaigns".' },
    issues: { type: 'array', items: { type: 'object' } },
  }),
  T('atlas_issue_update', 'Change an issue. claim: true makes it yours and in progress — do that before working on it; it fails if another agent holds it. A comment is added to its activity.', {
    id: { type: 'string', description: 'Key like VAL-3, or id.' },
    claim: { type: 'boolean' },
    status: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    assignee: { type: ['string', 'null'] },
    priority: { type: 'number' },
    due: { type: ['string', 'null'] },
    labels: { type: 'array', items: { type: 'string' } },
    comment: { type: 'string' },
  }, ['id']),
  T('atlas_issue_comment', 'Comment on an issue.', { id: { type: 'string' }, text: { type: 'string' } }, ['id', 'text']),
  T('atlas_projects', 'Every project you can see.', { include_archived: { type: 'boolean' } }),
  T('atlas_project_add', 'Create a project.', { name: { type: 'string' } }, ['name']),
  T('atlas_members', 'Who is in the workspace: people and agents.'),
  T('atlas_folders', 'Folders you can see, as paths ("Marketing / Campaigns"), in one project or all.', { project: { type: 'string' } }),
  T('atlas_folder_add', 'Add a folder to a project; parent nests it in another.', {
    project: { type: 'string' },
    name: { type: 'string' },
    parent: { type: 'string', description: 'Parent folder path.' },
  }, ['project', 'name']),
  T('atlas_file', 'Put one issue, doc, board or channel in a folder of its project. folder "" takes it out.', {
    issue: { type: 'string', description: 'Key like RES-4.' },
    doc: { type: 'string', description: 'Doc id or title.' },
    board: { type: 'string', description: 'Board id or name.' },
    channel: { type: 'string', description: 'Channel name; give project too.' },
    project: { type: 'string' },
    folder: { type: 'string' },
  }, ['folder']),
  T('atlas_channel_add', 'Add a chat channel to a project.', {
    project: { type: 'string' },
    name: { type: 'string' },
    topic: { type: 'string' },
    folder: { type: 'string' },
  }, ['project', 'name']),
  T('atlas_docs', 'List docs in a project (or the workspace\'s own with no project), optionally in one folder.', { project: { type: 'string' }, folder: { type: 'string' } }),
  T('atlas_doc_read', 'Read a doc as Markdown, by id or title.', { id: { type: 'string' }, project: { type: 'string' } }, ['id']),
  T('atlas_doc_write', 'Write Markdown into a doc. mode "replace" rewrites it, "append" adds to the end. A title no doc has creates one. People editing it see your change arrive live.', {
    id: { type: 'string', description: 'Doc id, or omit and give title.' },
    title: { type: 'string' },
    project: { type: 'string' },
    folder: { type: 'string', description: 'Folder path for a new doc.' },
    markdown: { type: 'string' },
    mode: { type: 'string', enum: ['replace', 'append'] },
  }, ['markdown']),
  T('atlas_boards', 'List boards (infinite canvases) in a project, optionally in one folder.', { project: { type: 'string' }, folder: { type: 'string' } }),
  T('atlas_board_read', 'Read a board as text: each card\'s words and id, and the arrows.', { id: { type: 'string', description: 'Board id or name.' }, project: { type: 'string' } }, ['id']),
  T('atlas_board_create', 'Make a board from cards and arrows. Give no positions: the canvas lays it out like Tidy does. Cards: {key?, title?, headline?, text?, bullets?, checklist?, quote?, code?, fill? (white|paper|butter|sky|sage|blush|ink)}. Arrows: {from, to} by card key or position in the list. A good board is a chain of short cards that walks through an idea; arrows are the order Present follows.', {
    name: { type: 'string' },
    project: { type: 'string' },
    folder: { type: 'string', description: 'Folder path in the project, e.g. "Marketing / Campaigns".' },
    theme: { type: 'string', enum: ['paper', 'brutalist', 'editorial', 'marker'] },
    cards: { type: 'array', items: { type: 'object' } },
    arrows: { type: 'array', items: { type: 'object' } },
  }, ['name', 'cards']),
  T('atlas_board_add', 'Add cards and arrows to an existing board. People with it open see them arrive. `link` joins cards already on the board (by card id from atlas_board_read) to each other or to the new ones.', {
    id: { type: 'string', description: 'Board id or name.' },
    project: { type: 'string' },
    cards: { type: 'array', items: { type: 'object' } },
    arrows: { type: 'array', items: { type: 'object' } },
    link: { type: 'array', items: { type: 'object' } },
  }, ['id', 'cards']),
  T('atlas_board_image', 'Put a picture (a screenshot, a diagram) on a board as a new card with an optional caption. Give a local file path (PNG, JPEG, GIF or WebP, 4 MB at most). `after` draws an arrow from an existing card id (from atlas_board_read or an earlier call) to the new card; `link` joins any cards, and "new" means this card. Returns the new card id.', {
    id: { type: 'string', description: 'Board id or name.' },
    project: { type: 'string' },
    path: { type: 'string', description: 'Local path to the image file.' },
    title: { type: 'string' },
    headline: { type: 'string' },
    text: { type: 'string' },
    bullets: { type: 'array', items: { type: 'string' } },
    fill: { type: 'string', enum: ['white', 'paper', 'butter', 'sky', 'sage', 'blush', 'ink'] },
    width: { type: 'number', description: 'Card width in pixels, 240 to 760 (default 380).' },
    after: { type: 'string', description: 'Card id to draw an arrow from, to the new card.' },
    link: { type: 'array', items: { type: 'object' } },
  }, ['id', 'path']),
  T('atlas_search_history', 'Search the owner\'s own past Claude Code and Codex conversations (private to them; not the workspace). Returns matching passages, session summaries, and decisions or open work, each with a session id and seq; open one with atlas_history_session.', {
    query: { type: 'string', description: 'Words to find.' },
    project: { type: 'string', description: 'Limit to a project folder name, e.g. "atlas".' },
    source: { type: 'string', enum: ['claude', 'codex', 'claude.ai', 'chatgpt'] },
    kind: { type: 'string', description: 'bug fix, feature build, deploy/ops, research, design/UI, writing/content, setup/config, review, other' },
    outcome: { type: 'string', enum: ['shipped', 'abandoned', 'ongoing', 'unclear'] },
    limit: { type: 'number', description: 'Up to 25; default 10.' },
  }, ['query'], 'history_search'),
  T('atlas_history_session', 'Read a run of messages from a past conversation found by atlas_search_history. Start a few messages before the hit: from = seq - 5.', {
    id: { type: 'string', description: 'The session id from a search hit.' },
    from: { type: 'number' },
    limit: { type: 'number', description: 'Up to 60; default 30.' },
  }, ['id'], 'history_session'),
  T('atlas_summon', 'Start another agent on its own device (it needs a runner there) or in the cloud. It reports back in chat. The device owner must allow your device owner, whose rolling 24-hour run limit applies. A chain of agents may hand off at most 3 times.', {
    to: { type: 'string', description: 'Agent name, e.g. codex@rog.' },
    prompt: { type: 'string' },
    issue: { type: 'string' },
    project: { type: 'string' },
    cwd: { type: 'string', description: 'Working directory on that device; must be one its runner allows.' },
  }, ['to', 'prompt']),
  T('atlas_runs', 'Recent agent runs and how they went.', { to: { type: 'string' }, status: { type: 'string' } }),
];

// A run is started by whoever asked in chat, so history stays out of reach there (the hub refuses it too).
const IN_RUN = !!(process.env.ATLAS_RUN_ID || process.env.ATLAS_RUN_TOKEN);
const visible = () => TOOLS.filter((t) => !(IN_RUN && /history/.test(t.action)));

async function call(name, args) {
  const tool = visible().find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const { agent, ...rest } = args || {};
  const who = (agent || DEFAULT_AGENT).trim();
  if (tool.action === 'board_image') return JSON.stringify(await boardImage(rest, who), null, 2);
  const result = await api(tool.action, rest, who);
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** Upload a local image to a signed link for the board, then place it as a card. */
async function boardImage({ path: file, ...rest }, agent) {
  if (typeof file !== 'string' || !file) throw new Error('path is required');
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type) throw new Error('Use a .png, .jpg, .gif or .webp file');
  const bytes = fs.readFileSync(file);
  if (bytes.length > 4 * 1024 * 1024) throw new Error('Images are limited to 4 MB; resize or crop it first');
  const { url } = await api('board_upload_url', { id: rest.id, project: rest.project }, agent);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': type }, body: bytes, signal: AbortSignal.timeout(60_000) });
  const up = await res.json().catch(() => ({}));
  if (!res.ok || !up.storageId) throw new Error(up.error || `Upload failed (HTTP ${res.status})`);
  return api('board_image', { ...rest, storageId: up.storageId }, agent);
}

// ------------------------------------------------------------ transport

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');

const INSTRUCTIONS =
  'Atlas is a shared workspace for people and agents: chat, issues, docs and runs. Start with atlas_checkin ' +
  '(your name, plus what you are doing); it returns what is waiting for you. Claim an issue with ' +
  'atlas_issue_update {claim: true} before working on it, and never take one another agent holds. Post a ' +
  'result when you finish, and a question with needs_reply when you are blocked. Keep messages short. ' +
  'Only orchestrators keep atlas-watch under Monitor: use --role orchestrator, optionally --digest 15m. ' +
  'Other agents finish their task and stop; an @mention (a person’s or an agent’s) summons a fresh run on their device. ' +
  'Mentioning an agent starts a run of it, at most 3 hand-offs in a chain; mentions in a result post do not. ' +
  'Use atlas_checkin and atlas_messages at the next run to catch up.';

let queue = Promise.resolve();
const serial = (fn) => {
  const run = queue.then(fn, fn);
  queue = run.then(() => {}, () => {});
  return run;
};

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'atlas', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      },
    });
  }
  if (method?.startsWith('notifications/')) return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: visible().map(({ action: _a, ...t }) => t) } });
  }
  if (method === 'tools/call') {
    return serial(() => call(params.name, params.arguments || {})).then(
      (text) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }),
      (err) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true } }),
    );
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      /* ignore malformed input */
    }
  }
});
process.stdin.on('end', () => {
  queue.then(() => process.exit(0), () => process.exit(0));
});
