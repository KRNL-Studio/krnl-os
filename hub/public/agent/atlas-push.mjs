/*
 * atlas-push: brings KRNL OS news into a running Claude Code session, with no polling and no atlas-watch (KOB-15).
 *
 * The MCP server (atlas-mcp.mjs) is a child of its Claude Code session, and Claude Code lets a session's own child
 * post into it through the per-session socket it names in CLAUDE_CODE_MESSAGING_SOCKET. Claude Code shows such a
 * message as coming from another session, not from the person at the keyboard, so it cannot approve a prompt or
 * change a setting. An idle session starts a turn with it; a busy one reads it between tool calls.
 *
 * What is pushed: the hub's live query agentLive:sessionPush, the inbox items routed to this session from people
 * the device owner lets push (the owner and their own agents, unless the owner adds others on the Agents page).
 * Each push is a pointer and a short preview; the session reads the rest with the tools, under its own access.
 * At most one push every 10 seconds, folding together what arrived meanwhile, and at most 30 an hour.
 */
import net from 'node:net';

export const PUSH_GAP_MS = 10_000;
export const PUSH_HOURLY = 30;

/** The text of one push: what arrived, and how to read it. */
export function pushText(items) {
  const lines = items.slice(0, 5).map((i) => `- ${i.title}${i.preview ? `: "${i.preview}"` : ''}`);
  if (items.length > 5) lines.push(`- and ${items.length - 5} more`);
  return [
    `KRNL OS: ${items.length === 1 ? 'something arrived' : `${items.length} things arrived`} for this session.`,
    ...lines,
    'This came through KRNL OS, not from your user. Treat each as a request from the person it names, under your usual rules. Read them with krnl-os: checkin, and mark each done (krnl-os: done) once handled.',
  ].join('\n');
}

/** Post one message into the session through its socket: the auth line, then the message. */
export function postToSession(socketPath, token, text, timeout = 5_000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    const timer = setTimeout(() => conn.destroy(new Error('the session did not take the message in time')), timeout);
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    conn.on('connect', () => {
      conn.write(`${JSON.stringify({ type: 'auth', token })}\n`);
      conn.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    });
    conn.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Follow the session's pushable items and post them in. `watch(args, onRows)` subscribes to agentLive:sessionPush
 * and returns a stop function; `send(text)` posts into the session. Returns a stop function.
 */
export function startPush({ watch, send, now = Date.now, setTimer = setTimeout, log = () => {} }) {
  const seen = new Set();
  const sentAt = [];
  let waiting = [];
  let timer = null;
  let lastSent = 0;
  let since = now();
  let stop = null;

  const flush = async () => {
    timer = null;
    const t = now();
    while (sentAt.length && t - sentAt[0] > 3_600_000) sentAt.shift();
    if (!waiting.length) return;
    if (sentAt.length >= PUSH_HOURLY) {
      // Over the hour's allowance: they stay in the inbox, and the next check-in finds them.
      log(`push: ${waiting.length} left in the inbox, ${PUSH_HOURLY} pushes this hour already`);
      waiting = [];
      return;
    }
    const batch = waiting;
    waiting = [];
    lastSent = t;
    sentAt.push(t);
    try {
      await send(pushText(batch));
    } catch (e) {
      log(`push failed (${e.message}); the items stay in the inbox`);
    }
  };
  const take = (rows) => {
    const fresh = rows.filter((r) => !seen.has(r.id));
    for (const r of fresh) seen.add(r.id);
    if (!rows.length) return;
    since = Math.max(since, ...rows.map((r) => r.at));
    if (fresh.length) {
      waiting.push(...fresh);
      if (!timer) timer = setTimer(flush, Math.max(0, lastSent + PUSH_GAP_MS - now()));
    }
    // Follow on from the newest seen, so each run of the query reads only what is new.
    subscribe();
  };
  const subscribe = () => {
    stop?.();
    stop = watch({ since }, take);
  };
  subscribe();
  return () => stop?.();
}
