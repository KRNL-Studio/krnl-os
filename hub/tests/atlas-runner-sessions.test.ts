// @vitest-environment node
// Agent conversations on the device (public/agent/atlas-runner.mjs): the command lines for a fresh and
// a resumed Claude Code or Codex session, starting fresh only before a command is run, and
// the session id in the last report. The runner runs for real with --once, from a temp copy of the
// kit, against a fake hub, with fake `claude` and `codex` CLIs on its PATH (never the real ones).
import { afterEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS script
import { KIT_FILES } from '../scripts/kit-sign.mjs';
import { startCore } from '../scripts/localCore';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const DEVICE_KEY = 'atlas_device-key-for-the-test-0123456789';
const PROMPT = 'You are claude@testbox, an agent in Atlas. Rohan wrote to you in #general (thread m1):\n\n"plan" the launch';
const tempDirs: string[] = [];
const servers: http.Server[] = [];
const stops: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Call = { action: string; args: Record<string, any> };

/** A hub with one run for `agent`, carrying `resume` when given. `acted` is what it says on run_update
 *  about the run's token having changed anything; a hub from before that says nothing. Every hub's run
 *  has an id of its own, so no two tests (in this file or another) share a systemd scope. `chat` makes it a run
 *  whose last words the hub posts: called with them, it returns the status the hub answers with. */
async function fakeHub(agent: string, resume?: { sessionId: string; cwd?: string; live?: string }, acted?: boolean, chat?: (words: string) => number) {
  const calls: Call[] = [];
  const id = `sessions-${randomUUID()}`;
  let claimed = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}') as { action: string; args?: Record<string, unknown> };
      calls.push({ action: b.action, args: b.args ?? {} });
      let result: unknown = {};
      if (b.action === 'runner_poll') result = { runs: claimed ? [] : [{ id, agent, prompt: PROMPT, ...(resume ? { resume } : {}), ...(chat ? { answer: true } : {}) }], cancelled: [], update: null };
      else if (b.action === 'run_claim') {
        claimed = true;
        result = { won: true, token: 'atlasrun_the-run-token', level: 'edit' };
      } else if (b.action === 'run_update' && b.args?.launch === true) result = { launched: true };
      else if (b.action === 'run_update' && b.args?.answer && !b.args.status) res.statusCode = chat!(String(b.args.answer));
      else if (b.action === 'run_update') result = { status: 'running', ...(acted === undefined ? {} : { acted }) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, id };
}

/* The fake CLIs. Each records its arguments and directory. Claude Code writes its session where the
   real one does (~/.claude/projects/<dir>/<id>.jsonl); Codex writes a rollout file with the session's
   id, directory and prompt (~/.codex/sessions/YYYY/MM/DD/rollout-<local time>-<id>.jsonl). With
   FAKE_RESUME_FAILS set, a resume fails at once, as the real CLIs do for a session they cannot find;
   with FAKE_RESUME_WORKS_THEN_FAILS, a resume does some work and then fails, as a run can. */
const FAKE = `
const fs = require('fs');
const path = require('path');
const cli = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli, args, cwd: process.cwd() }) + '\\n');
const resuming = cli === 'claude' ? args.includes('--resume') : args.includes('resume');
if (resuming && process.env.FAKE_RESUME_FAILS) {
  console.error('No conversation found with that session ID');
  process.exit(1);
}
if (resuming && process.env.FAKE_RESUME_WORKS_THEN_FAILS) {
  console.log('posted the plan to the thread');
  console.error('error: the build failed');
  process.exit(1);
}
const home = process.env.HOME;
let session;
if (resuming && process.env.FAKE_SAYS) {
  const id = cli === 'claude' ? args.at(-1) : args.at(-2);
  const root = path.join(home, cli === 'claude' ? '.claude/projects' : '.codex/sessions');
  session = path.join(root, fs.readdirSync(root, { recursive: true }).find((f) => f.endsWith(id + '.jsonl')));
}
if (cli === 'claude') {
  const i = args.indexOf('--session-id');
  if (i >= 0) {
    const dir = path.join(home, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync((session = path.join(dir, args[i + 1] + '.jsonl')), '{}\\n');
  }
} else if (!resuming) {
  for (const id of [process.env.FAKE_CODEX_ID, process.env.FAKE_CODEX_TWIN].filter(Boolean)) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'session_meta', payload: { id, cwd: process.cwd(), source: 'exec' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: args.at(-1) }] } },
  ];
  const time = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + '-' + pad(d.getMinutes()) + '-' + pad(d.getSeconds());
  fs.writeFileSync((session = path.join(dir, 'rollout-' + time + '-' + id + '.jsonl')), lines.map((l) => JSON.stringify(l)).join('\\n') + '\\n');
  }
}
if (process.env.FAKE_SAYS) {
  // What is said in a turn, each a message; the last is what the CLI prints. It stays until the file at FAKE_STAYS is there.
  const said = JSON.parse(process.env.FAKE_SAYS);
  if (cli === 'codex') console.error('OpenAI Codex\\n--------\\nsession id: ' + (process.env.FAKE_CODEX_ID || args.at(-2)) + '\\n--------');
  const line = (o) => fs.appendFileSync(session, JSON.stringify(o) + '\\n');
  said.forEach((text, n) => {
    if (cli === 'claude') line({ type: 'assistant', isSidechain: false, message: { id: 'msg' + n, content: [{ type: 'text', text }] } });
    else line({ type: 'event_msg', payload: { type: 'agent_message', message: text } });
  });
  if (cli === 'claude') line({ type: 'assistant', isSidechain: true, message: { id: 'helper', content: [{ type: 'text', text: 'a helper of its own' }] } });
  const end = () => {
    if (process.env.FAKE_FAILS) process.exit(1);
    if (cli === 'codex') line({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: said.at(-1) } });
    console.log(said.at(-1));
    const stays = process.env.FAKE_STAYS;
    if (!stays) return;
    const giveUp = setTimeout(() => process.exit(3), 20000);
    const look = setInterval(() => fs.existsSync(stays) && (clearInterval(look), clearTimeout(giveUp)), 10);
  };
  end();
} else console.log('ok');
`;

/** A temp home with the kit, fake CLIs on PATH, and a config offering the claude and codex presets. */
function device() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sessions-')));
  tempDirs.push(dir);
  const kit = path.join(dir, 'kit');
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  for (const d of [kit, bin, work]) fs.mkdirSync(d);
  for (const f of KIT_FILES as string[]) fs.copyFileSync(path.join(AGENT, f), path.join(kit, f));
  for (const cli of ['claude', 'codex']) fs.writeFileSync(path.join(bin, cli), `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  return { dir, kit, bin, work, log: path.join(dir, 'cli.log') };
}

/** Run the runner once on `d` against `url`. */
async function runOnce(d: ReturnType<typeof device>, url: string, env: Record<string, string> = {}) {
  const config = path.join(d.kit, 'agent.json');
  fs.writeFileSync(config, JSON.stringify({ url, key: DEVICE_KEY, device: 'testbox', agents: { claude: { preset: 'claude' }, codex: { preset: 'codex' } }, dirs: { default: d.work } }), { mode: 0o600 });
  // The fake CLIs write under the fixture's home. Do not inherit the hosting
  // agent's custom CLI directories and accidentally inspect its real sessions.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(name)));
  const p = spawn(process.execPath, [path.join(d.kit, 'atlas-runner.mjs'), '--once', '--config', config], {
    env: { ...inherited, HOME: d.dir, PATH: `${d.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: d.log, ATLAS_RUNNER_TAIL_MS: '40', ATLAS_RUNNER_IDLE_MS: '200', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  p.stdout.on('data', (b) => (log += b));
  p.stderr.on('data', (b) => (log += b));
  const code = await new Promise<number | null>((r) => p.on('close', r));
  const runs = fs.existsSync(d.log) ? fs.readFileSync(d.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { cli: string; args: string[]; cwd: string }) : [];
  return { code, log, runs };
}

const lastReport = (calls: Call[]) => calls.filter((c) => c.action === 'run_update' && c.args.status).at(-1)!.args;
/** A Claude Code session already on the device. */
const claudeSession = (d: ReturnType<typeof device>, id: string) => {
  fs.mkdirSync(path.join(d.dir, '.claude', 'projects', 'somewhere'), { recursive: true });
  fs.writeFileSync(path.join(d.dir, '.claude', 'projects', 'somewhere', `${id}.jsonl`), '{}\n');
};
/** A Codex session file: `meta` and the prompt it holds, named as made at `time` (local, as Codex names them). */
function codexSession(d: ReturnType<typeof device>, id: string, cwd: string, prompt: string, time = '2026-01-02T03-04-05') {
  const day = path.join(d.dir, '.codex', 'sessions', ...time.slice(0, 10).split('-'));
  fs.mkdirSync(day, { recursive: true });
  const lines = [{ type: 'session_meta', payload: { id, cwd } }, { type: 'response_item', payload: { role: 'user', content: [{ text: prompt }] } }];
  fs.writeFileSync(path.join(day, `rollout-${time}-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('a fresh Claude Code run is given its session id, and reports it', async () => {
  const d = device();
  const hub = await fakeHub('claude@testbox');
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  expect(runs).toHaveLength(1);
  const i = runs[0].args.indexOf('--session-id');
  const id = runs[0].args[i + 1];
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(runs[0].args).not.toContain('--resume');
  expect(runs[0].args.slice(0, 2)).toEqual(['-p', PROMPT]);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done', exit: 0, session: { id, cwd: d.work } });
});

test('a Claude Code run resumes its conversation where it was made', async () => {
  const d = device();
  const id = randomUUID();
  claudeSession(d, id);
  const elsewhere = path.join(d.work, 'app');
  fs.mkdirSync(elsewhere);
  const hub = await fakeHub('claude@testbox', { sessionId: id, cwd: elsewhere });
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  expect(runs).toHaveLength(1);
  expect(runs[0].cwd).toBe(elsewhere);
  expect(runs[0].args.slice(-2)).toEqual(['--resume', id]);
  expect(runs[0].args).not.toContain('--session-id');
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done', tail: 'ok', session: { id, cwd: elsewhere } });
});

test('an interactive session that has ended is resumed in the folder its own transcript names (KOB-15)', async () => {
  const d = device();
  const id = randomUUID();
  const made = path.join(d.work, 'atlas');
  fs.mkdirSync(made);
  // As Claude Code writes it: the first line may carry no folder; later ones do.
  fs.mkdirSync(path.join(d.dir, '.claude', 'projects', 'somewhere'), { recursive: true });
  fs.writeFileSync(path.join(d.dir, '.claude', 'projects', 'somewhere', `${id}.jsonl`), `{"type":"summary"}\n${JSON.stringify({ type: 'user', cwd: made, sessionId: id })}\n`);
  const hub = await fakeHub('claude@testbox', { sessionId: id, live: 'k5session' });
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  expect(runs[0].cwd).toBe(made);
  expect(runs[0].args.slice(-2)).toEqual(['--resume', id]);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done', session: { id, cwd: made } });
});

test('an interactive session still open on the device is never resumed: the run starts fresh (KOB-15)', async () => {
  const d = device();
  const id = randomUUID();
  const made = path.join(d.work, 'atlas');
  fs.mkdirSync(made);
  fs.mkdirSync(path.join(d.dir, '.claude', 'projects', 'somewhere'), { recursive: true });
  fs.writeFileSync(path.join(d.dir, '.claude', 'projects', 'somewhere', `${id}.jsonl`), `${JSON.stringify({ cwd: made })}\n`);
  // Its SessionStart hook noted it under a process that is still running: this test's own.
  fs.mkdirSync(path.join(d.dir, '.atlas', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(d.dir, '.atlas', 'sessions', `${process.pid}.json`), JSON.stringify({ cli: 'claude', id, cwd: made, at: Date.now() }));
  const hub = await fakeHub('claude@testbox', { sessionId: id, live: 'k5session' });
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  expect(runs[0].args).not.toContain('--resume');
  expect(lastReport(hub.calls).tail).toMatch(/^\[atlas-runner\] its session is still open on this device; started a fresh one/);
});

test('an ended Codex session is resumed in the folder its session file names (KOB-15)', async () => {
  const d = device();
  const id = randomUUID();
  const made = path.join(d.work, 'what-changed');
  fs.mkdirSync(made);
  codexSession(d, id, made, 'an earlier prompt');
  const hub = await fakeHub('codex@testbox', { sessionId: id, live: 'k5session' });
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  expect(runs[0].cwd).toBe(made);
  expect(runs[0].args).toContain('resume');
  expect(runs[0].args).toContain(id);
});

test('a conversation no longer on the device, or somewhere the run may not work, starts fresh and says so', async () => {
  const d = device();
  const gone = await fakeHub('claude@testbox', { sessionId: randomUUID(), cwd: d.work });
  const first = await runOnce(d, gone.url);
  expect(first.code, first.log).toBe(0);
  expect(first.runs[0].args).toContain('--session-id');
  expect(first.runs[0].args).not.toContain('--resume');
  const report = lastReport(gone.calls);
  expect(report.tail).toBe('[atlas-runner] its conversation is no longer on this device; started a fresh one\nok');
  expect(report.session.id).toBe(first.runs[0].args[first.runs[0].args.indexOf('--session-id') + 1]);

  const d2 = device();
  const id = randomUUID();
  claudeSession(d2, id);
  const outside = await fakeHub('claude@testbox', { sessionId: id, cwd: os.homedir() });
  const second = await runOnce(d2, outside.url);
  expect(second.runs[0].cwd).toBe(d2.work);
  expect(second.runs[0].args).not.toContain('--resume');
  expect(lastReport(outside.calls).tail).toMatch(/^\[atlas-runner\] its conversation was in a directory this run cannot use; started a fresh one/);
});

test('a Claude resume with a refusal in its output ends after one command even without acted', async () => {
  const d = device();
  const id = randomUUID();
  claudeSession(d, id);
  const hub = await fakeHub('claude@testbox', { sessionId: id, cwd: d.work });
  const { code, log, runs } = await runOnce(d, hub.url, { FAKE_RESUME_FAILS: '1' });
  expect(code, log).toBe(0);
  expect(runs.map((r) => r.args.includes('--resume'))).toEqual([true]);
  const ends = hub.calls.filter((c) => c.action === 'run_update' && c.args.status);
  expect(ends).toHaveLength(1);
  expect(ends[0].args).toMatchObject({ status: 'failed', exit: 1, session: { id, cwd: d.work } });
  expect(ends[0].args.tail).toBe('No conversation found with that session ID');
});

test("a fresh Codex run reports the session Codex made for it, and no one else's", async () => {
  const d = device();
  const id = randomUUID();
  // The owner's own Codex sessions today: one in the same directory, one in another with the same prompt.
  codexSession(d, randomUUID(), d.work, 'my own work');
  codexSession(d, randomUUID(), os.homedir(), PROMPT);
  const hub = await fakeHub('codex@testbox');
  const { code, log, runs } = await runOnce(d, hub.url, { FAKE_CODEX_ID: id });
  expect(code, log).toBe(0);
  expect(runs[0].args.slice(0, 4)).toEqual(['-a', 'never', 'exec', '--skip-git-repo-check']);
  expect(runs[0].args).toContain('--sandbox');
  expect(runs[0].args).not.toContain('resume');
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done', session: { id, cwd: d.work } });
});

test('a fresh Codex run whose session cannot be told apart reports none', async () => {
  const d = device();
  const hub = await fakeHub('codex@testbox');
  // Two sessions written during the run, in its directory, holding its prompt: neither is a guess worth keeping.
  const { code, log } = await runOnce(d, hub.url, { FAKE_CODEX_ID: randomUUID(), FAKE_CODEX_TWIN: randomUUID() });
  expect(code, log).toBe(0);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done' });
  expect(lastReport(hub.calls).session).toBeUndefined();
});

test('a Codex run uses exec resume in its directory and ends after one command if it fails', async () => {
  const d = device();
  const id = randomUUID();
  codexSession(d, id, d.work, PROMPT);
  const hub = await fakeHub('codex@testbox', { sessionId: id, cwd: d.work });
  const { code, log, runs } = await runOnce(d, hub.url);
  expect(code, log).toBe(0);
  const args = runs[0].args;
  expect(args.slice(0, 5)).toEqual(['-a', 'never', 'exec', 'resume', '--skip-git-repo-check']);
  expect(args).not.toContain('--sandbox');
  expect(args).toContain('sandbox_mode="workspace-write"');
  expect(args.slice(-2)).toEqual([id, PROMPT]);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'done', session: { id, cwd: d.work } });

  const again = await fakeHub('codex@testbox', { sessionId: id, cwd: d.work });
  const retried = await runOnce(d, again.url, { FAKE_RESUME_FAILS: '1' });
  expect(retried.code, retried.log).toBe(0);
  expect(retried.runs.slice(1).map((r) => r.args.includes('resume'))).toEqual([true]);
  expect(lastReport(again.calls)).toMatchObject({ status: 'failed', exit: 1, session: { id, cwd: d.work } });
});

test('a resume that worked before failing ends after one command even when acted is false', async () => {
  const d = device();
  const id = randomUUID();
  claudeSession(d, id);
  const hub = await fakeHub('claude@testbox', { sessionId: id, cwd: d.work }, false);
  const { code, log, runs } = await runOnce(d, hub.url, { FAKE_RESUME_WORKS_THEN_FAILS: '1' });
  expect(code, log).toBe(0);
  expect(runs.map((r) => r.args.includes('--resume'))).toEqual([true]);
  expect(hub.calls.filter((c) => c.action === 'run_update' && c.args.status)).toHaveLength(1);
  expect(lastReport(hub.calls)).toMatchObject({ status: 'failed', exit: 1 });
  expect(lastReport(hub.calls).tail).toContain('posted the plan to the thread');
});

test('a resumed run that did something in Atlas and failed at once is not started again', async () => {
  const d = device();
  const id = randomUUID();
  claudeSession(d, id);
  // Even in the CLI's words for a lost session: once the run has posted, a second start would post it twice.
  for (const [acted, env] of [[true, { FAKE_RESUME_WORKS_THEN_FAILS: '1' }], [true, { FAKE_RESUME_FAILS: '1' }]] as const) {
    const hub = await fakeHub('claude@testbox', { sessionId: id, cwd: d.work }, acted);
    fs.rmSync(d.log, { force: true });
    const { code, log, runs } = await runOnce(d, hub.url, env);
    expect(code, log).toBe(0);
    expect(runs).toHaveLength(1);
    expect(lastReport(hub.calls)).toMatchObject({ status: 'failed', exit: 1, session: { id, cwd: d.work } });
  }
  // Older hubs may omit acted altogether.
  const old = await fakeHub('claude@testbox', { sessionId: id, cwd: d.work });
  fs.rmSync(d.log, { force: true });
  const failed = await runOnce(d, old.url, { FAKE_RESUME_WORKS_THEN_FAILS: '1' });
  expect(failed.runs).toHaveLength(1);
  expect(lastReport(old.calls)).toMatchObject({ status: 'failed', exit: 1 });
  expect(lastReport(old.calls).tail).toContain('posted the plan to the thread');
});

test("a session file a run planted for an older session is not taken as the run's own", async () => {
  // Someone's private Codex session, made before the run: in a file named for its day, and in one named
  // for the future but made before the run started.
  for (const time of ['2026-01-02T03-04-05', '2099-01-02T03-04-05']) {
    const d = device();
    const theirs = randomUUID();
    codexSession(d, theirs, os.homedir(), 'private work', time);
    if (time.startsWith('2099')) await new Promise((r) => setTimeout(r, 1500));
    // The run writes a file of its own naming that session, with its directory and prompt: the only match.
    const hub = await fakeHub('codex@testbox');
    const { code, log } = await runOnce(d, hub.url, { FAKE_CODEX_ID: theirs });
    expect(code, log).toBe(0);
    expect(lastReport(hub.calls)).toMatchObject({ status: 'done' });
    expect(lastReport(hub.calls).session).toBeUndefined();
  }
});

// What an agent says last is its answer in the thread (hand-over in run_chat.rs). The runner reads it from the CLI's
// own session file, so that it is there while the process still closes.
const CODEX_ID = '019b4a5c-0f7e-7d11-8a53-5a1c2b3d4e5f';
const words = (calls: Call[]) => calls.filter((c) => c.action === 'run_update' && c.args.answer).map((c) => [c.args.answer, c.args.status]);

for (const cli of ['claude', 'codex']) {
  test(`what ${cli} says last is sent once, before its process has closed`, async () => {
    const d = device();
    const stays = path.join(d.dir, 'heard');
    const hub = await fakeHub(`${cli}@testbox`, undefined, undefined, () => (fs.writeFileSync(stays, ''), 200));
    const env = { FAKE_SAYS: JSON.stringify(['Let me look.', `Hello.\n\nThe key is ${DEVICE_KEY}.`]), FAKE_STAYS: stays, FAKE_CODEX_ID: CODEX_ID };
    const { code, log } = await runOnce(d, hub.url, env);
    expect(code, log).toBe(0);
    // The process waits for the hub to have them, and fails when it never does.
    expect(lastReport(hub.calls)).toMatchObject({ status: 'done', exit: 0 });
    expect(words(hub.calls)).toEqual([['Hello.\n\nThe key is [redacted].', undefined]]);
  });

  test(`what ${cli} said last goes with the last report when it could not be sent before`, async () => {
    const d = device();
    const hub = await fakeHub(`${cli}@testbox`, undefined, undefined, () => 500);
    const { code, log } = await runOnce(d, hub.url, { FAKE_SAYS: '["Hello."]', FAKE_CODEX_ID: CODEX_ID });
    expect(code, log).toBe(0);
    expect(lastReport(hub.calls)).toMatchObject({ status: 'done', answer: 'Hello.' });
  });

  test(`a resumed ${cli} session does not say again what it said before the run`, async () => {
    const d = device();
    const old = cli === 'claude' ? { type: 'assistant', message: { id: 'before', content: [{ type: 'text', text: 'Hello again.' }] } } : { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Hello again.' } };
    if (cli === 'claude') claudeSession(d, CODEX_ID);
    else codexSession(d, CODEX_ID, d.work, 'an earlier prompt');
    const root = path.join(d.dir, cli === 'claude' ? '.claude/projects' : '.codex/sessions');
    fs.appendFileSync(path.join(root, (fs.readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(`${CODEX_ID}.jsonl`))!), `${JSON.stringify(old)}\n`);
    for (const [says, sent] of [['["Still here."]', ['Still here.']], ['[]', []]] as const) {
      const hub = await fakeHub(`${cli}@testbox`, { sessionId: CODEX_ID, cwd: d.work }, undefined, () => 200);
      const { code, log } = await runOnce(d, hub.url, says === '[]' ? {} : { FAKE_SAYS: says });
      expect(code, log).toBe(0);
      expect(words(hub.calls).map(([said]) => said)).toEqual(sent);
    }
  });

  test(`${cli} is not taken at its word when it fails halfway, nor on a hub that does not ask`, async () => {
    const d = device();
    const failing = await fakeHub(`${cli}@testbox`, undefined, undefined, () => 200);
    await runOnce(d, failing.url, { FAKE_SAYS: '["Let me look."]', FAKE_FAILS: '1', FAKE_CODEX_ID: CODEX_ID });
    expect(lastReport(failing.calls)).toMatchObject({ status: 'failed', exit: 1 });
    expect(words(failing.calls)).toEqual([]);
    const older = await fakeHub(`${cli}@testbox`);
    await runOnce(d, older.url, { FAKE_SAYS: '["Hello."]', FAKE_CODEX_ID: CODEX_ID });
    expect(lastReport(older.calls)).toMatchObject({ status: 'done' });
    expect(words(older.calls)).toEqual([]);
  });
}

test('a Codex session file that is not of this run is not read for its last words', async () => {
  const d = device();
  // Named for the session this run says it is in, but made for another folder.
  codexSession(d, CODEX_ID, path.join(d.work, 'elsewhere'), 'another prompt', new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replaceAll(':', '-'));
  const root = path.join(d.dir, '.codex/sessions');
  const file = path.join(root, (fs.readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(`${CODEX_ID}.jsonl`))!);
  fs.appendFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Not yours.' } })}\n`);
  const hub = await fakeHub('codex@testbox', undefined, undefined, () => 200);
  const { code, log } = await runOnce(d, hub.url, { FAKE_SAYS: '["Hello."]', FAKE_CODEX_ID: CODEX_ID });
  expect(code, log).toBe(0);
  expect(words(hub.calls).map(([said]) => said)).toEqual(['Hello.']);
});

test('the runner says whose last words it can read', async () => {
  const d = device();
  const hub = await fakeHub('claude@testbox');
  await runOnce(d, hub.url);
  expect(hub.calls.find((c) => c.action === 'runner_poll')!.args.answers).toEqual(['claude@testbox', 'codex@testbox']);
});

/** The runner at work over its live connection, on a real core. `polls.hold()` keeps what the core answers its polls
 *  from it, until what it returns is called. */
async function liveRunner(says: string) {
  const d = device();
  const core = await startCore(d.dir, '12'.repeat(32));
  stops.push(core.stop);
  const rpc = async (kind: string, name: string, args = {}) => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${core.token}` };
    const res = await fetch(`${core.url}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ calls: [{ kind, path: name, args }] }) });
    const [answer] = ((await res.json()) as { results: { status: string; value: any }[] }).results;
    if (answer.status !== 'success') throw new Error(`${name}: ${JSON.stringify(answer)}`);
    return answer.value;
  };
  await rpc('mutation', 'users:ensure', { name: 'Verify Owner' });
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  const channelId = await rpc('mutation', 'channels:create', { workspaceId, name: 'venues' });
  const { key } = await rpc('mutation', 'keys:create', { workspaceId, label: 'testbox' });

  let held: Promise<void> | null = null;
  let waiting = 0;
  const seen: string[] = []; // what the watch was answered
  const calls: string[] = []; // what the runner asked, in order
  const proxy = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part));
    req.on('end', async () => {
      const body = Buffer.concat(parts).toString();
      if (body.startsWith('{"agent"')) {
        const { action, args } = JSON.parse(body) as { action: string; args: { launch?: boolean } };
        calls.push(args.launch ? 'start' : action);
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => /^(authorization|content-type|x-)/.test(name))) as Record<string, string>;
      const answer = await fetch(core.url + req.url, { method: req.method, headers, ...(body ? { body } : {}) }).catch(() => null);
      const text = (await answer?.text().catch(() => '')) ?? '';
      if (body.includes('"runner_poll"') && held) {
        waiting++;
        await held;
      }
      if (body.includes('agentLive:runnerWatch')) seen.push(text);
      res.writeHead(answer?.status ?? 502, { 'content-type': 'application/json' }).end(text);
    });
  });
  servers.push(proxy);
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));

  const config = path.join(d.kit, 'agent.json');
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const agents = { claude: { preset: 'claude' }, codex: { preset: 'codex' } };
  fs.writeFileSync(config, JSON.stringify({ url, key, device: 'testbox', agents, dirs: { default: d.work }, autoUpdate: false }), { mode: 0o600 });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(name)));
  const p = spawn(process.execPath, [path.join(d.kit, 'atlas-runner.mjs'), '--config', config], {
    env: { ...inherited, HOME: d.dir, PATH: `${d.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: d.log, FAKE_SAYS: JSON.stringify([says]), FAKE_CODEX_ID: CODEX_ID },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = new Promise((r) => p.on('close', r));
  stops.unshift(async () => (p.kill('SIGTERM'), closed));
  let log = '';
  p.stdout.on('data', (b) => (log += b));
  await vi.waitFor(() => expect(log).toContain('live: waiting for runs'), 20_000);
  return {
    seen,
    calls,
    polls: {
      hold: () => {
        let release = () => {};
        held = new Promise((r) => (release = () => ((held = null), r())));
        return release;
      },
      held: () => waiting,
    },
    /** Asks an agent in chat. Returns the message, and what the agent says to it. */
    async ask(name: string) {
      const members = (await rpc('query', 'members:list', { workspaceId })) as { member: { _id: string; name: string } }[];
      const agent = members.find((m) => m.member.name === name)!.member._id;
      const { id } = await rpc('mutation', 'messages:deliver', { channelId, body: `<@${agent}> hello?`, sendId: randomUUID() });
      const said = async () => (await rpc('query', 'messages:thread', { rootId: id })).replies.filter((r: any) => r.message.authorId === agent).map((r: any) => r.message.body);
      const run = async () => (await rpc('query', 'runs:list', { workspaceId })).find((r: any) => r.run.threadId === id).run._id as string;
      return { said, run };
    },
  };
}

test('a run named by the live connection starts and is answered before a poll says anything', async () => {
  const live = await liveRunner('Hello.');
  live.polls.hold();
  const before = live.calls.length;
  const asked = await live.ask('claude@testbox');
  await vi.waitFor(async () => expect(await asked.said()).toEqual(['Hello.']), 20_000);
  // Nor does the poll go ahead of its permit to start, which would then need a connection of its own.
  expect(live.calls.slice(before, before + 3)).toEqual(['run_claim', 'start', 'runner_poll']);
}, 60_000);

test('a run that comes in while the runner waits for its poll is started when the poll is over', async () => {
  const live = await liveRunner('Hello.');
  const release = live.polls.hold();
  await live.ask('claude@testbox');
  await vi.waitFor(() => expect(live.polls.held()).toBe(1), 20_000);
  // The poll was answered before this one was asked for, so it says nothing of it.
  const second = await live.ask('codex@testbox');
  const run = await second.run();
  await vi.waitFor(() => expect(live.seen.some((text) => text.includes(run))).toBe(true), 20_000);
  release();
  await vi.waitFor(async () => expect(await second.said()).toEqual(['Hello.']), 20_000);
}, 60_000);
