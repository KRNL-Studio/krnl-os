// @vitest-environment node
// The importer's parser, against small samples with the real files' structure and invented words.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
// @ts-expect-error plain JS module served to users
import { clean, TEXT_MAX, projectOf, exportConversation, importExport, importFile, parseLine, run, zipEntries } from '../public/agent/atlas-history.mjs';

const j = (o: unknown) => JSON.stringify(o);
const T = (n: number) => `2026-09-0${n}T10:00:00.000Z`;

const claudeSample = [
  j({ type: 'user', sessionId: 'c1', cwd: '/home/dev/shop', gitBranch: 'main', timestamp: T(1), message: { role: 'user', content: 'Why does checkout hang on the coupon step?' } }),
  j({ type: 'assistant', timestamp: T(1), message: { role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: 'secret thoughts', signature: 'x' }] } }),
  j({ type: 'assistant', timestamp: T(1), message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }] } }),
  j({ type: 'user', timestamp: T(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'HUGE TOOL OUTPUT' }] } }),
  j({ type: 'assistant', timestamp: T(2), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'The coupon lookup retries forever when the API key is wrong.' }] } }),
  j({ type: 'user', isSidechain: true, timestamp: T(2), message: { role: 'user', content: 'subagent prompt' } }),
  j({ type: 'user', isMeta: true, timestamp: T(2), message: { role: 'user', content: 'meta line' } }),
  j({ type: 'user', timestamp: T(2), message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } }),
  j({ type: 'assistant', timestamp: T(2), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }),
  j({ type: 'attachment', timestamp: T(2), attachment: { type: 'x' } }),
  'not json at all',
  j({ type: 'user', timestamp: T(3), message: { role: 'user', content: [{ type: 'text', text: 'Use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA to retry' }] } }),
].join('\n') + '\n';

const codexSample = [
  j({ type: 'session_meta', timestamp: T(1), payload: { id: 'x1', timestamp: T(1), cwd: '/home/dev/api', git: { branch: 'dev' }, source: 'vscode', base_instructions: { text: 'long boilerplate' } } }),
  j({ type: 'response_item', timestamp: T(1), payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system rules' }] } }),
  j({ type: 'response_item', timestamp: T(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd></environment_context>' }] } }),
  j({ type: 'response_item', timestamp: T(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add pagination to the orders endpoint' }] } }),
  j({ type: 'response_item', timestamp: T(2), payload: { type: 'reasoning', summary: [] } }),
  j({ type: 'response_item', timestamp: T(2), payload: { type: 'function_call_output', output: 'TOOL' } }),
  j({ type: 'event_msg', timestamp: T(2), payload: { type: 'item_completed' } }),
  j({ type: 'response_item', timestamp: T(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added limit and cursor parameters.' }] } }),
].join('\n') + '\n';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-history-'));
const collect = () => {
  const sent: { id: string; from: number; messages: { role: string; text: string }[]; [k: string]: unknown }[] = [];
  return { sent, send: async (s: (typeof sent)[number]) => void sent.push(s) };
};

test('Claude Code: keeps what was said, drops tools, thinking, helpers and injected text', async () => {
  const dir = tmp();
  const file = path.join(dir, 'c1.jsonl');
  fs.writeFileSync(file, claudeSample);
  const { sent, send } = collect();
  await importFile('claude', file, {}, send);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ source: 'claude', id: 'c1', cwd: '/home/dev/shop', branch: 'main', title: 'Why does checkout hang on the coupon step?', from: 0 });
  expect(sent[0].messages.map((m) => `${m.role}: ${m.text}`)).toEqual([
    'user: Why does checkout hang on the coupon step?',
    'assistant: The coupon lookup retries forever when the API key is wrong.',
    'user: Use [redacted] to retry',
  ]);
});

test('Codex: session meta, user and assistant messages only; helper sessions are skipped', async () => {
  const dir = tmp();
  const file = path.join(dir, 'rollout-2026-09-01T10-00-00-x1.jsonl');
  fs.writeFileSync(file, codexSample);
  const { sent, send } = collect();
  await importFile('codex', file, {}, send);
  expect(sent[0]).toMatchObject({ id: 'x1', cwd: '/home/dev/api', branch: 'dev', title: 'Add pagination to the orders endpoint' });
  expect(sent[0].messages.map((m) => m.role)).toEqual(['user', 'assistant']);

  // A helper's thread is kept, tagged automated and tied to its parent; the copy of the parent's history at its start is left out.
  const helper = path.join(dir, 'rollout-2026-09-01T11-00-00-x2.jsonl');
  const asUser = (ordinal: number, text: string) => j({ type: 'response_item', ordinal, timestamp: T(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  fs.writeFileSync(helper, [j({ type: 'session_meta', timestamp: T(1), payload: { id: 'x2', cwd: '/x', parent_thread_id: 'x1', source: { subagent: { other: 'guardian' } }, subagent_history_start_ordinal: 5 } }), asUser(2, 'copied from the parent'), asUser(6, 'Review this change for risks')].join('\n') + '\n');
  const again = collect();
  await importFile('codex', helper, {}, again.send);
  expect(again.sent[0]).toMatchObject({ id: 'x2', automated: true, parent: 'x1' });
  expect(again.sent[0].messages.map((m) => m.text)).toEqual(['Review this change for risks']);

  // `codex exec` runs are tagged automated too, and never silently dropped.
  const exec = path.join(dir, 'rollout-2026-09-01T12-00-00-x3.jsonl');
  fs.writeFileSync(exec, [j({ type: 'session_meta', timestamp: T(1), payload: { id: 'x3', cwd: '/x', source: 'exec' } }), asUser(1, 'Summarise the diff')].join('\n') + '\n');
  const ex = collect();
  await importFile('codex', exec, {}, ex.send);
  expect(ex.sent[0]).toMatchObject({ id: 'x3', automated: true });
});

test('Claude subagent transcripts are kept, tagged automated, and tied to the session that spawned them', async () => {
  const dir = tmp();
  const sub = path.join(dir, 'proj', 'parent-session', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, 'agent-a1.jsonl');
  fs.writeFileSync(file, [j({ type: 'user', isSidechain: true, timestamp: T(1), cwd: '/x', message: { role: 'user', content: 'Find every caller of the export function' } }), j({ type: 'assistant', isSidechain: true, timestamp: T(1), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Three callers, all in billing.' }] } })].join('\n') + '\n');
  const entry = {};
  const { sent, send } = collect();
  await importFile('claude', file, entry, send);
  expect(sent[0]).toMatchObject({ automated: true, parent: 'parent-session' });
  // The task now; the answer once the helper has gone quiet (see the automated-session test below).
  expect(sent[0].messages.map((m: { text: string }) => m.text)).toEqual(['Find every caller of the export function']);
  const later = collect();
  await importFile('claude', file, entry, later.send, { quiet: true });
  expect(later.sent[0].messages.map((m: { text: string }) => m.text)).toEqual(['Three callers, all in billing.']);
});

test('wrappers that still hold what the person said are unwrapped rather than dropped', () => {
  const st = {};
  const user = (text: string) => parseLine('codex', Buffer.from(j({ type: 'response_item', ordinal: 3, timestamp: T(1), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })), st);
  expect(user('# Files mentioned by the user:\n\n## a.png: /x/a.png\n\n## My request:\nFix the footer spacing')!.text).toBe('Fix the footer spacing');
  expect(user('<send_user_message_question_reply>\n[{"question":"Which env?","answer":"Staging"}]\n</send_user_message_question_reply>')!.text).toBe('Q: Which env?\nA: Staging');
  expect(user('<realtime_delegation>\n  <input>Check the build</input>\n  <transcript_delta>user: old</transcript_delta>\n</realtime_delegation>')!.text).toBe('Check the build');
  expect(user('<realtime_delegation>\n  <source>transcript_tail_flush</source>\n  <input>boilerplate</input>\n  <transcript_delta>user: ship it</transcript_delta>\n</realtime_delegation>')!.text).toBe('user: ship it');
  expect(user('<environment_context><cwd>/x</cwd></environment_context>')).toBeNull();
  expect(user('<recommended_plugins>x</recommended_plugins>')).toBeNull();
});

test('re-running sends only new lines, and waits for a half-written last line', async () => {
  const dir = tmp();
  const file = path.join(dir, 'c1.jsonl');
  const lines = claudeSample.trim().split('\n');
  fs.writeFileSync(file, lines.slice(0, 5).join('\n') + '\n');
  const entry: Record<string, unknown> = {};
  const a = collect();
  await importFile('claude', file, entry, a.send);
  expect(a.sent[0].messages).toHaveLength(2);

  const more = j({ type: 'assistant', timestamp: T(4), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Fixed by capping retries.' }] } });
  fs.appendFileSync(file, more.slice(0, 30)); // still being written: no newline yet
  const b = collect();
  await importFile('claude', file, entry, b.send);
  expect(b.sent).toEqual([]);

  fs.appendFileSync(file, more.slice(30) + '\n');
  await importFile('claude', file, entry, b.send);
  expect(b.sent).toHaveLength(1);
  expect(b.sent[0]).toMatchObject({ from: 2 });
  expect(b.sent[0].messages.map((m) => m.text)).toEqual(['Fixed by capping retries.']);
  expect(entry.seq).toBe(3);

  const c = collect();
  await importFile('claude', file, entry, c.send);
  expect(c.sent).toEqual([]);
});

test('an enormous transcript line fails visibly without advancing progress or retaining the blob', async () => {
  const dir = tmp();
  const file = path.join(dir, 'c1.jsonl');
  const big = j({ type: 'user', timestamp: T(1), message: { role: 'user', content: 'x'.repeat(17 * 1024 * 1024) } });
  try {
    fs.writeFileSync(file, big + '\n' + claudeSample.split('\n')[0] + '\n');
    const { sent, send } = collect(); const entry = { offset: 0, seq: 0 };
    await expect(importFile('claude', file, entry, send)).rejects.toThrow(/Transcript line exceeds/);
    expect(sent).toEqual([]); expect(entry.offset).toBe(0); expect(entry.seq).toBe(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('secrets are replaced; ordinary text, paths and commit ids are left alone', () => {
  const secrets = [
    'sk-ant-api03-' + 'a1B2'.repeat(10),
    'ghp_' + 'A1b2C3'.repeat(7),
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ',
    'Bearer abcdefghijklmnopqrstuvwxyz012345',
    'postgres://admin:hunter2hunter2@db.example.com/app',
    'API_KEY=abcd1234efgh5678',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
    'prod:happy-otter-123|' + 'Zm9vYmFy'.repeat(4),
  ];
  for (const s of secrets) {
    const { text, redacted } = clean(`before ${s} after`);
    expect(redacted, s).toBeGreaterThan(0);
    expect(text).toContain('[redacted]');
    expect(text).not.toMatch(/hunter2|MIIEvQ|abcd1234efgh|AAAAAAAA|A1b2C3A1b2/);
  }
  const fine = 'Commit 3e012c8a1b2c3d4e5f60718293a4b5c6d7e8f901 touched /home/dev/shop/src/checkout/CouponStep.tsx and the max_tokens limit.';
  expect(clean(fine)).toEqual({ text: fine, redacted: 0 });
  expect(clean('QUJD'.repeat(100)).text).toBe('[blob]');
  const long = 'a'.repeat(9000).replace(/(.{40})/g, '$1 ').trim();
  expect(clean(long).text).toBe(long);
});

test('parseLine ignores lines that are not messages without parsing them', () => {
  const st = {};
  expect(parseLine('claude', Buffer.from(j({ type: 'queue-operation' })), st)).toBeNull();
  expect(parseLine('codex', Buffer.from(j({ type: 'event_msg', payload: { type: 'token_count' } })), st)).toBeNull();
});

test('the whole run is resumable across files and a dry run sends nothing', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'proj'));
  fs.writeFileSync(path.join(dir, 'proj', 'c1.jsonl'), claudeSample);
  fs.mkdirSync(path.join(dir, 'proj', 'c1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proj', 'c1', 'subagents', 'agent-1.jsonl'), claudeSample);
  const statePath = path.join(dir, 'state.json');
  const posts: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
    const { sessions } = JSON.parse(init.body);
    posts.push(sessions);
    return new Response(JSON.stringify({ result: sessions.map((s: { id: string; from: number; messages: unknown[] }) => ({ id: s.id, count: s.from + s.messages.length })) }));
  }) as typeof fetch;
  try {
    const opts = { sources: ['claude'], limit: 0, since: 0, full: false, concurrency: 2, cfg: { url: 'http://x', key: 'k' }, statePath, dirs: { claude: dir }, log: () => {} };
    // The session's 3 messages, and its subagent's task (an automated thread sends its last answer once quiet).
    expect((await run({ ...opts, dry: true })).messages).toBe(4);
    expect(posts).toHaveLength(0);
    expect((await run({ ...opts, dry: false })).messages).toBe(4);
    expect(posts).toHaveLength(2);
    expect((await run({ ...opts, dry: false })).messages).toBe(0);
    expect(posts).toHaveLength(2);
    // The same sessions already on the server from another machine: nothing to add, and not an error.
    const known = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init: { body: string }) => new Response(JSON.stringify({ result: JSON.parse(init.body).sessions.map((s: { id: string }) => ({ id: s.id, count: 5000 })) }))) as typeof fetch;
    expect((await run({ ...opts, dry: false, full: true })).messages).toBe(4);
    globalThis.fetch = known;
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** A real zip container around the given files (deflated), enough for the reader. */
function zip(files: Record<string, string>) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text));
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(text.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(text.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const claudeAi = [
  { uuid: 'u-1', name: 'Plan the launch email', created_at: T(1), chat_messages: [
    { sender: 'human', created_at: T(1), text: 'old field', content: [{ type: 'text', text: 'Draft a launch email for the new pricing page' }] },
    { sender: 'assistant', created_at: T(1), text: '', content: [{ type: 'text', text: 'Here is a short draft with three paragraphs.' }, { type: 'tool_use', name: 'x' }] },
    { sender: 'human', created_at: T(2), text: '   ', content: [] },
  ] },
];
const chatgpt = [
  { id: 'g-1', title: 'Trip ideas', create_time: 1_788_000_000, current_node: 'n4', mapping: {
    n0: { id: 'n0', parent: null, children: ['n1'], message: null },
    n1: { id: 'n1', parent: 'n0', children: ['n2'], message: { author: { role: 'system' }, content: { content_type: 'text', parts: ['hidden system prompt'] }, create_time: 1_788_000_001 } },
    n2: { id: 'n2', parent: 'n1', children: ['n3', 'n3b'], message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Where should we go in March?'] }, create_time: 1_788_000_002 } },
    n3b: { id: 'n3b', parent: 'n2', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['An abandoned branch'] }, create_time: 1_788_000_003 } },
    n3: { id: 'n3', parent: 'n2', children: ['n4'], message: { author: { role: 'tool' }, content: { content_type: 'text', parts: ['tool noise'] }, create_time: 1_788_000_004 } },
    n4: { id: 'n4', parent: 'n3', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'multimodal_text', parts: [{ asset: 1 }, 'Lisbon or Seville, both are warm.'] }, create_time: 1_788_000_005 } },
  } },
];

test('account exports: claude.ai and ChatGPT conversations become the same normalized sessions', async () => {
  const c = exportConversation(claudeAi[0]);
  expect(c).toMatchObject({ source: 'claude.ai', id: 'u-1', title: 'Plan the launch email', project: 'claude.ai' });
  expect(c.messages.map((m: { role: string; text: string }) => `${m.role}: ${m.text}`)).toEqual(['user: Draft a launch email for the new pricing page', 'assistant: Here is a short draft with three paragraphs.']);

  const g = exportConversation(chatgpt[0]);
  expect(g).toMatchObject({ source: 'chatgpt', id: 'g-1', title: 'Trip ideas' });
  expect(g.messages.map((m: { role: string; text: string }) => `${m.role}: ${m.text}`)).toEqual(['user: Where should we go in March?', 'assistant: Lisbon or Seville, both are warm.']);
  expect(exportConversation({ something: 'else' })).toBeNull();
});

test('an export .zip is read without a zip library, and only conversations.json is sent', async () => {
  const dir = tmp();
  const file = path.join(dir, 'data-export.zip');
  fs.writeFileSync(file, zip({ 'users.json': '[{"email":"a@b.c"}]', 'conversations.json': JSON.stringify(claudeAi), 'nested/conversations-001.json': JSON.stringify(chatgpt) }));
  expect(zipEntries(fs.readFileSync(file)).map((e: { name: string }) => e.name)).toEqual(['conversations.json', 'nested/conversations-001.json']);
  const sent: { source: string; project: string }[] = [];
  const total = await importExport(file, async (s: { source: string; project: string }) => void sent.push(s));
  expect(total).toEqual({ sessions: 2, messages: 4 });
  expect(sent.map((s) => s.project)).toEqual(['claude.ai', 'chatgpt']);
  await expect(importExport(path.join(dir, 'nope.zip'), async () => {})).rejects.toThrow();
  fs.writeFileSync(path.join(dir, 'empty.zip'), zip({ 'users.json': '[]' }));
  await expect(importExport(path.join(dir, 'empty.zip'), async () => {})).rejects.toThrow(/no conversations.json/);
});

test('projects follow the repo: worktrees, subfolders and deleted worktrees fold into it; bare folders are General', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-proj-'));
  const home = path.join(root, 'home');
  const mk = (...p: string[]) => void fs.mkdirSync(path.join(home, ...p), { recursive: true });
  const repo = (dir: string, remote?: string) => {
    mk(dir, '.git');
    if (remote) fs.writeFileSync(path.join(home, dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  };
  repo('Coding/atlas', 'git@github.com:rohit3a/atlas.git');
  repo('Coding/ResumeGuru-Website');
  mk('Coding/ResumeGuru-Website/apps/web');
  mk('Coding/ResumeGuru-Website/.claude/worktrees/vale-writing');
  // A linked worktree: its .git is a file pointing back into the main repo.
  mk('Coding/atlas-history');
  fs.writeFileSync(path.join(home, 'Coding/atlas-history/.git'), `gitdir: ${path.join(home, 'Coding/atlas/.git/worktrees/atlas-history')}\n`);
  mk('hey');
  mk('scratch/ideas');
  const at = (...p: string[]) => projectOf(path.join(home, ...p), home);

  expect(at('Coding/atlas')).toBe('atlas'); // the remote's name
  expect(at('Coding/atlas/hub/src')).toBe('atlas');
  expect(at('Coding/atlas-history/hub')).toBe('atlas'); // a worktree
  expect(at('Coding/ResumeGuru-Website/apps/web')).toBe('ResumeGuru-Website');
  expect(at('Coding/ResumeGuru-Website/.claude/worktrees/vale-writing')).toBe('ResumeGuru-Website');
  expect(at('Coding/ResumeGuru-Website/.claude/worktrees/gone-already/apps/x')).toBe('ResumeGuru-Website');
  expect(at('Coding/atlas-fix')).toBe('atlas'); // a deleted worktree beside its repo
  expect(at('Coding/atlas-fix/hub')).toBe('atlas');
  expect(at('Coding/never-existed')).toBe('never-existed');
  expect(at()).toBe('General'); // home
  expect(at('Coding')).toBe('General'); // the folder of repos
  expect(at('hey')).toBe('General');
  expect(projectOf('/tmp/some-run', home)).toBe('General');
  expect(projectOf('/home/rohit/.config/Claude/scratch-workspaces/e2f/abc', '/home/rohit')).toBe('General');
  expect(projectOf(undefined, home)).toBe('General');
});

test('an automated session sends its task at once and only its last answer once it goes quiet', async () => {
  const dir = tmp();
  const file = path.join(dir, 'rollout-2026-09-01T12-00-00-x9.jsonl');
  const msg = (role: 'user' | 'assistant', text: string) =>
    j({ type: 'response_item', timestamp: T(2), payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const lines = [j({ type: 'session_meta', timestamp: T(1), payload: { id: 'x9', cwd: '/x', source: 'exec' } }), msg('user', 'Fix the flaky test')];
  for (let i = 0; i < 40; i++) lines.push(msg('assistant', `step ${i}`));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const entry: Record<string, unknown> = {};
  const busy = collect();
  await importFile('codex', file, entry, busy.send);
  // While it is still going: the task only, not 40 working lines.
  expect(busy.sent.flatMap((s: { messages: { text: string }[] }) => s.messages.map((m) => m.text))).toEqual(['Fix the flaky test']);
  const quiet = collect();
  await importFile('codex', file, entry, quiet.send, { quiet: true });
  expect(quiet.sent[0]).toMatchObject({ id: 'x9', automated: true, from: 1 });
  expect(quiet.sent[0].messages.map((m: { text: string }) => m.text)).toEqual(['step 39']);
  // Nothing more to send once the last answer is out.
  const again = collect();
  await importFile('codex', file, entry, again.send, { quiet: true });
  expect(again.sent).toEqual([]);
});

test('an oversized real message fails before its saved offset advances', async () => {
  const dir = tmp(), file = path.join(dir, 'too-long.jsonl');
  try {
    const text = 'ordinary sentence ☕\n'.repeat(Math.ceil(TEXT_MAX / 20));
    fs.writeFileSync(file, j({ type: 'user', timestamp: T(1), message: { role: 'user', content: text } }) + '\n');
    const entry = { offset: 0, seq: 0 };
    const sent = collect();
    await expect(importFile('claude', file, entry, sent.send)).rejects.toThrow(/exceeds .*UTF-8/);
    expect(entry.offset).toBe(0); expect(entry.seq).toBe(0); expect(sent.sent).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed final automated answer remains pending at EOF and is retried', async () => {
  const dir = tmp(), file = path.join(dir, 'rollout-final.jsonl');
  try {
    fs.writeFileSync(file, '');
    const entry: any = { offset: 0, seq: 1, st: { id: 'helper', automated: true }, last: { role: 'assistant', at: Date.parse(T(2)), text: 'Recovered final answer' } };
    await expect(importFile('codex', file, entry, async () => { throw new Error('HTTP 403'); }, { quiet: true })).rejects.toThrow(/403/);
    expect(entry.last.text).toBe('Recovered final answer'); expect(entry.seq).toBe(1);
    const sent = collect(); await importFile('codex', file, entry, sent.send, { quiet: true });
    expect(sent.sent[0]).toMatchObject({ from: 1, messages: [{ text: 'Recovered final answer' }] });
    expect(entry.last).toBeUndefined(); expect(entry.seq).toBe(2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('corrupted progress is surfaced rather than silently reimporting every private transcript', async () => {
  const dir = tmp(), statePath = path.join(dir, 'state.json');
  try {
    fs.writeFileSync(statePath, '{broken');
    await expect(run({ sources: ['claude'], limit: 0, since: 0, full: false, dry: true, concurrency: 1, cfg: { url: 'https://atlas.test', key: 'test' }, statePath, dirs: { claude: dir }, log: () => {} })).rejects.toThrow(/Cannot read history state/);
    expect(fs.readFileSync(statePath, 'utf8')).toBe('{broken');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
