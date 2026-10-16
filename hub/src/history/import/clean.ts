/** Secret stripping and export normalising, mirroring public/agent/atlas-history.mjs (the CLI).
 *  tests/history-import.test.ts fails if the patterns here drift from that file. */

export const TEXT_MAX = 1024 * 1024; // UTF-8 bytes, matching the CLI and server

export const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,})/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|vc[pikra]_[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\batlas_[A-Za-z0-9_-]{30,}|\b(?:prod|dev|preview):[a-z0-9-]+\|[A-Za-z0-9+/=_-]{20,}/g, // KRNL OS device keys, Convex deploy keys
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]{3,}@/gi, // user:password@ in URLs
  /\b([A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*\s*["']?\s*[:=]\s*["']?)[^\s"'`,;)}\]]{8,}/gi,
  /(?<![\w/.-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}(?![\w/.-])/g, // any long mixed-case token
];
export const BLOB = /(?:data:[\w/+.-]+;base64,)?[A-Za-z0-9+/_-]{200,}={0,2}/g;

export function clean(text: string) {
  let n = 0;
  let t = text;
  SECRETS.forEach((re, i) => {
    t = t.replace(re, (...m: string[]) => {
      n++;
      return i === 6 || i === 7 ? `${m[1]}[redacted]${i === 6 ? '@' : ''}` : i === 5 ? `${m[1]} [redacted]` : '[redacted]';
    });
  });
  t = t.replace(BLOB, '[blob]').trim();
  if (new TextEncoder().encode(t).byteLength > TEXT_MAX) throw new Error('History message exceeds 1 MiB UTF-8; split it before importing');
  return { text: t, redacted: n };
}

export type Msg = { role: 'user' | 'assistant'; at: number; text: string };
export type Conversation = { source: string; id: string; title: string; project: string; startedAt: number; from: number; messages: Msg[]; redacted: number };

const titleOf = (text: string) => text.split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').trim()).find(Boolean)?.slice(0, 120);

type Raw = Record<string, any>;
const blocks = (c: unknown) => (Array.isArray(c) ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n') : '');

/** One conversation from an export, in the shape the CLI sends, or null when it has nothing to say. */
export function exportConversation(c: Raw): Conversation | null {
  const msgs: { role: string | null; at: number; text: string }[] = [];
  if (Array.isArray(c.chat_messages)) {
    // claude.ai
    for (const m of c.chat_messages) msgs.push({ role: m.sender === 'human' ? 'user' : m.sender === 'assistant' ? 'assistant' : null, at: Date.parse(m.created_at), text: blocks(m.content) || m.text || '' });
    return pack('claude.ai', c.uuid, c.name, Date.parse(c.created_at), msgs);
  }
  if (c.mapping && typeof c.mapping === 'object') {
    // ChatGPT: a tree of nodes; follow the branch that was kept, from the last message back to the root.
    const chain: Raw[] = [];
    for (let id = c.current_node || Object.keys(c.mapping).find((k) => !c.mapping[k].children?.length); id && c.mapping[id]; id = c.mapping[id].parent) chain.unshift(c.mapping[id].message);
    for (const m of chain) {
      if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
      const parts = m.content?.content_type === 'text' || m.content?.content_type === 'multimodal_text' ? (m.content.parts || []).filter((x: unknown) => typeof x === 'string').join('\n\n') : '';
      msgs.push({ role: m.author?.role === 'user' || m.author?.role === 'assistant' ? m.author.role : null, at: (m.create_time || c.create_time || 0) * 1000, text: parts });
    }
    return pack('chatgpt', c.conversation_id || c.id, c.title, (c.create_time || 0) * 1000, msgs);
  }
  return null;
}

function pack(source: string, id: string | number | undefined, title: string | undefined, startedAt: number, msgs: { role: string | null; at: number; text: string }[]): Conversation | null {
  const messages: Msg[] = [];
  let redacted = 0;
  for (const m of msgs) {
    if ((m.role !== 'user' && m.role !== 'assistant') || !m.text?.trim()) continue;
    const c = clean(m.text);
    redacted += c.redacted;
    if (c.text) messages.push({ role: m.role, at: m.at > 0 ? m.at : startedAt || Date.now(), text: c.text });
  }
  // A title is sent and shown like a message, so it is cleaned the same way and its redactions count too.
  const titled = clean(title?.trim() ?? '');
  redacted += titled.redacted;
  const name = titled.text || titleOf(messages.find((m) => m.role === 'user')?.text || messages[0]?.text || '') || 'Untitled';
  return id && messages.length ? { source, id: String(id), title: name, project: source, startedAt: startedAt > 0 ? startedAt : messages[0].at, from: 0, messages, redacted } : null;
}
