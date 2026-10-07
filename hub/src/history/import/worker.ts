/// <reference lib="webworker" />
import { readExport } from './stream';
import type { Conversation } from './clean';

/** Runs off the main thread: unzips and parses the export, strips secrets, and hands batches back to be uploaded.
 *  Two passes over the same file: `scan` counts what is in it; `send` uploads what the server does not have yet. */

export type Known = Record<string, number>;
export type ToWorker = { cmd: 'scan'; file: File; known: Known } | { cmd: 'send'; file: File; known: Known } | { cmd: 'cancel' } | { cmd: 'ack'; id: number; counts: { id: string; count: number }[] };
export type Session = { source: string; id: string; title: string; project: string; startedAt: number; from: number; messages: { role: 'user' | 'assistant'; at: number; text: string }[] };
export type FromWorker =
  | { type: 'progress'; frac: number }
  | { type: 'preview'; conversations: number; messages: number; fresh: number; freshConversations: number; redacted: number; sources: Record<string, number>; first: number; last: number; sample: string[] }
  | { type: 'batch'; id: number; sessions: Session[] }
  | { type: 'sent'; messages: number; conversations: number }
  | { type: 'done'; sentMessages: number; sentConversations: number }
  | { type: 'error'; message: string };

const BATCH_MESSAGES = 400;
const BATCH_BYTES = 2 * 1024 * 1024; // Serialized UTF-8 JSON, below the API body limit
const encodedBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

let cancelled = false;
let nextId = 1;
const waiting = new Map<number, (c: { id: string; count: number }[]) => void>();
const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
const call = (sessions: Session[]) => new Promise<{ id: string; count: number }[]>((res) => { const id = nextId++; waiting.set(id, res); post({ type: 'batch', id, sessions }); });
const key = (c: { source: string; id: string }) => `${c.source}:${c.id}`;

async function scan(file: File, known: Known) {
  const p = { conversations: 0, messages: 0, fresh: 0, freshConversations: 0, redacted: 0, sources: {} as Record<string, number>, first: Infinity, last: 0, sample: [] as string[] };
  await readExport(file, (c) => {
    p.conversations++;
    p.messages += c.messages.length;
    const have = known[key(c)] ?? 0;
    if (have < c.messages.length) { p.fresh += c.messages.length - have; p.freshConversations++; }
    p.redacted += c.redacted;
    p.sources[c.source] = (p.sources[c.source] ?? 0) + 1;
    p.first = Math.min(p.first, c.startedAt);
    p.last = Math.max(p.last, c.messages[c.messages.length - 1]?.at ?? 0);
    if (p.sample.length < 5) p.sample.push(c.title);
  }, (frac) => post({ type: 'progress', frac }));
  post({ type: 'preview', ...p, first: isFinite(p.first) ? p.first : 0 });
}

async function send(file: File, known: Known) {
  let batch: Session[] = [];
  let msgs = 0;
  let bytes = 2; // outer array brackets
  let sentMessages = 0;
  let sentConversations = 0;
  const flush = async () => {
    if (!batch.length) return;
    const sending = batch;
    batch = []; msgs = 0; bytes = 2;
    // The server answers with how many messages it now holds of each; anything short of what we sent is sent again.
    for (let attempt = 0; attempt < 3 && sending.length; attempt++) {
      const counts = await call(sending);
      if (cancelled) return;
      const byId = new Map(counts.map((c) => [c.id, c.count]));
      for (let i = sending.length - 1; i >= 0; i--) {
        const s = sending[i];
        const held = byId.get(s.id) ?? 0;
        const end = s.from + s.messages.length;
        if (held >= end) { sentMessages += s.messages.length; sending.splice(i, 1); continue; }
        if (held > s.from) { sentMessages += held - s.from; s.messages = s.messages.slice(held - s.from); s.from = held; }
      }
    }
    if (sending.length) throw new Error('The server did not accept some messages. Run the import again to resume.');
    post({ type: 'sent', messages: sentMessages, conversations: sentConversations });
  };
  await readExport(file, async (c: Conversation) => {
    if (cancelled) throw new Error('Cancelled');
    const have = known[key(c)] ?? 0;
    if (have >= c.messages.length) return;
    sentConversations++;
    // Count actual JSON bytes, including escapes and metadata. A valid large
    // message can occupy its own batch; an impossible one fails instead of
    // endlessly flushing an empty batch.
    let session: Session | undefined;
    for (let i = have; i < c.messages.length; ) {
      const nextSession: Session = session ?? { source: c.source, id: c.id, title: c.title, project: c.project, startedAt: c.startedAt, from: i, messages: [] };
      const needed = encodedBytes(c.messages[i]) + (session ? 1 : encodedBytes(nextSession) + (batch.length ? 1 : 0));
      if (msgs >= BATCH_MESSAGES || bytes + needed > BATCH_BYTES) {
        if (!batch.length) throw new Error('A serialized history message exceeds the upload limit; split it before importing');
        await flush(); session = undefined; continue;
      }
      if (!session) { session = nextSession; batch.push(session); }
      session.messages.push(c.messages[i++]); msgs++; bytes += needed;
    }
  }, (frac) => post({ type: 'progress', frac }));
  await flush();
  post({ type: 'done', sentMessages, sentConversations });
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.cmd === 'cancel') { cancelled = true; return; }
  if (m.cmd === 'ack') { waiting.get(m.id)?.(m.counts); waiting.delete(m.id); return; }
  cancelled = false;
  try {
    if (m.cmd === 'scan') await scan(m.file, m.known);
    else await send(m.file, m.known);
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
