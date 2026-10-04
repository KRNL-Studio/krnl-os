import { expect, test } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { api } from '../convex/_generated/api';
import { setup, signIn } from './setup';
import { ArrayStream, readExport } from '../src/history/import/stream';
import { SECRETS, clean } from '../src/history/import/clean';
import cli from '../public/agent/atlas-history.mjs?raw';

// A claude.ai export: conversations.json is an array of chats with chat_messages.
const claudeExport = (n = 2) =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      uuid: `c-${i}`,
      name: i === 0 ? 'Fix the invoice export' : '',
      created_at: '2026-03-01T10:00:00Z',
      chat_messages: [
        { sender: 'human', created_at: '2026-03-01T10:00:00Z', content: [{ type: 'text', text: i === 0 ? 'Why is the "tax" line missing? key=sk-ant-api03-abcdefghijklmnopqrstuvwx and café ☕' : `question ${i}` }] },
        { sender: 'assistant', created_at: '2026-03-01T10:00:05Z', content: [{ type: 'text', text: 'Rounding happens before the tax is added.' }] },
      ],
    })),
  );

// A ChatGPT export: a tree of nodes; the kept branch ends at current_node.
const gptExport = () =>
  JSON.stringify([
    {
      conversation_id: 'g-1',
      title: 'Plan the launch',
      create_time: 1_772_000_000,
      current_node: 'n3',
      mapping: {
        n0: { id: 'n0', parent: null, children: ['n1'], message: null },
        n1: { id: 'n1', parent: 'n0', children: ['n2', 'n2b'], message: { author: { role: 'user' }, create_time: 1_772_000_001, content: { content_type: 'text', parts: ['Plan the launch'] } } },
        n2b: { id: 'n2b', parent: 'n1', children: [], message: { author: { role: 'assistant' }, create_time: 1_772_000_002, content: { content_type: 'text', parts: ['A discarded draft'] } } },
        n2: { id: 'n2', parent: 'n1', children: ['n3'], message: { author: { role: 'assistant' }, create_time: 1_772_000_003, content: { content_type: 'text', parts: ['Start with the pricing page.'] } } },
        n3: { id: 'n3', parent: 'n2', children: [], message: { author: { role: 'user' }, create_time: 1_772_000_004, content: { content_type: 'text', parts: ['Thanks'] } } },
      },
    },
  ]);

const zipOf = (files: Record<string, string>, name = 'data-export.zip') => new File([zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))] as BlobPart[], name);

async function all(file: File) {
  const out: Awaited<ReturnType<typeof collect>> = await collect(file);
  return out;
}
async function collect(file: File) {
  const rows: import('../src/history/import/clean').Conversation[] = [];
  await readExport(file, (c) => void rows.push(c));
  return rows;
}

test('a claude.ai export zip becomes the messages the CLI would send, with secrets stripped', async () => {
  const rows = await all(zipOf({ 'conversations.json': claudeExport(), 'users.json': '[]' }));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ source: 'claude.ai', id: 'c-0', title: 'Fix the invoice export', project: 'claude.ai', from: 0 });
  expect(rows[0].messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  expect(rows[0].messages[0].text).toContain('café ☕');
  expect(rows[0].messages[0].text).toContain('"tax"');
  expect(rows[0].messages[0].text).not.toContain('sk-ant-api03');
  expect(rows[0].redacted).toBe(1);
  expect(rows[1].title).toBe('question 1'); // untitled: the first thing said
});

test('a ChatGPT export follows the kept branch, in a sharded zip, and a bare conversations.json works too', async () => {
  const rows = await all(zipOf({ 'export/conversations-000.json': gptExport(), 'export/conversations-001.json': claudeExport(1) }));
  expect(rows.map((r) => r.source)).toEqual(['chatgpt', 'claude.ai']);
  expect(rows[0].messages.map((m) => m.text)).toEqual(['Plan the launch', 'Start with the pricing page.', 'Thanks']);
  const bare = await all(new File([gptExport()], 'conversations.json'));
  expect(bare).toHaveLength(1);
});

test('the splitter finds each conversation however the bytes arrive', () => {
  const text = JSON.stringify([{ a: 'x}"y', b: [1, { c: '\\"' }] }, { a: 'é☕' }]);
  const bytes = new TextEncoder().encode(text);
  const s = new ArrayStream();
  for (const b of bytes) s.push(Uint8Array.of(b)); // one byte at a time, splitting multi-byte characters
  s.push(new Uint8Array(0), true);
  expect(s.take().map((t) => JSON.parse(t))).toEqual(JSON.parse(text));
});

test('something that is not an export says so', async () => {
  await expect(readExport(zipOf({ 'readme.txt': 'hi' }), () => {})).rejects.toThrow(/conversations\.json/);
});

test('the secret patterns match the CLI exactly', () => {
  const block = /const SECRETS = \[\n([\s\S]*?)\n\];/.exec(cli)![1];
  const theirs = block.split('\n').map((l) => l.trim().replace(/,\s*(\/\/.*)?$/, '')).filter(Boolean);
  expect(SECRETS.map((r) => r.toString())).toEqual(theirs);
  expect(clean('password=hunter2hunter2 and ghp_' + 'a'.repeat(36)).text).toBe('password=[redacted] and [redacted]');
});

test('importing from the browser is idempotent, resumable and private to you', async () => {
  const t = setup();
  const me = await signIn(t, 'Rohit');
  const you = await signIn(t, 'Priya');
  const rows = await all(zipOf({ 'conversations.json': claudeExport() }));
  const send = (from: number, slice: number) => me.mutation(api.historyWeb.ingestMine, { sessions: rows.map((r) => ({ source: r.source, id: r.id, title: r.title, project: r.project, startedAt: r.startedAt, from, messages: r.messages.slice(from, from + slice) })) });
  expect(await send(0, 1)).toEqual([{ id: 'c-0', count: 1 }, { id: 'c-1', count: 1 }]);
  expect(await send(0, 2)).toEqual([{ id: 'c-0', count: 2 }, { id: 'c-1', count: 2 }]); // the first message is skipped, the rest added
  expect(await send(0, 2)).toEqual([{ id: 'c-0', count: 2 }, { id: 'c-1', count: 2 }]); // a second run changes nothing
  expect(await me.query(api.historyWeb.importedCounts, { source: 'claude.ai' })).toEqual(expect.arrayContaining([{ id: 'c-0', count: 2 }]));
  expect(await you.query(api.historyWeb.importedCounts, { source: 'claude.ai' })).toEqual([]);
  expect(await you.query(api.history.map, {})).toEqual([]);
});

test('the worker uploads in capped batches and a second run sends nothing', async () => {
  const sent: { sessions: { id: string; from: number; messages: unknown[] }[] }[] = [];
  const server = new Map<string, number>();
  const log: Record<string, unknown>[] = [];
  const g = globalThis as unknown as { postMessage: (m: Record<string, unknown>) => void; onmessage: (e: { data: unknown }) => Promise<void> };
  g.postMessage = (m) => {
    log.push(m);
    if (m.type === 'batch') {
      sent.push(m as never);
      // What the real ingest does: accept what continues from what it holds, skip what it has.
      const counts = (m as unknown as { sessions: { id: string; from: number; messages: unknown[] }[] }).sessions.map((s) => {
        const have = server.get(s.id) ?? 0;
        if (s.from <= have) server.set(s.id, Math.max(have, s.from + s.messages.length));
        return { id: s.id, count: server.get(s.id) ?? 0 };
      });
      queueMicrotask(() => void g.onmessage({ data: { cmd: 'ack', id: m.id, counts } }));
    }
  };
  // The worker addresses its global as `self`, as a browser worker does.
  (globalThis as { self?: unknown }).self ??= globalThis;
  await import('../src/history/import/worker');
  const long = JSON.stringify([
    { uuid: 'big', name: 'A very long chat', created_at: '2026-03-01T10:00:00Z', chat_messages: Array.from({ length: 1000 }, (_, i) => ({ sender: i % 2 ? 'assistant' : 'human', created_at: '2026-03-01T10:00:00Z', content: [{ type: 'text', text: `message ${i}` }] })) },
    { uuid: 'small', name: 'Short', created_at: '2026-03-01T10:00:00Z', chat_messages: [{ sender: 'human', created_at: '2026-03-01T10:00:00Z', content: [{ type: 'text', text: 'hi' }] }] },
  ]);
  const file = zipOf({ 'conversations.json': long });
  await g.onmessage({ data: { cmd: 'scan', file, known: {} } });
  expect(log.find((m) => m.type === 'preview')).toMatchObject({ conversations: 2, messages: 1001, fresh: 1001 });
  await g.onmessage({ data: { cmd: 'send', file, known: {} } });
  expect(log.at(-1)).toMatchObject({ type: 'done', sentMessages: 1001, sentConversations: 2 });
  expect(sent.every((b) => b.sessions.reduce((n, s) => n + s.messages.length, 0) <= 400)).toBe(true);
  expect(sent.length).toBeGreaterThanOrEqual(3);
  expect([...server]).toEqual(expect.arrayContaining([['big', 1000], ['small', 1]]));
  // Run again knowing what the server holds: nothing goes.
  const before = sent.length;
  await g.onmessage({ data: { cmd: 'send', file, known: { 'claude.ai:big': 1000, 'claude.ai:small': 1 } } });
  expect(sent.length).toBe(before);
  expect(log.at(-1)).toMatchObject({ type: 'done', sentMessages: 0 });
});
