// What the tests of the runner's agent conversations share: a device of its own for each test, with the kit and
// fake `claude` and `codex` CLIs on its PATH (never the real ones), and what is stopped after each test.
import { afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
// @ts-expect-error plain JS script
import { KIT_FILES } from '../scripts/kit-sign.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
export const CODEX_ID = '019b4a5c-0f7e-7d11-8a53-5a1c2b3d4e5f';
const tempDirs: string[] = [];
export const servers: http.Server[] = [];
export const stops: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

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
export function device() {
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
