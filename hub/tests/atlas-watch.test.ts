import { expect, test } from 'vitest';
// @ts-expect-error plain JS module served to users
import { batchDigest, digestInterval, formatDigest, watchDecision } from '../public/agent/atlas-watch.mjs';

const agent = 'codex@rog';
const message = { id: 'root', thread: 'root', by: 'Rohit', text: 'Hello' };
const decide = (m: object, options: object = {}) => watchDecision({ ...message, ...m }, { agent, ...options });

test('a mention wakes the agent and joins the thread', () => {
  const threads = new Set();
  expect(decide({ mentions: [agent] }, { threads })).toEqual({ wake: true, join: true });
  expect(threads.size).toBe(0);
  expect(decide({ mentions: ['claude@macbook'] })).toEqual({ wake: false, join: false });
});

test('a reply in a joined thread wakes, but an unrelated post does not', () => {
  const threads = new Set(['root']);
  expect(decide({ id: 'reply' }, { threads })).toEqual({ wake: true, join: false });
  expect(decide({}, { threads })).toEqual({ wake: false, join: false });
  expect(decide({ id: 'other', thread: 'other' }, { threads }).wake).toBe(false);
});

test('own posts join a thread without waking, even with --all', () => {
  expect(decide({ by: agent })).toEqual({ wake: false, join: true });
  expect(decide({ by: agent, mentions: [agent], needsReply: true }, { all: true, role: 'orchestrator' }).wake).toBe(false);
});

test('past posts and mentions seed participation for later replies', () => {
  const threads = new Set();
  for (const m of [{ ...message, by: agent }, { ...message, id: 'reply', thread: 'mentioned', mentions: [agent] }]) {
    if (watchDecision(m, { agent, threads }).join) threads.add(m.thread);
  }
  expect(decide({ id: 'new' }, { threads }).wake).toBe(true);
  expect(decide({ id: 'new', thread: 'mentioned' }, { threads }).wake).toBe(true);
});

test('only orchestrators wake on questions addressed to nobody', () => {
  expect(decide({ needsReply: true }).wake).toBe(false);
  expect(decide({ needsReply: true, mentions: [] }, { role: 'orchestrator' }).wake).toBe(true);
  expect(decide({ needsReply: true, mentions: ['claude@macbook'] }, { role: 'orchestrator' }).wake).toBe(false);
});

test('--all keeps the old behaviour for other authors', () => {
  expect(decide({}, { all: true })).toEqual({ wake: true, join: false });
});

test('digests batch all arrivals into one compact block and count overflow', () => {
  const empty = { lines: [], more: 0 };
  expect(formatDigest(empty, 'Atlas')).toBe('');
  let batch = empty;
  for (let i = 0; i < 43; i++) batch = batchDigest(batch, { ...message, text: `Message ${i}\n${'x'.repeat(400)}`, by: i === 0 ? agent : 'Rohit' });
  expect(empty).toEqual({ lines: [], more: 0 });
  expect(batch.lines).toHaveLength(40);
  expect(batch.more).toBe(3);
  const block = formatDigest(batch, 'Atlas');
  expect(block.split('\n')).toHaveLength(43); // header, 40 messages, overflow, trailing newline
  expect(block).toContain(`[atlas Atlas] digest (43 messages)\n${agent}: Message 0 `);
  expect(block).toContain('+3 more\n');
  expect(batch.lines[0].length).toBeLessThan(320);
});

test('digest intervals accept positive minutes and hours', () => {
  expect(digestInterval('15m')).toBe(900_000);
  expect(digestInterval('2h')).toBe(7_200_000);
  for (const bad of ['', '0m', '-1h', '15', '1s', '1.5h', '9007199254740991h']) expect(() => digestInterval(bad)).toThrow(/--digest/);
});
