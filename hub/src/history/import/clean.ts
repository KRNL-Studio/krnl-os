/** Export normalising for the browser import. The rules that take secrets out are the CLI's and the server's own
 *  (public/agent/atlas-redact.mjs): one list, so the three cannot drift. */
import { SECRETS, TEXT_MAX, clean } from '../../../public/agent/atlas-redact.mjs';

export { SECRETS, TEXT_MAX, clean };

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
