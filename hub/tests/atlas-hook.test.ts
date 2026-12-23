// KOB-13 and KOB-15: the hooks that tell KRNL OS which Claude Code or Codex session is calling.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  STOP_LIMIT,
  agentFor,
  cliPid,
  decide,
  install,
  readSession,
  withOurHooks,
  writeSession,
  // @ts-expect-error the device kit is plain JavaScript
} from '../public/agent/atlas-hook.mjs';

const HOOK = path.resolve(__dirname, '../public/agent/atlas-hook.mjs');
const temps: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-hook-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const item = (id: string) => ({ id, title: `Rohan mentioned you (${id})`, preview: `@codex@rog#019a ${id}` });

test('Codex hears each item once: at the next prompt, or by carrying on when it would stop', () => {
  const first = decide('UserPromptSubmit', [item('a')], {});
  expect(first.output.hookSpecificOutput.additionalContext).toContain('Rohan mentioned you (a)');
  expect(first.output.hookSpecificOutput.additionalContext).toContain('not from your user');
  // Already shown: the next prompt adds nothing, and Stop lets Codex stop.
  expect(decide('UserPromptSubmit', [item('a')], first.state).output).toBeNull();
  expect(decide('Stop', [item('a')], first.state).output).toBeNull();
  // Something new keeps it going.
  const stop = decide('Stop', [item('a'), item('b')], first.state);
  expect(stop.output).toMatchObject({ decision: 'block' });
  expect(stop.output.reason).toContain('(b)');
  expect(stop.output.reason).not.toContain('(a)');
});

test('Stop keeps Codex going at most three times in a row, however much arrives', () => {
  let state = {};
  let kept = 0;
  for (let n = 0; n < 6; n++) {
    const out = decide('Stop', [item(`n${n}`)], state);
    state = out.state;
    if (out.output) kept++;
    else break;
  }
  expect(kept).toBe(STOP_LIMIT);
  // A prompt from the person starts the count again.
  state = decide('UserPromptSubmit', [], state).state;
  expect(decide('Stop', [item('later')], state).output).toMatchObject({ decision: 'block' });
});

test('a hook run through a shell belongs to the CLI above the shell', () => {
  const tree: Record<number, { ppid: number; comm: string }> = {
    10: { ppid: 9, comm: 'sh' },
    9: { ppid: 1, comm: 'claude' },
    20: { ppid: 1, comm: 'codex' },
  };
  const read = (pid: number) => tree[pid] ?? null;
  expect(cliPid(10, read)).toBe(9);
  expect(cliPid(20, read)).toBe(20);
});

test('the session file is private, and only a well-formed one is read', () => {
  const dir = temp();
  writeSession(42, { cli: 'codex', id: '019a1801-50a0-7df2-89f5-c10200fb2e06', cwd: 'hub', at: 1 }, dir);
  expect(readSession(42, dir)).toMatchObject({ cli: 'codex', cwd: 'hub' });
  expect(fs.statSync(path.join(dir, '42.json')).mode & 0o777).toBe(0o600);
  fs.writeFileSync(path.join(dir, '43.json'), JSON.stringify({ cli: 'other', id: 'x' }));
  expect(readSession(43, dir)).toBeNull();
  expect(readSession(44, dir)).toBeNull();
});

test('install adds the hooks once, keeps everyone else’s, and leaves a broken file alone', () => {
  const home = temp();
  fs.mkdirSync(path.join(home, '.claude'));
  const theirs = { hooks: [{ type: 'command', command: 'echo theirs' }] };
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus', hooks: { SessionStart: [theirs] } }),
  );
  const lines = install({ home, dir: '/kit' });
  expect(lines[0]).toMatch(/added to Claude Code/);
  expect(lines[1]).toMatch(/added to Codex.*\/hooks/);
  const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  expect(claude.model).toBe('opus');
  expect(claude.hooks.SessionStart).toHaveLength(2);
  expect(claude.hooks.SessionStart[0]).toEqual(theirs);
  expect(Object.keys(claude.hooks).sort()).toEqual(['SessionEnd', 'SessionStart']);
  const codex = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  expect(Object.keys(codex.hooks).sort()).toEqual(['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  expect(codex.hooks.Stop[0].hooks[0].command).toBe('node "/kit/atlas-hook.mjs" codex');
  // Again: nothing changes.
  expect(install({ home, dir: '/kit' })).toEqual([
    '✓ KRNL OS session hooks already in Claude Code',
    '✓ KRNL OS session hooks already in Codex',
  ]);
  // A kit that moved replaces its own entries, not adds to them.
  install({ home, dir: '/kit2' });
  expect(JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks.Stop).toHaveLength(1);
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), '{ not json');
  expect(install({ home, dir: '/kit' })[1]).toMatch(/not readable JSON/);
  expect(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).toBe('{ not json');
  expect(withOurHooks(undefined, ['Stop'], 'x').Stop).toHaveLength(1);
});

test('each CLI speaks as its own device agent', () => {
  expect(agentFor('codex', { agent: 'claude-code@rog' })).toBe('codex@rog');
  expect(agentFor('claude', { device: 'mac' })).toBe('claude-code@mac');
});

test('the hook tells the hub its session, never the prompt, and answers Codex with what waits', async () => {
  const home = temp();
  const calls: any[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push(JSON.parse(body));
      const action = calls.at(-1).action;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: action === 'session_waiting' ? { waiting: [item('m1')] } : null }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const id = '019a1801-50a0-7df2-89f5-c10200fb2e06';
  const hook = (input: Record<string, unknown>) =>
    new Promise<string>((resolve) => {
      // Spawned, not run inline, so the hook sees the stand-in hub through its own config.
      const child = spawn(process.execPath, [HOOK, 'codex'], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          ATLAS_CONFIG: path.join(home, 'none.json'),
          ATLAS_URL: url,
          ATLAS_KEY: 'atlas_test',
          CLAUDE_CODE_SESSION_ID: '5802ca5d-041b-4219-9e34-94fef7ed2862',
        },
      });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c));
      child.on('close', () => resolve(out));
      child.stdin.end(JSON.stringify({ session_id: id, cwd: '/work/hub', ...input }));
    });
  try {
    expect(await hook({ hook_event_name: 'SessionStart', source: 'startup' })).toBe('');
    const noted = readSession(process.pid, path.join(home, '.atlas', 'sessions'));
    expect(noted).toMatchObject({ cli: 'codex', id, cwd: 'hub' });
    const context = JSON.parse(await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'SECRET PROMPT TEXT' }));
    expect(context.hookSpecificOutput.additionalContext).toContain('(m1)');
    expect(await hook({ hook_event_name: 'Stop', stop_hook_active: false })).toBe('');
    expect(await hook({ hook_event_name: 'SessionEnd', reason: 'other' })).toBe('');
  } finally {
    server.close();
  }
  expect(calls.map((c) => c.action)).toEqual(['heartbeat', 'session_waiting', 'session_waiting', 'session_end']);
  // The session is the hook's own, not the Claude Code session it was started from, and no prompt leaves the device.
  for (const c of calls)
    expect(c).toMatchObject({
      agent: 'codex@' + os.hostname().split('.')[0],
      session: { cli: 'codex', id, cwd: 'hub' },
    });
  expect(JSON.stringify(calls)).not.toContain('SECRET PROMPT TEXT');
  expect(spawnSync(process.execPath, [HOOK, 'codex'], { input: 'not json', encoding: 'utf8' }).status).toBe(0);
});
