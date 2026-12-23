// KOB-15: the device side of pushing into a running Claude Code session.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { expect, test } from 'vitest';
// @ts-expect-error the device kit is plain JavaScript
import { PUSH_GAP_MS, PUSH_HOURLY, postToSession, pushText, startPush } from '../public/agent/atlas-push.mjs';

type Row = { id: string; at: number; title: string; preview?: string };

function harness() {
  let clock = 1_000_000;
  const timers: { at: number; run: () => void }[] = [];
  const sent: string[] = [];
  const watched: number[] = [];
  let push: (rows: Row[]) => void = () => {};
  const stop = startPush({
    watch: (args: { since: number }, onRows: (rows: Row[]) => void) => {
      watched.push(args.since);
      push = onRows;
      return () => {};
    },
    send: async (text: string) => void sent.push(text),
    now: () => clock,
    setTimer: (run: () => void, ms: number) => timers.push({ at: clock + ms, run }),
  });
  const advance = async (ms: number) => {
    clock += ms;
    const due = timers.filter((t) => t.at <= clock);
    timers.splice(0, timers.length, ...timers.filter((t) => t.at > clock));
    for (const t of due) t.run();
    await new Promise((r) => setImmediate(r));
  };
  return { sent, watched, rows: (r: Row[]) => push(r), advance, stop, now: () => clock };
}

test('what arrives together is folded into one push, at most one every 10 seconds, and never twice', async () => {
  const h = harness();
  h.rows([{ id: 'n1', at: h.now(), title: 'Rohan mentioned you', preview: 'rebase onto main' }]);
  await h.advance(0);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]).toContain('something arrived for this session');
  expect(h.sent[0]).toContain('- Rohan mentioned you: "rebase onto main"');
  expect(h.sent[0]).toContain('not from your user');
  // The query follows on from the newest item seen.
  expect(h.watched.at(-1)).toBe(h.now());

  h.rows([{ id: 'n2', at: h.now() + 1, title: 'A' }]);
  h.rows([
    { id: 'n2', at: h.now() + 1, title: 'A' },
    { id: 'n3', at: h.now() + 2, title: 'B' },
  ]);
  await h.advance(PUSH_GAP_MS - 1);
  expect(h.sent).toHaveLength(1);
  await h.advance(1);
  expect(h.sent).toHaveLength(2);
  expect(h.sent[1]).toContain('2 things arrived');
});

test('past 30 pushes in an hour, items stay in the inbox until the hour moves on', async () => {
  const h = harness();
  for (let n = 0; n < PUSH_HOURLY + 2; n++) {
    h.rows([{ id: `n${n}`, at: h.now(), title: `Item ${n}` }]);
    await h.advance(PUSH_GAP_MS);
  }
  expect(h.sent).toHaveLength(PUSH_HOURLY);
  await h.advance(3_600_000);
  h.rows([{ id: 'later', at: h.now(), title: 'Later' }]);
  await h.advance(PUSH_GAP_MS);
  expect(h.sent).toHaveLength(PUSH_HOURLY + 1);
});

test('a long batch names five and counts the rest', () => {
  const text = pushText(Array.from({ length: 7 }, (_, n) => ({ title: `Item ${n}` })));
  expect(text).toContain('- Item 4');
  expect(text).not.toContain('- Item 5');
  expect(text).toContain('- and 2 more');
});

test('a push goes into the session socket as the auth line, then one user message', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'atlas-push-'));
  const socket = path.join(dir, 's.sock');
  const got: string[] = [];
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => (buf += d));
    c.on('end', () => {
      got.push(buf);
      c.end();
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  await postToSession(socket, 'tok', 'hello');
  server.close();
  const lines = got[0]
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { type: 'auth', token: 'tok' },
    { type: 'user', message: { role: 'user', content: 'hello' } },
  ]);
  await expect(postToSession(path.join(dir, 'missing.sock'), 'tok', 'x')).rejects.toThrow();
});
